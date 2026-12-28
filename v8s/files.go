package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"time"

	"cauldron/v8s/internal/docker"
	auth "k8s.io/api/authentication/v1"
	v1 "k8s.io/api/core/v1"
	missing "k8s.io/apimachinery/pkg/api/errors"
	meta "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// Like the kubelet, the node gets a new token after four fifths of its life, and at the latest after a day.
const mostRenewal = 24 * time.Hour

// fill writes the files of a Pod's volumes into its container: before it starts, and again before a token ends.
func (c *cluster) fill(ctx context.Context, pod *v1.Pod, id string) error {
	renewal := time.Now().Add(mostRenewal)
	for _, mount := range pod.Spec.Containers[0].VolumeMounts {
		for _, volume := range pod.Spec.Volumes {
			if volume.Name != mount.Name {
				continue
			}
			files, due, err := c.files(ctx, pod, volume.Projected)
			if err == nil {
				err = c.Write(ctx, id, mount.MountPath, files)
			}
			if err != nil {
				return fmt.Errorf("volume %s: %w", volume.Name, err)
			}
			if due.Before(renewal) {
				renewal = due
			}
		}
	}
	c.renewals[string(pod.UID)] = renewal
	return nil
}

// renew fills a container that runs. It still has the files from before, so a fault only means another try.
func (c *cluster) renew(ctx context.Context, pod *v1.Pod, id string) {
	uid := string(pod.UID)
	if time.Now().Before(c.renewals[uid]) {
		return
	}
	if err := c.fill(ctx, pod, id); err != nil {
		log.Printf("%s/%s keeps its old files for now: %v", pod.Namespace, pod.Name, err)
		c.renewals[uid] = time.Now().Add(time.Minute)
	}
}

// files gives what belongs into a projected volume, and when it has to be written again.
func (c *cluster) files(ctx context.Context, pod *v1.Pod, volume *v1.ProjectedVolumeSource) ([]docker.File, time.Time, error) {
	var files []docker.File
	due := time.Now().Add(mostRenewal)
	add := func(path string, mode *int32, data []byte) {
		if mode == nil {
			mode = volume.DefaultMode // The API always sets it.
		}
		files = append(files, docker.File{Path: path, Mode: int64(*mode), Data: data})
	}
	for _, source := range volume.Sources {
		if want := source.ServiceAccountToken; want != nil {
			token, err := c.token(ctx, pod, want)
			if err != nil {
				return nil, due, err
			}
			add(want.Path, nil, []byte(token.Token))
			now := time.Now()
			if next := now.Add(token.ExpirationTimestamp.Sub(now) * 4 / 5); next.Before(due) {
				due = next
			}
		}
		if want := source.ConfigMap; want != nil {
			from, err := c.configMap(ctx, pod.Namespace, want.Name, want.Optional)
			if err != nil {
				return nil, due, err
			}
			data := map[string][]byte{}
			for key, value := range from.Data {
				data[key] = []byte(value)
			}
			for key, value := range from.BinaryData {
				data[key] = value
			}
			items := want.Items
			if len(items) == 0 {
				for key := range data {
					items = append(items, v1.KeyToPath{Key: key, Path: key})
				}
			}
			for _, item := range items {
				value, ok := data[item.Key]
				if ok {
					add(item.Path, item.Mode, value)
				} else if !may(want.Optional) {
					return nil, due, fmt.Errorf("ConfigMap %s has no key %s", want.Name, item.Key)
				}
			}
		}
		if want := source.DownwardAPI; want != nil {
			for _, item := range want.Items {
				value, err := field(pod, item.FieldRef)
				if err != nil {
					return nil, due, err
				}
				add(item.Path, item.Mode, []byte(value))
			}
		}
	}
	return files, due, nil
}

// token asks the API for a token that ends with the Pod.
func (c *cluster) token(ctx context.Context, pod *v1.Pod, want *v1.ServiceAccountTokenProjection) (auth.TokenRequestStatus, error) {
	request := &auth.TokenRequest{Spec: auth.TokenRequestSpec{
		ExpirationSeconds: want.ExpirationSeconds,
		BoundObjectRef:    &auth.BoundObjectReference{APIVersion: "v1", Kind: "Pod", Name: pod.Name, UID: pod.UID},
	}}
	if want.Audience != "" {
		request.Spec.Audiences = []string{want.Audience}
	}
	answer, err := c.kube.ServiceAccounts(pod.Namespace).CreateToken(ctx, pod.Spec.ServiceAccountName, request, meta.CreateOptions{})
	if err != nil {
		return auth.TokenRequestStatus{}, err
	}
	return answer.Status, nil
}

func may(optional *bool) bool { return optional != nil && *optional }

// configMap gives an empty one if it is optional and not there.
func (c *cluster) configMap(ctx context.Context, namespace, name string, optional *bool) (*v1.ConfigMap, error) {
	found, err := c.kube.ConfigMaps(namespace).Get(ctx, name, meta.GetOptions{})
	if may(optional) && missing.IsNotFound(err) {
		return &v1.ConfigMap{}, nil
	}
	return found, err
}

func (c *cluster) secret(ctx context.Context, namespace, name string, optional *bool) (*v1.Secret, error) {
	found, err := c.kube.Secrets(namespace).Get(ctx, name, meta.GetOptions{})
	if may(optional) && missing.IsNotFound(err) {
		return &v1.Secret{}, nil
	}
	return found, err
}

// field reads what a Pod knows about itself before it starts.
func field(pod *v1.Pod, ref *v1.ObjectFieldSelector) (string, error) {
	if ref == nil {
		return "", errors.New("this node cannot give a container its resources")
	}
	switch ref.FieldPath {
	case "metadata.name":
		return pod.Name, nil
	case "metadata.namespace":
		return pod.Namespace, nil
	case "metadata.uid":
		return string(pod.UID), nil
	case "spec.nodeName":
		return pod.Spec.NodeName, nil
	case "spec.serviceAccountName":
		return pod.Spec.ServiceAccountName, nil
	}
	return "", fmt.Errorf("this node cannot give a container %s", ref.FieldPath)
}
