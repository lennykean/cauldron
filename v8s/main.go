package main

import (
	"cmp"
	"context"
	"fmt"
	"log"
	"maps"
	"os"
	"os/signal"
	goruntime "runtime"
	"syscall"
	"time"

	"cauldron/v8s/internal/docker"
	"github.com/virtual-kubelet/virtual-kubelet/node"
	v1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	meta "k8s.io/apimachinery/pkg/apis/meta/v1"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

const name = "v8s"

type cluster struct {
	*docker.Engine
	kube     core.CoreV1Interface
	attempts map[string]attempt
	// When the files in a Pod's container have to be written again.
	renewals map[string]time.Time
	// The variables with which every program in a Pod finds the API.
	api map[string]string
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil && ctx.Err() == nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context) error {
	engine, err := docker.Connect(ctx)
	if err != nil {
		return err
	}
	config, err := clientcmd.BuildConfigFromFlags(os.Getenv("KUBERNETES_MASTER"), os.Getenv("KUBECONFIG"))
	if err != nil {
		return err
	}
	config.Timeout = 30 * time.Second
	kube, err := core.NewForConfig(config)
	if err != nil {
		return err
	}
	at, _, err := rest.DefaultServerUrlFor(config)
	if err != nil {
		return err
	}
	c := &cluster{Engine: engine, kube: kube, attempts: map[string]attempt{}, renewals: map[string]time.Time{},
		api: map[string]string{"KUBERNETES_SERVICE_HOST": at.Hostname(), "KUBERNETES_SERVICE_PORT": cmp.Or(at.Port(), "443")}}
	machine, err := c.Info(ctx)
	if err != nil {
		return err
	}
	capacity := v1.ResourceList{
		v1.ResourceCPU:    *resource.NewQuantity(machine.NCPU, resource.DecimalSI),
		v1.ResourceMemory: *resource.NewQuantity(machine.MemTotal, resource.BinarySI),
		v1.ResourcePods:   resource.MustParse("16"),
	}
	n := &v1.Node{
		ObjectMeta: meta.ObjectMeta{Name: name, Labels: map[string]string{"kubernetes.io/hostname": name, "kubernetes.io/os": "linux", "kubernetes.io/arch": goruntime.GOARCH}},
		Status: v1.NodeStatus{
			Capacity: capacity, Allocatable: capacity,
			Addresses:  []v1.NodeAddress{{Type: v1.NodeInternalIP, Address: c.Address}},
			Conditions: []v1.NodeCondition{{Type: v1.NodeReady, Status: v1.ConditionTrue, Reason: "EngineReady", LastTransitionTime: meta.Now()}},
		},
	}
	controller, err := node.NewNodeController(c, n, kube.Nodes())
	if err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- controller.Run(ctx) }()
	select {
	case err := <-done:
		return err
	case <-controller.Ready():
		log.Printf("node for project %s on %s at %s", c.Project, c.Network, c.Address)
	}
	for {
		if err := c.reconcile(ctx); err != nil {
			log.Print(err)
		}
		select {
		case err := <-done:
			return err
		case <-time.After(2 * time.Second):
		}
	}
}

// This node has no external source of capacity changes.
func (c *cluster) NotifyNodeStatus(context.Context, func(*v1.Node)) {}

func (c *cluster) reconcile(ctx context.Context) error {
	containers, err := c.Containers(ctx)
	if err != nil {
		return err
	}
	pods, err := c.kube.Pods("").List(ctx, meta.ListOptions{FieldSelector: "spec.nodeName=" + name})
	if err != nil {
		return err
	}
	if pods.Continue != "" {
		return fmt.Errorf("incomplete list of Pods")
	}
	known := map[string]bool{}
	for i := range pods.Items {
		pod := &pods.Items[i]
		uid := string(pod.UID)
		known[uid] = true
		current := containers[uid]
		delete(containers, uid)
		if err := c.sync(ctx, pod, current); err != nil {
			log.Printf("%s/%s: %v", pod.Namespace, pod.Name, err)
		}
	}
	maps.DeleteFunc(c.attempts, func(uid string, _ attempt) bool { return !known[uid] })
	maps.DeleteFunc(c.renewals, func(uid string, _ time.Time) bool { return !known[uid] })
	for _, orphan := range containers {
		if err := c.Remove(ctx, orphan); err != nil {
			log.Print(err)
		}
	}
	return nil
}
