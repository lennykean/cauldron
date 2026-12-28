package main

import (
	"archive/tar"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"cauldron/v8s/internal/docker"
	v1 "k8s.io/api/core/v1"
	meta "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
)

type pods struct {
	core.CoreV1Interface
	core.PodInterface
	given
	pod         *v1.Pod
	updates     int
	unavailable bool
	next        string
}

func (p *pods) Pods(string) core.PodInterface { return p }

func (p *pods) List(_ context.Context, opts meta.ListOptions) (*v1.PodList, error) {
	if opts.FieldSelector != "spec.nodeName=v8s" {
		return nil, errors.New("missing node selector")
	}
	if p.unavailable {
		return nil, errors.New("API unavailable")
	}
	result := &v1.PodList{}
	result.Continue = p.next
	if p.pod != nil {
		result.Items = []v1.Pod{*p.pod.DeepCopy()}
	}
	return result, nil
}

func (p *pods) Delete(_ context.Context, name string, opts meta.DeleteOptions) error {
	if p.pod.Name != name || opts.Preconditions == nil || opts.Preconditions.UID == nil || *opts.Preconditions.UID != p.pod.UID {
		return errors.New("delete must identify this Pod by name and UID")
	}
	if opts.GracePeriodSeconds == nil || *opts.GracePeriodSeconds != 0 {
		return errors.New("the container has already gone")
	}
	p.pod = nil
	return nil
}

func (p *pods) UpdateStatus(_ context.Context, next *v1.Pod, _ meta.UpdateOptions) (*v1.Pod, error) {
	// The API sends times back to the nearest second.
	body, err := json.Marshal(next)
	if err != nil {
		return nil, err
	}
	p.pod = &v1.Pod{}
	if err := json.Unmarshal(body, p.pod); err != nil {
		return nil, err
	}
	p.updates++
	return p.pod, nil
}

type container struct {
	ID, State       string
	Names           []string
	Labels          map[string]string
	NetworkSettings map[string]any
}

type runtime struct {
	t               *testing.T
	current         *container
	created, pulled int
	asked           int
	pullFails       bool
	env             []string
	args            []string
	mounts          []string
	files           map[string]string
	filled          []string
}

func (d *runtime) RoundTrip(req *http.Request) (*http.Response, error) {
	path := strings.TrimPrefix(req.URL.Path, "/v1.45")
	status, body := 200, ""
	id := ""
	if d.current != nil {
		id = d.current.ID
	}
	switch req.Method + " " + path {
	case "GET /containers/abc/json":
		body = `{"Id":"abcdef","Config":{"Labels":{"cauldron.project":"lab"}},
			"NetworkSettings":{"Networks":{"lab_default":{"NetworkID":"network","IPAddress":"172.18.0.2"}}}}`
	case "GET /networks/network":
		body = `{"Labels":{"cauldron.project":"lab"}}`
	case "GET /containers/json":
		if req.URL.Query().Get("all") != "true" {
			d.t.Fatal("cannot see exited containers")
		}
		var list []container
		if d.current != nil {
			list = append(list, *d.current)
		}
		data, err := json.Marshal(list)
		if err != nil {
			d.t.Fatal(err)
		}
		body = string(data)
	case "GET /images/example:1/json":
		if d.pulled == 0 {
			status = 404
		}
	case "POST /images/create":
		if req.URL.Query().Get("fromImage") != "example:1" {
			d.t.Fatal(req.URL)
		}
		d.asked++
		body = "{\"status\":\"pulling\"}\n"
		if d.pullFails {
			body += "{\"error\":\"image unavailable\"}\n"
		} else {
			d.pulled++
		}
	case "POST /containers/create":
		var input struct {
			Image      string
			Labels     map[string]string
			Env, Cmd   []string
			HostConfig struct {
				NetworkMode string
				Mounts      []struct{ Type, Target string }
			}
		}
		if err := json.NewDecoder(req.Body).Decode(&input); err != nil {
			d.t.Fatal(err)
		}
		if d.current != nil || d.pulled == 0 || input.Image != "example:1" || input.HostConfig.NetworkMode != "lab_default" {
			d.t.Fatalf("unexpected create: %#v", input)
		}
		d.created++
		d.env, d.args, d.mounts = input.Env, input.Cmd, nil
		for _, mount := range input.HostConfig.Mounts {
			d.mounts = append(d.mounts, mount.Type+" "+mount.Target)
		}
		input.Labels["cauldron.project"] = "lab"
		d.current = &container{
			ID: fmt.Sprint(d.created), Names: []string{"/" + req.URL.Query().Get("name")}, Labels: input.Labels,
			NetworkSettings: map[string]any{"Networks": map[string]any{"lab_default": map[string]string{"NetworkID": "network"}}},
			State:           "created",
		}
		status, body = 201, fmt.Sprintf("{\"Id\":%q}", d.current.ID)
	case "PUT /containers/" + id + "/archive":
		d.filled = append(d.filled, d.current.State)
		d.files = map[string]string{}
		for archive := tar.NewReader(req.Body); ; {
			header, err := archive.Next()
			if err == io.EOF {
				break
			}
			data, _ := io.ReadAll(archive)
			d.files[fmt.Sprintf("%s/%s %o", req.URL.Query().Get("path"), header.Name, header.Mode)] = string(data)
		}
	case "POST /containers/" + id + "/start":
		d.current.State, status = "running", 204
	case "GET /containers/" + id + "/json":
		body = fmt.Sprintf(`{"Image":"image-id","State":{"Status":%q,"StartedAt":"2026-12-25T12:10:15.553Z"},"NetworkSettings":{"Networks":{"lab_default":{"NetworkID":"network","IPAddress":"127.0.0.1"}}}}`, d.current.State)
	case "DELETE /containers/" + id:
		d.current, status = nil, 204
	default:
		d.t.Fatalf("unexpected %s %s", req.Method, req.URL)
	}
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}, nil
}

func lab(t *testing.T) (*cluster, *pods, *runtime) {
	p := &pods{pod: &v1.Pod{
		ObjectMeta: meta.ObjectMeta{Namespace: "default", Name: "example", UID: "first"},
		Spec: v1.PodSpec{
			NodeName: "v8s", RestartPolicy: v1.RestartPolicyAlways,
			Containers: []v1.Container{{Name: "web", Image: "example:1", ImagePullPolicy: v1.PullIfNotPresent}},
		},
	}}
	d := &runtime{t: t}
	engine, err := docker.Inspect(t.Context(), "abc", &http.Client{Transport: d})
	if err != nil {
		t.Fatal(err)
	}
	c := &cluster{Engine: engine, kube: p, attempts: map[string]attempt{}, renewals: map[string]time.Time{},
		api: map[string]string{"KUBERNETES_SERVICE_HOST": "k3s"}}
	return c, p, d
}

func TestReconcile(t *testing.T) {
	c, p, d := lab(t)
	sync := func() {
		t.Helper()
		if err := c.reconcile(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	sync()
	if p.pod.Status.PodIP != "127.0.0.1" || p.pod.Status.Phase != v1.PodRunning || !p.pod.Status.ContainerStatuses[0].Ready {
		t.Fatalf("not running: %#v", p.pod.Status)
	}
	sync()
	if d.created != 1 || p.updates != 1 {
		t.Fatalf("steady state made %d containers and wrote %d statuses", d.created, p.updates)
	}
	d.current.State = "exited"
	sync()
	status := p.pod.Status.ContainerStatuses[0]
	if status.ContainerID != "docker://2" || !status.Ready || status.RestartCount != 1 || d.pulled != 1 {
		t.Fatalf("wrong restart: %#v, pulls %d", status, d.pulled)
	}
	p.unavailable = true
	if err := c.reconcile(t.Context()); err == nil || d.current == nil {
		t.Fatal("an unavailable API is not an empty Pod list")
	}
	p.unavailable = false
	p.pod = nil
	p.next = "another page"
	if err := c.reconcile(t.Context()); err == nil || d.current == nil {
		t.Fatal("an incomplete Pod list is not an empty Pod list")
	}
	p.next = ""
	sync()
	if d.current != nil {
		t.Error("container stayed after its Pod was removed")
	}
}

func TestTerminatingPod(t *testing.T) {
	c, p, d := lab(t)
	if err := c.reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	now := meta.Now()
	p.pod.DeletionTimestamp = &now
	if err := c.reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	if d.current != nil || p.pod != nil || d.created != 1 {
		t.Fatal("did not finish removing both the Pod and its container")
	}
}

func TestPullFailure(t *testing.T) {
	c, p, d := lab(t)
	d.pullFails = true
	if err := c.reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	if p.pod.Status.Phase != v1.PodPending || !strings.Contains(p.pod.Status.Message, "image unavailable") || d.current != nil {
		t.Fatalf("lost the pull error: %#v", p.pod.Status)
	}
}

func TestReadiness(t *testing.T) {
	server, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	c, p, _ := lab(t)
	p.pod.Spec.Containers[0].ReadinessProbe = &v1.Probe{
		ProbeHandler:     v1.ProbeHandler{TCPSocket: &v1.TCPSocketAction{Port: intstr.FromInt(server.Addr().(*net.TCPAddr).Port)}},
		SuccessThreshold: 1, FailureThreshold: 1, TimeoutSeconds: 1,
	}
	if err := c.reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	if !p.pod.Status.ContainerStatuses[0].Ready {
		t.Fatal("port open")
	}
	if err := server.Close(); err != nil {
		t.Fatal(err)
	}
	if err := c.reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	if p.pod.Status.ContainerStatuses[0].Ready {
		t.Fatal("port closed but still Ready")
	}
}

func TestMissingContainer(t *testing.T) {
	c, p, d := lab(t)
	if err := c.reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	d.current = nil
	if err := c.reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	if p.pod.Status.ContainerStatuses[0].RestartCount != 1 || d.created != 2 || d.pulled != 1 {
		t.Fatalf("replacement wrong: %d created, %d images pulled", d.created, d.pulled)
	}
}

func TestPullAlways(t *testing.T) {
	c, p, d := lab(t)
	p.pod.Spec.Containers[0].ImagePullPolicy = v1.PullAlways
	if err := c.reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	d.current.State = "exited"
	if err := c.reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	if d.created != 2 || d.pulled != 2 {
		t.Fatalf("Always: %d created, %d pulls", d.created, d.pulled)
	}
}

func TestRefusesWhatItDoesNotApply(t *testing.T) {
	yes := true
	for want, change := range map[string]func(*v1.PodSpec){
		"one container": func(s *v1.PodSpec) { s.Containers = append(s.Containers, s.Containers[0]) },
		"EmptyDir": func(s *v1.PodSpec) {
			s.Volumes = []v1.Volume{{VolumeSource: v1.VolumeSource{EmptyDir: &v1.EmptyDirVolumeSource{}}}}
		},
		"SubPath": func(s *v1.PodSpec) { s.Containers[0].VolumeMounts = []v1.VolumeMount{{SubPath: "a"}} },
		"ResourceFieldRef": func(s *v1.PodSpec) {
			s.Containers[0].Env = []v1.EnvVar{{Name: "A", ValueFrom: &v1.EnvVarSource{ResourceFieldRef: &v1.ResourceFieldSelector{}}}}
		},
		"ImagePullSecrets":           func(s *v1.PodSpec) { s.ImagePullSecrets = []v1.LocalObjectReference{{Name: "login"}} },
		"HostAliases, Hostname, TTY": func(s *v1.PodSpec) { s.HostAliases, s.Hostname, s.Containers[0].TTY = []v1.HostAlias{{}}, "a", true },
		"ShareProcessNamespace":      func(s *v1.PodSpec) { s.ShareProcessNamespace = &yes },
	} {
		c, p, d := lab(t)
		change(&p.pod.Spec)
		if err := c.reconcile(t.Context()); err != nil {
			t.Fatal(err)
		}
		if s := p.pod.Status; s.Phase != v1.PodPending || !containsAll(s.Message, want) || d.created+d.pulled != 0 {
			t.Errorf("%s: %q, %d created", want, s.Message, d.created)
		}
	}
}

func containsAll(text, words string) bool {
	for word := range strings.SplitSeq(words, ", ") {
		if !strings.Contains(text, word) {
			return false
		}
	}
	return true
}

// What the API fills in by itself is no reason to refuse a Pod.
func TestAcceptsDefaults(t *testing.T) {
	yes, seconds, priority, never := true, int64(30), int32(0), v1.PreemptLowerPriority
	c, p, d := lab(t)
	s := &p.pod.Spec
	s.DNSPolicy, s.SchedulerName, s.ServiceAccountName, s.DeprecatedServiceAccount = v1.DNSClusterFirst, "default-scheduler", "default", "default"
	s.EnableServiceLinks, s.TerminationGracePeriodSeconds, s.Priority, s.PreemptionPolicy = &yes, &seconds, &priority, &never
	s.SecurityContext, s.Tolerations = &v1.PodSecurityContext{}, []v1.Toleration{{Key: "node.kubernetes.io/not-ready"}}
	s.Containers[0].TerminationMessagePath, s.Containers[0].TerminationMessagePolicy = "/dev/termination-log", v1.TerminationMessageReadFile
	if err := c.reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	if d.created != 1 || p.pod.Status.Phase != v1.PodRunning {
		t.Fatalf("refused: %s", p.pod.Status.Message)
	}
}

// As in run, for ten minutes. The clock is a stand-in.
func forTenMinutes(t *testing.T, c *cluster, before func()) {
	for range 300 {
		before()
		if err := c.reconcile(t.Context()); err != nil {
			t.Fatal(err)
		}
		time.Sleep(2 * time.Second)
	}
}

func TestWaitsLongerAfterEachFailedPull(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c, p, d := lab(t)
		d.pullFails = true
		forTenMinutes(t, c, func() {})
		// At 0, 2, 12, 32, 72, 152 and 312 s.
		if d.asked != 7 || !strings.Contains(p.pod.Status.Message, "image unavailable") {
			t.Fatalf("asked the registry %d times, %q", d.asked, p.pod.Status.Message)
		}
		// Another image is another try.
		d.pullFails = false
		p.pod.Spec.Containers[0].Image = "example:1"
		c.attempts["first"] = attempt{image: "broken:1", at: time.Now(), wait: mostWait}
		if err := c.reconcile(t.Context()); err != nil || d.created != 1 {
			t.Fatalf("still waits: %v", err)
		}
	})
}

func TestWaitsLongerAfterEachEnd(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c, p, d := lab(t)
		forTenMinutes(t, c, func() {
			if d.current != nil {
				d.current.State = "exited"
			}
		})
		if d.created != 7 || !strings.Contains(p.pod.Status.Message, "ended again") || p.pod.Status.ContainerStatuses[0].Ready {
			t.Fatalf("made %d containers, %q", d.created, p.pod.Status.Message)
		}
		// After a long quiet time, the first repeat is at once again.
		time.Sleep(20 * time.Minute)
		if err := c.reconcile(t.Context()); err != nil || d.created != 8 {
			t.Fatalf("%d containers, %v", d.created, err)
		}
	})
}
