package docker

import (
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

type step struct {
	request string
	status  int
	body    string
}

type answers struct {
	t     *testing.T
	steps []step
}

func (a *answers) RoundTrip(req *http.Request) (*http.Response, error) {
	call := req.Method + " " + strings.TrimPrefix(req.URL.RequestURI(), "/v1.45")
	if len(a.steps) == 0 || call != a.steps[0].request {
		a.t.Fatalf("unexpected %s, remaining steps: %v", call, a.steps)
	}
	next := a.steps[0]
	a.steps = a.steps[1:]
	if strings.HasPrefix(call, "POST /containers/create") {
		var got map[string]any
		if err := json.NewDecoder(req.Body).Decode(&got); err != nil {
			a.t.Fatal(err)
		}
		want := map[string]any{
			"Image": "example:1", "Entrypoint": []any{"demo"}, "Cmd": []any{"serve"}, "Env": []any{"PORT=80"},
			"HostConfig": map[string]any{"NetworkMode": "lab_default", "Mounts": []any{
				map[string]any{"Type": "volume", "Target": "/files", "VolumeOptions": map[string]any{"NoCopy": true}},
			}},
			"Labels": map[string]any{
				"io.kubernetes.pod.uid": "first", "io.kubernetes.pod.name": "web",
				"io.kubernetes.pod.namespace": "default", "io.kubernetes.container.image": "example:1",
			},
		}
		if !reflect.DeepEqual(got, want) {
			a.t.Fatalf("create: got %#v, want %#v", got, want)
		}
	}
	return &http.Response{StatusCode: next.status, Body: io.NopCloser(strings.NewReader(next.body))}, nil
}

func project(t *testing.T, steps ...step) *Engine {
	t.Helper()
	a := &answers{t, append([]step{
		{"GET /containers/abc/json", 200, `{"Id":"abcdef","Config":{"Labels":{"cauldron.project":"lab"}},
		"NetworkSettings":{"Networks":{"lab_default":{"NetworkID":"net","IPAddress":"172.18.0.2"}}}}`},
		{"GET /networks/net", 200, `{"Labels":{"cauldron.project":"lab"}}`},
	}, steps...)}
	t.Cleanup(func() {
		if len(a.steps) != 0 {
			t.Errorf("missing requests: %v", a.steps)
		}
	})
	d, err := Inspect(t.Context(), "abc", &http.Client{Transport: a})
	if err != nil {
		t.Fatal(err)
	}
	if d.Project != "lab" || d.Network != "lab_default" || d.Address != "172.18.0.2" {
		t.Fatalf("wrong project: %+v", d)
	}
	return d
}

var pod = Pod{
	UID: "first", Name: "web", Namespace: "default", Image: "example:1", PullPolicy: "IfNotPresent",
	Command: []string{"demo"}, Args: []string{"serve"}, Env: map[string]string{"PORT": "80"}, Mounts: []string{"/files"},
}

func TestPodContainer(t *testing.T) {
	const list = `[
		{"Id":"dev","State":"running","Names":["/lab-dev"],"Labels":{"cauldron.project":"lab"}},
		{"Id":"123","State":"exited","Names":["/v8s-first"],
		"Labels":{"cauldron.project":"lab","io.kubernetes.pod.uid":"first","io.kubernetes.container.image":"example:1"},
		"NetworkSettings":{"Networks":{"lab_default":{"NetworkID":"net"}}}}
	]`
	d := project(t,
		step{"GET /images/example:1/json", 404, ""},
		step{"POST /images/create?fromImage=example%3A1", 200, `{"status":"pulled"}`},
		step{"POST /containers/create?name=v8s-first", 201, `{"Id":"123"}`},
		step{"POST /containers/123/start", 204, ""},
		step{"GET /containers/123/json", 200, `{"Image":"image","State":{"Status":"running","StartedAt":"2026-12-25T12:00:00.900Z"},
			"NetworkSettings":{"Networks":{"lab_default":{"NetworkID":"net","IPAddress":"172.18.0.3"}}}}`},
		step{"GET /containers/json?all=true", 200, list},
		step{"DELETE /containers/123?force=true&v=true", 204, ""},
	)
	ctx := t.Context()
	id, err := d.Create(ctx, pod)
	if err != nil || id != "123" {
		t.Fatalf("create: %q %v", id, err)
	}
	if err := d.Start(ctx, id); err != nil {
		t.Fatal(err)
	}
	got, err := d.Running(ctx, id)
	if err != nil || got.IP != "172.18.0.3" || got.Image != "image" || got.StartedAt.IsZero() {
		t.Fatalf("inspect: %+v %v", got, err)
	}
	all, err := d.Containers(ctx)
	if err != nil || len(all) != 1 || all["first"] != (Container{"123", "exited", "example:1"}) {
		t.Fatalf("list: %+v %v", all, err)
	}
	if err := d.Remove(ctx, all["first"]); err != nil {
		t.Fatal(err)
	}
}

func TestPullFailure(t *testing.T) {
	d := project(t,
		step{"GET /images/example:1/json", 404, ""},
		step{"POST /images/create?fromImage=example%3A1", 200, "{\"status\":\"pulling\"}\n{\"error\":\"unavailable\"}\n"},
	)
	if _, err := d.Create(t.Context(), pod); err == nil || err.Error() != "unavailable" {
		t.Fatalf("lost pull failure: %v", err)
	}
}

func TestInspectFailureIsNotAMissingImage(t *testing.T) {
	d := project(t, step{"GET /images/example:1/json", 500, "disk full"})
	if _, err := d.Create(t.Context(), pod); err == nil || !strings.Contains(err.Error(), "disk full") {
		t.Fatalf("lost inspect failure: %v", err)
	}
}

func TestDoNotPull(t *testing.T) {
	for _, policy := range []string{"Never", "IfNotPresent"} {
		t.Run(policy, func(t *testing.T) {
			var steps []step
			if policy == "IfNotPresent" {
				steps = append(steps, step{"GET /images/example:1/json", 200, "{}"})
			}
			d := project(t, append(steps, step{"POST /containers/create?name=v8s-first", 201, `{"Id":"abc"}`})...)
			p := pod
			p.PullPolicy = policy
			if _, err := d.Create(t.Context(), p); err != nil {
				t.Fatal(err)
			}
		})
	}
}
