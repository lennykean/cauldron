package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"reflect"
	"slices"
	"strings"
	"time"

	"cauldron/v8s/internal/docker"
	v1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	meta "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func supported(s v1.PodSpec) error {
	if len(s.Containers) != 1 || len(s.InitContainers)+len(s.EphemeralContainers) != 0 || s.RestartPolicy != v1.RestartPolicyAlways {
		return errors.New("this node needs one container with restartPolicy Always")
	}
	c := s.Containers[0]
	if s.HostNetwork || s.HostIPC || s.HostPID || c.SecurityContext != nil || s.SecurityContext != nil && !reflect.DeepEqual(*s.SecurityContext, v1.PodSecurityContext{}) {
		return errors.New("this node cannot apply host or security settings")
	}
	if c.Lifecycle != nil || c.LivenessProbe != nil || c.StartupProbe != nil || len(s.ReadinessGates) != 0 {
		return errors.New("this node cannot run lifecycle hooks, liveness or startup probes, or readiness gates")
	}
	if r := c.ReadinessProbe; r != nil && (r.TCPSocket == nil || r.TCPSocket.Host != "" || r.TCPSocket.Port.IntVal <= 0 || r.InitialDelaySeconds != 0 || r.SuccessThreshold != 1 || r.FailureThreshold != 1) {
		return errors.New("this node can only check a numbered TCP port on the Pod")
	}
	if len(c.Resources.Limits)+len(c.Resources.Requests) != 0 || c.WorkingDir != "" {
		return errors.New("this node needs the image's resources and working directory")
	}
	for _, port := range c.Ports {
		if port.HostPort != 0 {
			return errors.New("this node cannot publish host ports")
		}
	}
	left := append(others(s, podFields), others(c, containerFields)...)
	for _, volume := range s.Volumes {
		left = append(left, others(volume.VolumeSource, volumeKinds)...)
		if volume.Projected != nil {
			for _, source := range volume.Projected.Sources {
				left = append(left, others(source, sourceKinds)...)
			}
		}
	}
	for _, mount := range c.VolumeMounts {
		left = append(left, others(mount, mountFields)...)
	}
	for _, variable := range c.Env {
		if variable.ValueFrom != nil {
			left = append(left, others(*variable.ValueFrom, valueKinds)...)
		}
	}
	if len(left) != 0 {
		return fmt.Errorf("this node cannot apply %s", strings.Join(left, ", "))
	}
	return nil
}

// What this node applies, what is for the scheduler, and what README.md names as a limit. Everything else is
// refused, also what a later Kubernetes adds: whoever has set it would wait for it in vain.
var (
	podFields = strings.Fields(`Containers RestartPolicy SecurityContext NodeName NodeSelector Affinity SchedulerName
		Tolerations PriorityClassName Priority PreemptionPolicy TopologySpreadConstraints ServiceAccountName
		DeprecatedServiceAccount AutomountServiceAccountToken TerminationGracePeriodSeconds DNSPolicy EnableServiceLinks
		Volumes`)
	containerFields = strings.Fields(`Name Image Command Args Ports ImagePullPolicy ReadinessProbe
		TerminationMessagePath TerminationMessagePolicy Env EnvFrom VolumeMounts`)
	volumeKinds = strings.Fields(`Projected`)
	sourceKinds = strings.Fields(`ServiceAccountToken ConfigMap DownwardAPI`)
	mountFields = strings.Fields(`Name MountPath ReadOnly`)
	valueKinds  = strings.Fields(`ConfigMapKeyRef SecretKeyRef FieldRef`)
)

func others(of any, known []string) (names []string) {
	v := reflect.ValueOf(of)
	for i := range v.NumField() {
		if name := v.Type().Field(i).Name; !v.Field(i).IsZero() && !slices.Contains(known, name) {
			names = append(names, name)
		}
	}
	return names
}

const (
	firstWait = 10 * time.Second
	mostWait  = 5 * time.Minute
	// Whatever has run for so long begins with short waits again.
	settled = 10 * time.Minute
)

// attempt is the last time that this node wanted a container for a Pod.
type attempt struct {
	image string
	at    time.Time
	wait  time.Duration
	why   error
}

// begin says whether it may try now. The first repeat is at once, and each later one waits longer. Otherwise a
// program that ends at once, or an image that does not exist, would ask the registry every two seconds.
func (c *cluster) begin(uid, image string) error {
	last, now := c.attempts[uid], time.Now()
	if last.image != image || now.Sub(last.at) > last.wait+settled {
		c.attempts[uid] = attempt{image: image, at: now}
		return nil
	}
	if next := last.at.Add(last.wait); now.Before(next) {
		return fmt.Errorf("the next try is at %s: %w", next.UTC().Format(time.TimeOnly), last.why)
	}
	c.attempts[uid] = attempt{image, now, min(max(2*last.wait, firstWait), mostWait), errors.New("the container has ended again")}
	return nil
}

func (a attempt) failed(why error) attempt {
	a.why = why
	return a
}

func (c *cluster) sync(ctx context.Context, pod *v1.Pod, old docker.Container) error {
	pods := c.kube.Pods(pod.Namespace)
	if pod.DeletionTimestamp != nil {
		if err := c.Remove(ctx, old); err != nil {
			return err
		}
		zero := int64(0)
		return pods.Delete(ctx, pod.Name, meta.DeleteOptions{GracePeriodSeconds: &zero, Preconditions: &meta.Preconditions{UID: &pod.UID}})
	}
	if pod.Status.Phase == v1.PodSucceeded || pod.Status.Phase == v1.PodFailed {
		return c.Remove(ctx, old)
	}
	before := pod.Status.DeepCopy()
	status := &pod.Status
	if status.StartTime == nil {
		now := meta.Now()
		status.StartTime = &now
	}
	ready, err := c.ensure(ctx, pod, old)
	if err != nil {
		status.Phase, status.Reason, status.Message = v1.PodPending, "ContainerNotReady", err.Error()
		for i := range status.ContainerStatuses {
			status.ContainerStatuses[i].Ready = false
		}
	}
	condition(status, v1.PodInitialized, err == nil)
	condition(status, v1.ContainersReady, ready)
	condition(status, v1.PodReady, ready)
	if equality.Semantic.DeepEqual(before, status) {
		return nil // The Pod says it already, and so does the log.
	}
	_, updateErr := pods.UpdateStatus(ctx, pod, meta.UpdateOptions{})
	return errors.Join(err, updateErr)
}

func condition(status *v1.PodStatus, kind v1.PodConditionType, ok bool) {
	value := v1.ConditionFalse
	if ok {
		value = v1.ConditionTrue
	}
	for i, item := range status.Conditions {
		if item.Type == kind {
			if item.Status != value {
				status.Conditions[i].Status = value
				status.Conditions[i].LastTransitionTime = meta.Now()
			}
			return
		}
	}
	status.Conditions = append(status.Conditions, v1.PodCondition{Type: kind, Status: value, LastTransitionTime: meta.Now()})
}

func (c *cluster) ensure(ctx context.Context, pod *v1.Pod, old docker.Container) (bool, error) {
	if err := supported(pod.Spec); err != nil {
		return false, err
	}
	want := pod.Spec.Containers[0]
	uid := string(pod.UID)
	var env map[string]string
	if old.ID == "" || old.State == "exited" || old.Image != want.Image {
		// Before the wait, so that a ConfigMap that comes later is seen at once.
		var err error
		if env, err = c.environment(ctx, pod); err != nil {
			return false, err
		}
		if err := c.begin(uid, want.Image); err != nil {
			return false, err
		}
	}
	if old.State == "exited" || old.ID != "" && old.Image != want.Image {
		if err := c.Remove(ctx, old); err != nil {
			return false, err
		}
		old = docker.Container{}
	}
	if old.ID == "" {
		var mounts []string
		for _, mount := range want.VolumeMounts {
			mounts = append(mounts, mount.MountPath)
		}
		id, err := c.Create(ctx, docker.Pod{
			UID: uid, Name: pod.Name, Namespace: pod.Namespace, Image: want.Image,
			PullPolicy: string(want.ImagePullPolicy), Command: expandAll(want.Command, env), Args: expandAll(want.Args, env),
			Env: env, Mounts: mounts,
		})
		if err != nil {
			c.attempts[uid] = c.attempts[uid].failed(err)
			return false, err
		}
		old.ID, old.State = id, "created"
	}
	if old.State == "created" {
		if err := c.fill(ctx, pod, old.ID); err != nil {
			return false, err
		}
		if err := c.Start(ctx, old.ID); err != nil {
			return false, err
		}
		log.Printf("started %s/%s in %s", pod.Namespace, pod.Name, old.ID)
	}
	actual, err := c.Running(ctx, old.ID)
	if err != nil {
		return false, err
	}
	c.renew(ctx, pod, old.ID)
	ip := actual.IP
	ready := true
	if probe := want.ReadinessProbe; probe != nil {
		address := net.JoinHostPort(ip, probe.TCPSocket.Port.String())
		conn, err := (&net.Dialer{Timeout: time.Duration(probe.TimeoutSeconds) * time.Second}).DialContext(ctx, "tcp", address)
		ready = err == nil
		if ready {
			conn.Close()
		}
	}
	s := &pod.Status
	started := true
	current := v1.ContainerStatus{
		Name: want.Name, Image: want.Image, ImageID: actual.Image, ContainerID: "docker://" + old.ID,
		State: v1.ContainerState{Running: &v1.ContainerStateRunning{StartedAt: meta.NewTime(actual.StartedAt).Rfc3339Copy()}},
		Ready: ready, Started: &started,
	}
	if len(s.ContainerStatuses) == 1 {
		prev := s.ContainerStatuses[0]
		current.RestartCount = prev.RestartCount
		if prev.ContainerID != "" && prev.ContainerID != current.ContainerID {
			current.RestartCount++
		}
	}
	s.ContainerStatuses = []v1.ContainerStatus{current}
	s.Phase, s.Reason, s.Message = v1.PodRunning, "", ""
	s.HostIP, s.HostIPs = c.Address, []v1.HostIP{{IP: c.Address}}
	s.PodIP, s.PodIPs = ip, []v1.PodIP{{IP: ip}}
	return ready, nil
}
