// Package docker runs Pod containers beside the node on its Cauldron project network.
package docker

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

const (
	projectLabel = "cauldron.project"
	podLabel     = "io.kubernetes.pod.uid"
	imageLabel   = "io.kubernetes.container.image"
)

type Engine struct {
	client                    *http.Client
	Project, Network, Address string
	networkID                 string
}

type endpoint struct{ NetworkID, IPAddress string }
type networks struct{ Networks map[string]endpoint }

func Connect(ctx context.Context) (*Engine, error) {
	host, err := os.Hostname()
	if err != nil {
		return nil, err
	}
	return Inspect(ctx, host, &http.Client{
		Timeout: 2 * time.Minute,
		Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", "/var/run/docker.sock")
		}},
	})
}

// Inspect finds the project and network by asking Docker about this container.
func Inspect(ctx context.Context, host string, client *http.Client) (*Engine, error) {
	d := &Engine{client: client}
	var self struct {
		ID              string
		Config          struct{ Labels map[string]string }
		NetworkSettings networks
	}
	if err := d.call(ctx, "GET", "/containers/"+url.PathEscape(host)+"/json", nil, &self); err != nil {
		return nil, err
	}
	d.Project = self.Config.Labels[projectLabel]
	if host == "" || d.Project == "" || !strings.HasPrefix(self.ID, host) || len(self.NetworkSettings.Networks) != 1 {
		return nil, errors.New("the node needs its default hostname and one project network")
	}
	for name, net := range self.NetworkSettings.Networks {
		d.Network, d.networkID, d.Address = name, net.NetworkID, net.IPAddress
	}
	var network struct{ Labels map[string]string }
	if err := d.call(ctx, "GET", "/networks/"+url.PathEscape(d.networkID), nil, &network); err != nil {
		return nil, err
	}
	if network.Labels[projectLabel] != d.Project || d.Address == "" {
		return nil, errors.New("the node needs an address on its project's network")
	}
	return d, nil
}

type responseError struct {
	code int
	error
}

func (d *Engine) call(ctx context.Context, method, path string, input, output any) error {
	var body bytes.Buffer
	kind := "application/json"
	if files, ok := input.([]File); ok {
		kind = "application/x-tar"
		if err := pack(&body, files); err != nil {
			return err
		}
	} else if input != nil {
		if err := json.NewEncoder(&body).Encode(input); err != nil {
			return err
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://docker/v1.45"+path, &body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", kind)
	res, err := d.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode/100 != 2 {
		message, err := io.ReadAll(io.LimitReader(res.Body, 1024))
		if err != nil {
			return err
		}
		return &responseError{res.StatusCode, fmt.Errorf("%s %s: %s %s", method, path, res.Status, message)}
	}
	if output != nil {
		return json.NewDecoder(res.Body).Decode(output)
	}
	// Pull failures can arrive after a 200 and several progress lines.
	if strings.HasPrefix(path, "/images/create?") {
		lines := json.NewDecoder(res.Body)
		for {
			var line struct{ Error string }
			if err := lines.Decode(&line); err != nil {
				if err == io.EOF {
					return nil
				}
				return err
			}
			if line.Error != "" {
				return errors.New(line.Error)
			}
		}
	}
	_, err = io.Copy(io.Discard, res.Body)
	return err
}

type Machine struct{ NCPU, MemTotal int64 }

func (d *Engine) Info(ctx context.Context) (Machine, error) {
	var m Machine
	err := d.call(ctx, "GET", "/info", nil, &m)
	return m, err
}

func (d *Engine) Ping(ctx context.Context) error {
	return d.call(ctx, "GET", "/_ping", nil, nil)
}

type Container struct{ ID, State, Image string }

func (d *Engine) Containers(ctx context.Context) (map[string]Container, error) {
	var all []struct {
		ID, State       string
		Names           []string
		Labels          map[string]string
		NetworkSettings networks
	}
	if err := d.call(ctx, "GET", "/containers/json?all=true", nil, &all); err != nil {
		return nil, err
	}
	owned := make(map[string]Container)
	for _, c := range all {
		uid := c.Labels[podLabel]
		if uid != "" && c.Labels[projectLabel] == d.Project && len(c.Names) == 1 &&
			c.Names[0] == "/v8s-"+uid && c.NetworkSettings.Networks[d.Network].NetworkID == d.networkID {
			owned[uid] = Container{c.ID, c.State, c.Labels[imageLabel]}
		}
	}
	return owned, nil
}

type Pod struct {
	UID, Name, Namespace, Image, PullPolicy string
	Command, Args                           []string
	Env                                     map[string]string
	// Folders that begin empty and go together with the container.
	Mounts []string
}

func (d *Engine) Create(ctx context.Context, pod Pod) (string, error) {
	image := pod.Image
	if !strings.Contains(image[strings.LastIndex(image, "/")+1:], ":") {
		image += ":latest"
	}
	switch pod.PullPolicy {
	case "Never":
	case "IfNotPresent":
		err := d.call(ctx, "GET", "/images/"+url.PathEscape(image)+"/json", nil, nil)
		if err == nil {
			break
		}
		var missing *responseError
		if !errors.As(err, &missing) || missing.code != http.StatusNotFound {
			return "", err
		}
		fallthrough
	case "Always":
		if err := d.call(ctx, "POST", "/images/create?fromImage="+url.QueryEscape(image), nil, nil); err != nil {
			return "", err
		}
	default:
		return "", fmt.Errorf("unknown pull policy %q", pod.PullPolicy)
	}
	labels := map[string]string{
		podLabel: pod.UID, imageLabel: pod.Image,
		"io.kubernetes.pod.name": pod.Name, "io.kubernetes.pod.namespace": pod.Namespace,
	}
	env := []string{}
	for name, value := range pod.Env {
		env = append(env, name+"="+value)
	}
	mounts := []any{}
	for _, path := range pod.Mounts {
		mounts = append(mounts, map[string]any{"Type": "volume", "Target": path, "VolumeOptions": map[string]bool{"NoCopy": true}})
	}
	request := map[string]any{
		"Image": image, "Labels": labels, "Entrypoint": pod.Command, "Cmd": pod.Args, "Env": env,
		"HostConfig": map[string]any{"NetworkMode": d.Network, "Mounts": mounts},
	}
	var made struct{ ID string }
	err := d.call(ctx, "POST", "/containers/create?name=v8s-"+url.QueryEscape(pod.UID), request, &made)
	return made.ID, err
}

type File struct {
	Path string
	Mode int64
	Data []byte
}

// Write puts files into a folder of a container, whether it runs or not.
func (d *Engine) Write(ctx context.Context, id, folder string, files []File) error {
	return d.call(ctx, "PUT", "/containers/"+id+"/archive?path="+url.QueryEscape(folder), files, nil)
}

func pack(to io.Writer, files []File) error {
	archive := tar.NewWriter(to)
	for _, file := range files {
		if err := archive.WriteHeader(&tar.Header{Name: file.Path, Mode: file.Mode, Size: int64(len(file.Data)), ModTime: time.Now()}); err != nil {
			return err
		}
		if _, err := archive.Write(file.Data); err != nil {
			return err
		}
	}
	return archive.Close()
}

func (d *Engine) Start(ctx context.Context, id string) error {
	return d.call(ctx, "POST", "/containers/"+id+"/start", nil, nil)
}

type Running struct {
	Image, IP string
	StartedAt time.Time
}

func (d *Engine) Running(ctx context.Context, id string) (Running, error) {
	var actual struct {
		Image string
		State struct {
			Status    string
			StartedAt time.Time
		}
		NetworkSettings networks
	}
	if err := d.call(ctx, "GET", "/containers/"+id+"/json", nil, &actual); err != nil {
		return Running{}, err
	}
	net := actual.NetworkSettings.Networks[d.Network]
	if actual.State.Status != "running" || net.IPAddress == "" || net.NetworkID != d.networkID {
		return Running{}, fmt.Errorf("container %s is %s at %q on %s", id, actual.State.Status, net.IPAddress, net.NetworkID)
	}
	return Running{actual.Image, net.IPAddress, actual.State.StartedAt}, nil
}

func (d *Engine) Remove(ctx context.Context, current Container) error {
	if current.ID == "" {
		return nil
	}
	return d.call(ctx, "DELETE", "/containers/"+current.ID+"?force=true&v=true", nil, nil)
}
