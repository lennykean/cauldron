# Experimental v8s Kubernetes node

This December 2026 experiment runs a small Kubernetes deployment inside one Cauldron environment. A node built on Virtual Kubelet starts a Cauldron container for each Pod. It can handle the Deployment from `kubectl create deployment web --image=nginx`. Many other manifests leave Pods `Pending`. See [Pod support and node limits](#pod-support-and-node-limits) for the reasons.

The [environment configuration](project/.cauldron) runs an unmodified k3s control plane with several features disabled. k3s writes the configuration to a shared volume. The node reads it at `KUBECONFIG` and uses `KUBERNETES_MASTER` to reach the API. It asks the [container engine](../docs/how-it-works/engine.md) to start containers through the environment's [Docker socket](../docs/docker-api.md#environment-access-limits). That socket limits it to this environment. Pods communicate over the [environment network](../docs/how-it-works/network.md#gossamer) using container IP addresses. Use a fresh disposable environment.

## Build and test the node

Follow the [build setup](../docs/development/README.md) and source `. tools/env.sh` in the repository root. The browser test needs `CAULDRON_MIRROR`, set on macOS for the project's Docker VM.

Build in a Linux arm64 Go container in that VM. Check the [Go module](go.mod) for the toolchain version (Go 1.26.0). Mount `v8s/` at `/src`, an empty output folder at `/out` and the Go module and build caches under the project's cache directory. In the container, run the tests and build the binary.

```sh
cd /src
export CGO_ENABLED=0
go test -p 2 -count=1 ./...
go build -p 2 -trimpath -ldflags="-s -w" -o /out/v8s .
```

Back on the host, build the page with `tools/build.sh`. From the repository root, run the [browser test](../tests/story/v8s.ts), replacing `PATH/TO/v8s` with the host path to the binary.

```sh
node tools/limit.ts --memory=7900 --time=360 node tests/story/v8s.ts PATH/TO/v8s
```

The test opens the built page in headless Chrome with a fresh profile. It copies the binary into the project's Docker build context and checks three stages.

1. With the node stopped, the test applies [`web.yaml`](project/web.yaml). All three Pods should stay Pending.
2. After starting the node, it checks that all three replicas are ready. It matches Pod addresses against Docker and the Service's EndpointSlices and fetches each Pod address from the dev container. Each Pod gets variables from a ConfigMap and a Secret and asks the API to identify it using its own token.
3. The test kills one container. Only that container should get a new ID. All three Pods should keep their UIDs and answer requests again.

Read `red.log`, `green.log` and `recovery.log` in the printed directory under `.work/v8s/` or specify `--out FOLDER`. Each log records the ready replica check, `kubectl` output, memory use and program counts. The test connects directly to Pods. It does not check Service IP forwarding or cluster DNS.

## Pod support and node limits

[`supported`](pod.go) checks the Pod specification. A refused Pod stays Pending with a message explaining why.

- Use one container, `restartPolicy: Always` and the image's working directory. Resource requests and limits, liveness and startup probes, extra containers, pull secrets, host names, host ports and volumes other than projected volumes are unsupported.
- A readiness probe can check a numeric TCP port on the Pod. Omit the host, set no initial delay and use 1 for both success and failure thresholds.
- The node polls every two seconds and advertises capacity for sixteen Pods. It ignores Pod priorities, service links and termination periods. It lacks graceful termination, Service IP forwarding, cluster DNS and other kubelet behavior. `KUBERNETES_SERVICE_HOST` points to the API address the node itself uses.
- Private image pulls use the login in Cauldron. A pull can take up to two minutes. After the second failed pull or container exit, the node waits 10 seconds. The delay doubles on each retry up to five minutes.

### Projected files and variables

[Projected volumes](files.go) can hold a service account token, ConfigMap entries and Pod metadata. The node writes these files before starting the container and renews them after four fifths of the token's lifetime. ConfigMap changes can take until that refresh to arrive.

Files are writable by the container, including the token that Kubernetes normally mounts read-only. The node overwrites files in place. A reader during renewal can see a partial token.

Environment variables can come from a ConfigMap, a Secret or the Pod's name, namespace, UID, node and service account.
