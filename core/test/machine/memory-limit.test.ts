// Memory limits (`docker run -m`, `--memory-swap`, `docker update -m`, OOM kill, file cache exclusion, language runtimes).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DockerClient, MessageConnection, messagePortChannel } from '../../../extension/api-client/src/index.ts';
import { Cauldron } from '../../web/cauldron.ts';

const MB = 1024 * 1024;
const PYTHON = 'python:3.13-alpine';
const REDIS = 'redis:7-alpine';
const NODE = 'node:24-alpine';
const GO = 'golang:1.27-alpine';
const JAVA = 'eclipse-temurin:21-jre-alpine';

async function withEngine(images: string[], run: (docker: DockerClient, connection: MessageConnection) => Promise<void>): Promise<void> {
  const work = join(import.meta.dirname, '../../.work');
  mkdirSync(work, { recursive: true });
  const folder = mkdtempSync(join(work, 'mem67-'));
  const cauldron = Cauldron.open({ folder, parts: 'machine' });
  try {
    const connection = new MessageConnection(messagePortChannel((await cauldron.connect()).port));
    const docker = new DockerClient(connection);
    await docker.ping();
    for (const image of images) {
      for await (const _ of await docker.images.pull(image));
    }
    await run(docker, connection);
  } finally {
    cauldron.stop();
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}

async function logsOf(docker: DockerClient, id: string): Promise<string> {
  const decoder = new TextDecoder();
  let out = '';
  for await (const piece of await docker.containers.logs(id)) out += decoder.decode(piece.data, { stream: true });
  return out + decoder.decode();
}

const ALLOCATE = [
  'python3',
  '-c',
  [
    'import time',
    'blocks = []',
    'for i in range(15):',
    '  blocks.append(bytearray(4 * 1024 * 1024))',
    '  for j in range(0, len(blocks[-1]), 4096): blocks[-1][j] = 1',
    '  print(f"alloc {(i + 1) * 4}M", flush=True)',
    '  time.sleep(0.25)',
    'print("survived 60M", flush=True)',
  ].join('\n'),
];

test('a container that exceeds -m 20m is OOM-killed with exit 137 and OOMKilled=true', { timeout: 120_000 }, async () => {
  await withEngine([PYTHON], async (docker) => {
    const { Id } = await docker.containers.create({
      Image: PYTHON,
      Cmd: ALLOCATE,
      HostConfig: { Memory: 20 * MB },
    });
    try {
      await docker.containers.start(Id);
      const { StatusCode } = await docker.containers.wait(Id);
      const details = await docker.containers.inspect(Id);
      const out = await logsOf(docker, Id);
      assert.equal(StatusCode, 137, `expected OOM exit 137, got ${StatusCode} (OOMKilled=${details.State.OOMKilled}):\n${out}`);
      assert.equal(details.State.OOMKilled, true, `expected State.OOMKilled=true:\n${out}`);
      assert.equal(details.State.MemoryLimit, true, `expected State.MemoryLimit=true:\n${out}`);
      assert.equal(details.HostConfig.MemorySwap, -1, `expected MemorySwap=-1 without swap:\n${out}`);
    } finally {
      await docker.containers.remove(Id, { force: true });
    }
  });
});

test('when a child exceeds -m 20m, only the child dies, PID 1 lives on, memory.events counts oom_kill, and OOMKilled is true', { timeout: 120_000 }, async () => {
  await withEngine([PYTHON], async (docker) => {
    const script = [
      `python3 -c 'import time\nblocks = []\nfor i in range(15):\n  blocks.append(bytearray(4*1024*1024))\n  for j in range(0, len(blocks[-1]), 4096): blocks[-1][j] = 1\n  time.sleep(0.25)\nprint("child survived 60M")'`,
      'rc=$?',
      'echo "child_rc=$rc"',
      'cat /sys/fs/cgroup/memory.events',
      'exit 0',
    ].join('\n');
    const { Id } = await docker.containers.create({
      Image: PYTHON,
      Cmd: ['sh', '-c', script],
      HostConfig: { Memory: 20 * MB },
    });
    try {
      await docker.containers.start(Id);
      const { StatusCode } = await docker.containers.wait(Id);
      const details = await docker.containers.inspect(Id);
      const out = await logsOf(docker, Id);
      assert.equal(StatusCode, 0, `expected PID 1 to survive with exit 0:\n${out}`);
      assert.match(out, /child_rc=137/, `expected child killed with 137:\n${out}`);
      assert.match(out, /^oom [1-9]\d*$/m, `expected memory.events oom >= 1:\n${out}`);
      assert.match(out, /^oom_kill 1$/m, `expected memory.events oom_kill to be exactly 1:\n${out}`);
      assert.equal(details.State.OOMKilled, true, `expected OOMKilled=true after child OOM kill:\n${out}`);
    } finally {
      await docker.containers.remove(Id, { force: true });
    }
  });
});

test('oom_score_adj decides which child is killed under -m 36m', { timeout: 120_000 }, async () => {
  await withEngine([PYTHON], async (docker) => {
    const script = [
      `python3 -c 'import time\nb=bytearray(20*1024*1024)\nfor i in range(0,len(b),4096): b[i]=1\nopen("/tmp/a.ready","w").close()\ntime.sleep(5)\nprint("A_SURVIVED",flush=True)' &`,
      'pida=$!',
      'while [ ! -f /tmp/a.ready ]; do sleep 0.1; done',
      `python3 -c 'import time\nopen("/proc/self/oom_score_adj","w").write("800")\nb=bytearray(20*1024*1024)\nfor i in range(0,len(b),4096): b[i]=1\ntime.sleep(5)\nprint("B_SURVIVED",flush=True)' &`,
      'pidb=$!',
      'wait $pidb; rcb=$?',
      'wait $pida; rca=$?',
      'echo "rca=$rca rcb=$rcb"',
    ].join('\n');
    const { Id } = await docker.containers.create({
      Image: PYTHON,
      Cmd: ['sh', '-c', script],
      HostConfig: { Memory: 36 * MB },
    });
    try {
      await docker.containers.start(Id);
      const { StatusCode } = await docker.containers.wait(Id);
      const details = await docker.containers.inspect(Id);
      const out = await logsOf(docker, Id);
      assert.equal(StatusCode, 0, out);
      assert.match(out, /A_SURVIVED/, out);
      assert.match(out, /rca=0 rcb=137/, out);
      assert.equal(details.State.OOMKilled, true, out);
    } finally {
      await docker.containers.remove(Id, { force: true });
    }
  });
});

test('docker update -m enforces a lower limit on a running container and --memory-swap warns once', { timeout: 120_000 }, async () => {
  await withEngine([PYTHON], async (docker, connection) => {
    const created = await docker.containers.create({
      Image: PYTHON,
      Cmd: [
        'python3',
        '-c',
        'import time\nb=bytearray(32*1024*1024)\nfor i in range(0,len(b),4096): b[i]=1\nprint("READY",flush=True)\ntime.sleep(20)\nprint("SURVIVED",flush=True)',
      ],
      HostConfig: { Memory: 80 * MB, MemorySwap: 160 * MB },
    });
    assert.ok(
      created.Warnings?.some((warning) => warning.includes('Memory limited without swap')),
      `expected swap warning on create, got: ${JSON.stringify(created.Warnings)}`,
    );
    const { Id } = created;
    try {
      await docker.containers.start(Id);
      for (let i = 0; i < 60; i++) {
        if ((await logsOf(docker, Id)).includes('READY')) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
      assert.equal((await docker.containers.inspect(Id)).State.Running, true, 'must stay alive under 80m');
      const reply = await connection.request({
        method: 'POST',
        path: `/containers/${Id}/update`,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ Memory: 20 * MB, MemorySwap: 40 * MB }),
      });
      assert.equal(reply.status, 200);
      const updated = JSON.parse(await new Response(reply.body).text()) as { Warnings?: string[] };
      assert.ok(
        updated.Warnings?.some((warning) => warning.includes('Memory limited without swap')),
        `expected swap warning on update, got: ${JSON.stringify(updated.Warnings)}`,
      );
      const { StatusCode } = await docker.containers.wait(Id);
      const details = await docker.containers.inspect(Id);
      assert.equal(StatusCode, 137);
      assert.equal(details.State.OOMKilled, true);
      // Also check update -m without MemorySwap sets MemorySwap=-1.
      const created2 = await docker.containers.create({ Image: PYTHON, Cmd: ['sleep', '30'] });
      try {
        await docker.containers.start(created2.Id);
        const up = await connection.request({
          method: 'POST',
          path: `/containers/${created2.Id}/update`,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ Memory: 40 * MB }),
        });
        assert.equal(up.status, 200);
        const inspected2 = await docker.containers.inspect(created2.Id);
        assert.equal(inspected2.HostConfig.Memory, 40 * MB);
        assert.equal(inspected2.HostConfig.MemorySwap, -1);
      } finally {
        await docker.containers.remove(created2.Id, { force: true });
      }
    } finally {
      await docker.containers.remove(Id, { force: true });
    }
  });
});

test('tmpfs / /dev/shm files count toward -m 20m and trigger OOM kill', { timeout: 120_000 }, async () => {
  await withEngine([PYTHON], async (docker) => {
    const { Id } = await docker.containers.create({
      Image: PYTHON,
      Cmd: [
        'python3',
        '-c',
        'import time\nchunk = b"x" * (1024 * 1024)\nwith open("/dev/shm/fill", "wb") as f:\n  for i in range(40):\n    f.write(chunk)\n    f.flush()\n    time.sleep(0.1)\nprint("SURVIVED_SHM", flush=True)',
      ],
      HostConfig: { Memory: 20 * MB },
    });
    try {
      await docker.containers.start(Id);
      const { StatusCode } = await docker.containers.wait(Id);
      const details = await docker.containers.inspect(Id);
      const out = await logsOf(docker, Id);
      assert.equal(StatusCode, 137, out);
      assert.equal(details.State.OOMKilled, true, out);
    } finally {
      await docker.containers.remove(Id, { force: true });
    }
  });
});

test('reading a 1 GB clean file with -m 200m lives on without an OOM kill', { timeout: 180_000 }, async (t) => {
  await withEngine([PYTHON], async (docker) => {
    const script = [
      'import mmap, os, time',
      'path = "/bigfile"',
      'chunk = b"A" * (1024 * 1024)',
      'with open(path, "wb") as f:',
      '  for _ in range(256): f.write(chunk)',
      'total = 0',
      'for _ in range(4):',
      '  with open(path, "rb") as f:',
      '    while True:',
      '      data = f.read(1024 * 1024)',
      '      if not data: break',
      '      total += len(data)',
      'with open(path, "rb") as f:',
      '  mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)',
      '  acc = 0',
      '  for off in range(0, len(mm), 4096): acc += mm[off]',
      '  time.sleep(1.5)',
      '  current = int(open("/sys/fs/cgroup/memory.current").read().strip())',
      '  events = open("/sys/fs/cgroup/memory.events").read().strip()',
      '  mm.close()',
      'print(f"read={total} acc={acc} current={current}")',
      'print(events)',
    ].join('\n');
    const { Id } = await docker.containers.create({
      Image: PYTHON,
      Cmd: ['python3', '-c', script],
      HostConfig: { Memory: 200 * MB },
    });
    try {
      await docker.containers.start(Id);
      const { StatusCode } = await docker.containers.wait(Id);
      const details = await docker.containers.inspect(Id);
      const out = await logsOf(docker, Id);
      t.diagnostic(out.trim());
      assert.equal(StatusCode, 0, out);
      assert.equal(details.State.OOMKilled, false, out);
      assert.match(out, /read=1073741824 /, out);
      const current = Number(/current=(\d+)/.exec(out)?.[1] ?? NaN);
      assert.ok(current <= 200 * MB, `memory.current (${current}) must not exceed memory.max (${200 * MB})`);
      assert.match(out, /^oom 0$/m, out);
      assert.match(out, /^oom_kill 0$/m, out);
    } finally {
      await docker.containers.remove(Id, { force: true });
    }
  });
});

test('Node (-m 256m), Go (-m 256m), and Java (-m 512m) start normally', { timeout: 240_000 }, async (t) => {
  await withEngine([NODE, GO, JAVA], async (docker) => {
    for (const [image, memory, cmd, expect] of [
      [NODE, 256 * MB, ['node', '-e', 'console.log("node-ok", process.version)'], /node-ok v/],
      [GO, 256 * MB, ['go', 'version'], /go version go/],
      [JAVA, 512 * MB, ['java', '-version'], /openjdk version/i],
    ] as const) {
      const { Id } = await docker.containers.create({
        Image: image,
        Cmd: [...cmd],
        HostConfig: { Memory: memory },
      });
      try {
        await docker.containers.start(Id);
        const { StatusCode } = await docker.containers.wait(Id);
        const details = await docker.containers.inspect(Id);
        const out = await logsOf(docker, Id);
        t.diagnostic(`${image} (-m ${memory / MB}m): exit=${StatusCode} OOMKilled=${details.State.OOMKilled} out=${out.trim().split('\n')[0]}`);
        assert.equal(StatusCode, 0, `${image}: ${out}`);
        assert.equal(details.State.OOMKilled, false, `${image}: ${out}`);
        assert.match(out, expect, `${image}: ${out}`);
      } finally {
        await docker.containers.remove(Id, { force: true });
      }
    }
  });
});

test('redis with 200,000 keys survives BGSAVE under -m 100m', { timeout: 240_000 }, async (t) => {
  await withEngine([REDIS], async (docker) => {
    const script = [
      "redis-server --save '' --dir /tmp --port 7000 >/dev/null &",
      'sleep 1',
      'redis-cli -p 7000 eval \'for i=1,200000 do redis.call("set","k"..i,string.rep("x",200)) end\' 0',
      'before=$(redis-cli -p 7000 lastsave)',
      'redis-cli -p 7000 bgsave',
      'for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.5; [ "$(redis-cli -p 7000 lastsave)" != "$before" ] && break; done',
      'after=$(redis-cli -p 7000 lastsave)',
      'echo "saved=$((after != before)) dbsize=$(redis-cli -p 7000 dbsize) current=$(cat /sys/fs/cgroup/memory.current)"',
      'cat /sys/fs/cgroup/memory.events',
    ].join('\n');
    const { Id } = await docker.containers.create({
      Image: REDIS,
      Entrypoint: ['sh'],
      Cmd: ['-c', script],
      HostConfig: { Memory: 100 * MB },
    });
    try {
      await docker.containers.start(Id);
      const { StatusCode } = await docker.containers.wait(Id);
      const details = await docker.containers.inspect(Id);
      const out = await logsOf(docker, Id);
      t.diagnostic(out.trim());
      assert.equal(StatusCode, 0, out);
      assert.equal(details.State.OOMKilled, false, out);
      assert.match(out, /saved=1 dbsize=200000/, out);
      assert.match(out, /^oom_kill 0$/m, out);
    } finally {
      await docker.containers.remove(Id, { force: true });
    }
  });
});

test('Python with 60 MB and three forks survives under -m 110m', { timeout: 180_000 }, async (t) => {
  await withEngine([PYTHON], async (docker) => {
    const py = [
      'import os, time',
      'b = bytearray(60 * 1024 * 1024)',
      'for i in range(0, len(b), 4096): b[i] = 1',
      'kids = []',
      'for n in range(3):',
      '  p = os.fork()',
      '  if p == 0:',
      '    time.sleep(2); os._exit(0 if b[4096] == 1 else 3)',
      '  kids.append(p)',
      'time.sleep(1)',
      'cur = int(open("/sys/fs/cgroup/memory.current").read().strip())',
      'statuses = [os.waitpid(k, 0)[1] for k in kids]',
      'print("current", cur, "statuses", statuses)',
    ].join('\n');
    const { Id } = await docker.containers.create({
      Image: PYTHON,
      Cmd: ['python3', '-c', py],
      HostConfig: { Memory: 110 * MB },
    });
    try {
      await docker.containers.start(Id);
      const { StatusCode } = await docker.containers.wait(Id);
      const details = await docker.containers.inspect(Id);
      const out = await logsOf(docker, Id);
      t.diagnostic(out.trim());
      assert.equal(StatusCode, 0, out);
      assert.equal(details.State.OOMKilled, false, out);
      assert.match(out, /statuses \[0, 0, 0\]/, out);
      const current = Number(/current (\d+)/.exec(out)?.[1] ?? NaN);
      assert.ok(current <= 110 * MB, `memory.current (${current}) exceeded 110 MB`);
    } finally {
      await docker.containers.remove(Id, { force: true });
    }
  });
});

test('60 MB in /dev/shm written through mmap or written then mapped survives under -m 100m', { timeout: 180_000 }, async (t) => {
  await withEngine([PYTHON], async (docker) => {
    const cases: [string, string][] = [
      [
        'mapped-shm',
        'import mmap, time\nf=open("/dev/shm/x","w+b"); f.truncate(60*1024*1024)\nm=mmap.mmap(f.fileno(),60*1024*1024)\nfor i in range(0,len(m),4096): m[i]=1\nm.flush(); time.sleep(2)\nprint("current", open("/sys/fs/cgroup/memory.current").read().strip())',
      ],
      [
        'written-mapped-shm',
        'import mmap, time\nf=open("/dev/shm/x","w+b")\nfor _ in range(60): f.write(b"x"*1048576)\nf.flush()\nm=mmap.mmap(f.fileno(),60*1024*1024)\ns=sum(m[i] for i in range(0,len(m),4096)); time.sleep(2)\nprint("current", open("/sys/fs/cgroup/memory.current").read().strip(), "sum", s)',
      ],
    ];
    for (const [label, py] of cases) {
      const { Id } = await docker.containers.create({
        Image: PYTHON,
        Cmd: ['python3', '-c', py],
        HostConfig: { Memory: 100 * MB },
      });
      try {
        await docker.containers.start(Id);
        const { StatusCode } = await docker.containers.wait(Id);
        const details = await docker.containers.inspect(Id);
        const out = await logsOf(docker, Id);
        t.diagnostic(`${label}: ${out.trim()}`);
        assert.equal(StatusCode, 0, `${label}: ${out}`);
        assert.equal(details.State.OOMKilled, false, `${label}: ${out}`);
        const current = Number(/current (\d+)/.exec(out)?.[1] ?? NaN);
        assert.ok(current <= 100 * MB, `${label}: memory.current (${current}) exceeded 100 MB`);
      } finally {
        await docker.containers.remove(Id, { force: true });
      }
    }
  });
});

test('fork families with helpers, multiprocessing.Manager, shrinking parents, and exited parents survive', { timeout: 240_000 }, async (t) => {
  const helper = [
    'import os, time',
    'def load():',
    '  b = bytearray(60 * 1024 * 1024)',
    '  for i in range(0, len(b), 4096): b[i] = 1',
    '  return b',
    'def current(): return int(open("/sys/fs/cgroup/memory.current").read())',
    'def fork(work):',
    '  p = os.fork()',
    '  if p == 0:',
    '    code = work() or 0',
    '    os._exit(code)',
    '  return p',
    'def end(kids): return [os.waitpid(k, 0)[1] for k in kids]',
  ].join('\n');
  const cases: [string, number, string, RegExp][] = [
    [
      'helper-first',
      110,
      `${helper}\nh = fork(lambda: time.sleep(6))\nb = load()\nkids = [fork(lambda: time.sleep(3)) for _ in range(3)]\ntime.sleep(2)\nprint("current", current(), "ends", end(kids), flush=True)\nend([h])\n`,
      /ends \[0, 0, 0\]/,
    ],
    [
      'manager-pool',
      130,
      `${helper}\nimport multiprocessing as mp\nmp.set_start_method("fork")\nb = None\ndef work(i): time.sleep(1); return b[i * 4096]\nif __name__ == "__main__":\n  with mp.Manager() as manager:\n    seen = manager.dict()\n    b = load()\n    with mp.Pool(3) as pool:\n      print("sum", sum(pool.map(work, range(6))), "current", current(), flush=True)\n`,
      /sum 6 current \d+/,
    ],
    [
      'parent-frees',
      110,
      `${helper}\nb = load()\nkids = [fork(lambda: time.sleep(3)) for _ in range(3)]\ndel b\ntime.sleep(2)\nprint("current", current(), "ends", end(kids), flush=True)\n`,
      /ends \[0, 0, 0\]/,
    ],
    [
      'parent-gone',
      110,
      `${helper}\nb = load()\ndef middle():\n  [fork(lambda: (time.sleep(3), open("/tmp/done%d" % os.getpid(), "w").close())[0]) for _ in range(3)]\nend([fork(middle)])\ndel b\ntime.sleep(2)\nprint("current", current(), flush=True)\ntime.sleep(3)\nprint("done", len([f for f in os.listdir("/tmp") if f.startswith("done")]), flush=True)\n`,
      /done 3/,
    ],
  ];
  await withEngine([PYTHON], async (docker) => {
    for (const [label, mb, py, expected] of cases) {
      const { Id } = await docker.containers.create({
        Image: PYTHON,
        Cmd: ['python3', '-c', py],
        HostConfig: { Memory: mb * MB },
      });
      try {
        await docker.containers.start(Id);
        const { StatusCode } = await docker.containers.wait(Id);
        const details = await docker.containers.inspect(Id);
        const out = await logsOf(docker, Id);
        t.diagnostic(`${label}: ${out.trim()}`);
        assert.equal(StatusCode, 0, `${label}: ${out}`);
        assert.equal(details.State.OOMKilled, false, `${label}: ${out}`);
        assert.match(out, expected, `${label}: ${out}`);
        const current = Number(/current (\d+)/.exec(out)?.[1] ?? NaN);
        assert.ok(current <= mb * MB, `${label}: memory.current (${current}) exceeded ${mb} MB`);
      } finally {
        await docker.containers.remove(Id, { force: true });
      }
    }
  });
});
