package main

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	auth "k8s.io/api/authentication/v1"
	v1 "k8s.io/api/core/v1"
	missing "k8s.io/apimachinery/pkg/api/errors"
	meta "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
)

// given is what the API has besides the Pod.
type given struct {
	configMaps map[string]*v1.ConfigMap
	secrets    map[string]*v1.Secret
	tokens     []string
	noTokens   bool
}

type configMaps struct {
	core.ConfigMapInterface
	*given
}
type secrets struct {
	core.SecretInterface
	*given
}
type accounts struct {
	core.ServiceAccountInterface
	*given
}

func (p *pods) ConfigMaps(string) core.ConfigMapInterface { return configMaps{given: &p.given} }
func (p *pods) Secrets(string) core.SecretInterface       { return secrets{given: &p.given} }
func (p *pods) ServiceAccounts(string) core.ServiceAccountInterface {
	return accounts{given: &p.given}
}

func (c configMaps) Get(_ context.Context, name string, _ meta.GetOptions) (*v1.ConfigMap, error) {
	if found := c.configMaps[name]; found != nil {
		return found, nil
	}
	return nil, missing.NewNotFound(schema.GroupResource{Resource: "configmaps"}, name)
}

func (s secrets) Get(_ context.Context, name string, _ meta.GetOptions) (*v1.Secret, error) {
	if found := s.secrets[name]; found != nil {
		return found, nil
	}
	return nil, missing.NewNotFound(schema.GroupResource{Resource: "secrets"}, name)
}

func (a accounts) CreateToken(_ context.Context, name string, request *auth.TokenRequest, _ meta.CreateOptions) (*auth.TokenRequest, error) {
	if a.noTokens {
		return nil, errors.New("no tokens now")
	}
	to := request.Spec.BoundObjectRef
	a.tokens = append(a.tokens, fmt.Sprintf("%s for %s %s %s", name, to.Kind, to.Name, to.UID))
	ends := time.Now().Add(time.Duration(*request.Spec.ExpirationSeconds) * time.Second)
	request.Status = auth.TokenRequestStatus{Token: fmt.Sprint("token ", len(a.tokens)), ExpirationTimestamp: meta.NewTime(ends)}
	return request, nil
}

const account = "/var/run/secrets/kubernetes.io/serviceaccount"

// Kubernetes adds this to every Pod that does not say otherwise.
func mountToken(p *pods) {
	mode, seconds := int32(0o644), int64(3607)
	p.configMaps = map[string]*v1.ConfigMap{"kube-root-ca.crt": {Data: map[string]string{"ca.crt": "the CA", "other": "x"}}}
	s := &p.pod.Spec
	s.ServiceAccountName = "default"
	s.Volumes = []v1.Volume{{Name: "kube-api-access-x", VolumeSource: v1.VolumeSource{Projected: &v1.ProjectedVolumeSource{
		DefaultMode: &mode,
		Sources: []v1.VolumeProjection{
			{ServiceAccountToken: &v1.ServiceAccountTokenProjection{ExpirationSeconds: &seconds, Path: "token"}},
			{ConfigMap: &v1.ConfigMapProjection{LocalObjectReference: v1.LocalObjectReference{Name: "kube-root-ca.crt"}, Items: []v1.KeyToPath{{Key: "ca.crt", Path: "ca.crt"}}}},
			{DownwardAPI: &v1.DownwardAPIProjection{Items: []v1.DownwardAPIVolumeFile{{Path: "namespace", FieldRef: &v1.ObjectFieldSelector{APIVersion: "v1", FieldPath: "metadata.namespace"}}}}},
		},
	}}}}
	s.Containers[0].VolumeMounts = []v1.VolumeMount{{Name: "kube-api-access-x", MountPath: account, ReadOnly: true}}
}

func TestTokenIsThereBeforeTheStartAndRenewedInTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c, p, d := lab(t)
		mountToken(p)
		sync := func() {
			t.Helper()
			if err := c.reconcile(t.Context()); err != nil {
				t.Fatal(err)
			}
		}
		sync()
		want := map[string]string{account + "/token 644": "token 1", account + "/ca.crt 644": "the CA", account + "/namespace 644": "default"}
		if p.pod.Status.Phase != v1.PodRunning || !reflect.DeepEqual(d.files, want) || !slices.Equal(d.filled, []string{"created"}) {
			t.Fatalf("%s: %v, written when %v", p.pod.Status.Message, d.files, d.filled)
		}
		if !slices.Equal(p.tokens, []string{"default for Pod example first"}) || !slices.Equal(d.mounts, []string{"volume " + account}) {
			t.Fatalf("tokens %v, mounts %v", p.tokens, d.mounts)
		}
		time.Sleep(47 * time.Minute)
		sync()
		if len(p.tokens) != 1 {
			t.Fatal("a new token too early")
		}
		// A fault leaves the old one, which is still good, and the Pod stays ready.
		p.noTokens = true
		time.Sleep(2 * time.Minute)
		sync()
		if d.files[account+"/token 644"] != "token 1" || !p.pod.Status.ContainerStatuses[0].Ready {
			t.Fatalf("%v, %s", d.files, p.pod.Status.Message)
		}
		p.noTokens = false
		time.Sleep(2 * time.Minute)
		sync()
		if d.files[account+"/token 644"] != "token 2" || !slices.Equal(d.filled, []string{"created", "running"}) || d.created != 1 {
			t.Fatalf("%v, written when %v", d.files, d.filled)
		}
		// Another start of the node does not know when the last one has written them.
		clear(c.renewals)
		sync()
		if d.files[account+"/token 644"] != "token 3" {
			t.Fatal(d.files)
		}
	})
}

func TestStartsOnlyWithItsFiles(t *testing.T) {
	c, p, d := lab(t)
	mountToken(p)
	p.noTokens = true
	for range 2 {
		if err := c.reconcile(t.Context()); err != nil {
			t.Fatal(err)
		}
		if d.current.State != "created" || !strings.Contains(p.pod.Status.Message, "no tokens now") {
			t.Fatalf("%s, %q", d.current.State, p.pod.Status.Message)
		}
	}
	p.noTokens = false
	if err := c.reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	if d.current.State != "running" || d.created != 1 {
		t.Fatalf("%s after %d containers", d.current.State, d.created)
	}
}

func TestEnvironment(t *testing.T) {
	c, p, d := lab(t)
	yes := true
	from := func(name string) v1.LocalObjectReference { return v1.LocalObjectReference{Name: name} }
	p.secrets = map[string]*v1.Secret{"login": {Data: map[string][]byte{"password": []byte("a$(PORT)")}}}
	of := &p.pod.Spec.Containers[0]
	of.Args = []string{"--port=$(PORT)", "$$(PORT)", "$(NOBODY)"}
	of.EnvFrom = []v1.EnvFromSource{
		{Prefix: "MY_", ConfigMapRef: &v1.ConfigMapEnvSource{LocalObjectReference: from("settings")}},
		{SecretRef: &v1.SecretEnvSource{LocalObjectReference: from("later"), Optional: &yes}},
	}
	of.Env = []v1.EnvVar{
		{Name: "PORT", Value: "80"},
		{Name: "URL", Value: "http://$(MY_HOST):$(PORT)$(LATER)/$$x"},
		{Name: "LATER", Value: "1"},
		{Name: "MY_MODE", Value: "own"},
		{Name: "PASSWORD", ValueFrom: &v1.EnvVarSource{SecretKeyRef: &v1.SecretKeySelector{LocalObjectReference: from("login"), Key: "password"}}},
		{Name: "NONE", ValueFrom: &v1.EnvVarSource{SecretKeyRef: &v1.SecretKeySelector{LocalObjectReference: from("login"), Key: "none", Optional: &yes}}},
		{Name: "HOST", ValueFrom: &v1.EnvVarSource{ConfigMapKeyRef: &v1.ConfigMapKeySelector{LocalObjectReference: from("settings"), Key: "HOST"}}},
		{Name: "POD", ValueFrom: &v1.EnvVarSource{FieldRef: &v1.ObjectFieldSelector{FieldPath: "metadata.name"}}},
	}
	sync := func() string {
		t.Helper()
		if err := c.reconcile(t.Context()); err != nil {
			t.Fatal(err)
		}
		return p.pod.Status.Message
	}
	// The ConfigMap comes later. The Pod sees it at the next look, without a longer wait.
	for range 5 {
		if message := sync(); !strings.Contains(message, `"settings" not found`) || d.asked != 0 {
			t.Fatalf("%q, asked the registry %d times", message, d.asked)
		}
	}
	p.configMaps = map[string]*v1.ConfigMap{"settings": {Data: map[string]string{"MODE": "theirs"}}}
	if message := sync(); !strings.Contains(message, "variable HOST: ConfigMap settings has no key HOST") {
		t.Fatal(message)
	}
	p.configMaps["settings"].Data["HOST"] = "db"
	if message := sync(); message != "" {
		t.Fatal(message)
	}
	want := []string{"HOST=db", "KUBERNETES_SERVICE_HOST=k3s", "LATER=1", "MY_HOST=db", "MY_MODE=own", "PASSWORD=a$(PORT)", "POD=example", "PORT=80", "URL=http://db:80$(LATER)/$x"}
	if slices.Sort(d.env); !slices.Equal(d.env, want) {
		t.Errorf("%q", d.env)
	}
	if want := []string{"--port=80", "$(PORT)", "$(NOBODY)"}; !slices.Equal(d.args, want) {
		t.Errorf("%q", d.args)
	}
}
