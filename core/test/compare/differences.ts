/** Why wci's answers differ from Docker's. */

export interface Explanation {
  /** Which answers and fields it is about. */
  answer: RegExp;
  field: RegExp;
  /** The values on each side, if that matters. */
  docker?: RegExp;
  wci?: RegExp;
  why: string;
}

export const explanations: Explanation[] = [
  {
    answer: /.*/,
    field: /(^|\.)(Labels|Attributes)\.cauldron\.dev$/,
    docker: /^"true"$/,
    wci: /^\(missing\)$/,
    why: 'The development proxy adds the label cauldron.dev=true to everything it creates in Docker.',
  },
  {
    answer: /.*/,
    field: /(^|\.)(Labels|Attributes)\.desktop\.docker\.io\/ports\b/,
    wci: /^\(missing\)$/,
    why: 'Docker Desktop attaches its own port-forwarding labels to containers and their events.',
  },
  {
    answer: /^(plain|flaky|broken|screen), .*: (list|details)$/,
    field: /^(0\.|Config\.)Labels$/,
    docker: /^\(missing\)$/,
    wci: /^\{\}$/,
    why: 'Containers with no user labels have an empty Labels map in wci; in Docker they contain cauldron.dev=true.',
  },
  {
    answer: /^full, .*: details$/,
    field: /^HostConfig\.Mounts\.\d+\.VolumeOptions\.Labels\.com\.docker\.volume\.anonymous$/,
    docker: /^""$/,
    wci: /^\(missing\)$/,
    why: 'Docker marks anonymous volume mounts with com.docker.volume.anonymous.',
  },
  {
    answer: /^network.*: (list|details)$/,
    field: /^(0\.)?Options(\.com\.docker\.network\.enable_ipv[46])?$/,
    why: 'Docker populates default bridge IPv4/IPv6 options on networks; wci leaves Options empty.',
  },
  {
    answer: /: details$/,
    field: /^(Driver|GraphDriver\.Name)$/,
    docker: /^"overlay2"$/,
    wci: /^"wci"$/,
    why: 'wci reports its own storage driver ("wci") instead of Docker\'s "overlay2".',
  },
  {
    answer: /: details$/,
    field: /^GraphDriver\.Data(\.|$)/,
    why: 'wci runs in the browser and has no host overlay2 directory paths in GraphDriver.Data.',
  },
  {
    answer: /: details$/,
    field: /^HostConfig\.Runtime$/,
    docker: /^"runc"$/,
    wci: /^"babayaga"$/,
    why: 'wci runs containers under Baba Yaga instead of runc.',
  },
  {
    answer: /: (list|details)$/,
    field: /^(ResolvConfPath|HostnamePath|HostsPath|(Volumes\.\d+\.)?Mountpoint|(0\.)?Mounts\.\d+\.Source)$/,
    docker: /^"\/var\/lib\/docker\//,
    wci: /^""$/,
    why: 'Browser containers have no host paths under /var/lib/docker.',
  },
  {
    answer: /: details$/,
    field: /^NetworkSettings\.(SandboxID|SandboxKey)$/,
    wci: /^""$/,
    why: 'wci uses a virtual network instead of Linux network namespaces under /var/run/docker/netns.',
  },
  {
    answer: /: details$/,
    field: /^HostConfig\.(MaskedPaths|ReadonlyPaths)(\.\d+)?$/,
    why: 'Containers are isolated by the browser, not by Linux /proc and /sys masked/read-only path lists.',
  },
  {
    answer: /^broken, not started: details$/,
    field: /^State\.Error$/,
    docker: /runc create failed.*executable file not found/,
    wci: /^"exec: \\"nosuch\\": executable file not found in \$PATH"$/,
    why: 'wci reports the program start error directly without containerd/shim/runc wrapper prefixes.',
  },
  {
    answer: /^(full|plain|broken), (created|not started): (list|details)$/,
    field: /^(0\.)?NetworkSettings\.Networks\.[^.]+\.NetworkID$/,
    docker: /^""$/,
    wci: /^"<id>"$/,
    why: 'wci includes the NetworkID as soon as a container is created; Docker leaves it empty until first start.',
  },
  {
    answer: /^full, stopped: details$/,
    field: /^NetworkSettings\.Networks\.net\.DNSNames(\.\d+)?$/,
    why: 'wci clears DNSNames when a container is stopped and disconnected; Docker keeps them on the stopped container.',
  },
  {
    answer: /^full, stopped: details$/,
    field: /^State\.Health\.Status$/,
    docker: /^"unhealthy"$/,
    wci: /^"healthy"$/,
    why: 'Docker marks a container unhealthy when it stops; wci keeps the last observed health status because stopping is not a failed check.',
  },
  {
    answer: /^(plain|screen), running: list$/,
    field: /^0\.Ports$/,
    docker: /^null$/,
    wci: /^\[\]$/,
    why: 'Docker Engine returns null for Ports on running containers with no published ports; wci consistently returns [].',
  },
  {
    answer: /: details$/,
    field: /^HostConfig\.OomKillDisable$/,
    docker: /^null$/,
    wci: /^false$/,
    why: 'Docker returns OomKillDisable=false before first start and null afterwards; wci consistently returns false.',
  },
  {
    answer: /^full: order of events$/,
    field: /^[34]$/,
    docker: /^"(stop|die)"$/,
    wci: /^"(die|stop)"$/,
    why: 'wci emits die when the process exits and then stop when the stop request completes; Docker emits stop and die from separate goroutines so stop arrives first.',
  },
  {
    answer: /^(container bad: destroy|bad: order of events)$/,
    field: /.*/,
    wci: /^\(missing\)$/,
    why: 'Docker emits a destroy event when rolling back a failed create request; wci validates before creating so no phantom destroy event is emitted.',
  },
];
