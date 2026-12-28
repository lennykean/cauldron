// In a fresh project in the real page, apply one manifest with the node off, then start it.
// v8s/README.md describes the build and the one argument, the Linux binary for the node.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep } from '../../editor/tests/harness.mjs';
import type { EnvironmentEvent } from '../../extension/api-client/src/index.ts';
import { tree } from '../src/paths.ts';
import { begin, copyToVolume, engineOf, run, type Engine } from './containers.ts';
import { memoryOf, type Memory } from './memory.ts';

const { values, positionals: [binary] } = parseArgs({
  allowPositionals: true,
  options: { out: { type: 'string' } },
});
if (!binary) throw new Error('Give the Linux arm64 binary as the first argument');
const mirror = process.env.CAULDRON_MIRROR;
if (!mirror) throw new Error('Source tools/env.sh for the project Docker mirror');
const project = join(tree, 'v8s/project');
const server = 'lab-k3s-1';
const node = 'lab-node-1';
const dev = 'lab-dev';
const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1)}s load ${loadavg()[0].toFixed(2)}  ${text}`);
const folder = join(tree, '.work/v8s');
mkdirSync(values.out ?? folder, { recursive: true });
const out = values.out ?? mkdtempSync(join(folder, 'page-'));
say('Opening the page, logs in ' + out);
const profile = mkdtempSync(join(out, 'profile-'));
try {
  const editor = await openPage({
    address: '', profile, headless: true, args: ['--use-mock-keychain'],
    server: { registries: { 'registry-1.docker.io': 'http://' + mirror } },
  });
  try {
    say(await editor.browser.version());
    const engine = await engineOf(editor.page);
    try {
      await exercise(engine, () => memoryOf(editor.browser, engine.connection));
      await editor.screenshot(join(out, 'running.png'));
    } catch (error) {
      // Preserve the original failure even if the engine cannot supply its logs.
      console.error(error);
      process.exitCode = 1;
    } finally {
      for (const container of await engine.docker.containers.list({ all: true })) {
        say(`${container.Names} ${container.State} ${container.Id}`);
        if (!container.Names?.includes('/' + node)) continue;
        const decoder = new TextDecoder();
        let log = '';
        for await (const { data } of await engine.docker.containers.logs(container.Id)) log += decoder.decode(data, { stream: true });
        log += decoder.decode();
        if (!log.trim()) log = `No output from ${node} (state ${container.State})`;
        writeFileSync(join(out, 'node.log'), log);
        console.log(log.slice(-2000));
      }
    }
  } finally {
    try {
      writeFileSync(join(out, 'page.log'), editor.log.join('\n') || 'No page console messages or errors');
    } finally {
      await editor.close();
    }
  }
} finally {
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}

interface Pod {
  metadata: { name: string; uid: string };
  spec: { nodeName?: string };
  status: {
    phase: string;
    podIP?: string;
    message?: string;
    conditions?: { type: string; status: string }[];
    containerStatuses?: { containerID: string; ready: boolean; restartCount: number }[];
  };
}

interface Slice {
  endpoints?: { targetRef: { uid: string }; addresses: string[]; conditions: { ready: boolean } }[];
  ports?: { port: number }[];
}

async function exercise(engine: Engine, memory: () => Promise<Memory>): Promise<void> {
  const { docker, cauldron } = engine;
  say('Copying the project and node into lab');
  await copyToVolume(engine, project, 'lab');
  await cauldron.files.write({ volume: 'lab' }, '/node/v8s', readFileSync(binary), { mode: 0o755 });
  await start('Creating lab', cauldron.environments.create({ from: { volume: 'lab' } }));
  const spare = await docker.containers.inspect(node);
  assert.equal(spare.State.Running, false);
  assert.equal(spare.Config.Hostname, spare.Id.slice(0, 12));
  assert.equal(spare.Config.Labels?.['cauldron.project'], 'lab');
  assert.ok(spare.Mounts.some(m => m.Destination === '/var/run/docker.sock'));
  assert.ok(spare.Mounts.some(m => m.Destination === '/etc/rancher' && !m.RW));
  assert.deepEqual(Object.keys(spare.NetworkSettings.Networks), ['lab_default']);
  const network = spare.NetworkSettings.Networks.lab_default.NetworkID;
  assert.ok(network);
  assert.equal((await docker.networks.inspect(network)).Labels['cauldron.project'], 'lab');
  say(`node ${spare.Id} off, hostname ${spare.Config.Hostname}, project lab, network ${network}, Docker socket and read-only config mounted`);
  const kubectl = (args: string) => run(engine, server, 'kubectl ' + args);
  await waitFor('k3s', async () => {
    const command = 'kubectl get --raw /readyz';
    const check = await begin(engine, server, command);
    const code = await check.ended;
    if (code !== 0 || check.output.trim() !== 'ok') return `${command} exit ${code}, ${check.output.trim() || 'no output'}`;
  });
  say(await kubectl(`apply -f - <<'YAML'\n${readFileSync(join(project, 'web.yaml'), 'utf8')}\nYAML`));
  const pods = async (): Promise<Pod[]> => JSON.parse(await kubectl('get pods -l app=web -o json')).items;
  await waitFor('three Pods', async () => {
    const count = (await pods()).length;
    if (count !== 3) return `found ${count}`;
  });
  const pending = await pods();
  assert.equal(JSON.parse(await kubectl('get nodes -o json')).items.length, 0);
  assert.equal((await docker.containers.list({ all: true })).filter(c => c.Labels['io.kubernetes.pod.uid']).length, 0);
  assert.equal(pending.filter(p => p.status.phase === 'Pending' && !p.spec.nodeName).length, 3);
  const uids = pending.map(p => p.metadata.uid).sort();
  assert.equal(new Set(uids).size, 3);
  say(`no Nodes or Pod containers, three unassigned Pending Pods ${uids.join(' ')}`);
  await checkDeployment('red', 1);
  await start('Starting the node', cauldron.environments.open('lab', { containers: ['node'] }));
  const victim = uids[0];
  const first = await verify();
  await checkDeployment('green', 0);
  const id = first.get(victim)!;
  assert.match(id, /^[0-9a-f]{64}$/);
  const killing = performance.now();
  const killed = (await run(engine, dev, 'docker kill ' + id)).trim();
  assert.equal(killed, id);
  say('docker kill ' + id);
  const after = await verify(id);
  const elapsed = Math.round(performance.now() - killing);
  for (const uid of uids) assert.equal(after.get(uid) !== first.get(uid), uid === victim);
  say(`all three Pods kept their UIDs, only the killed container changed, three HTTP replies ${elapsed} ms after issuing docker kill`);
  await checkDeployment('recovery', 0);

  async function checkDeployment(log: string, expected: number) {
    const path = join(out, log + '.log');
    writeFileSync(path, `load ${loadavg().join(' ')}\n`);
    async function record(command: string, exit = 0) {
      say(command);
      appendFileSync(path, command + '\n');
      const result = await begin(engine, server, command);
      const code = await result.ended;
      const text = `${result.output}\nexit ${code}`;
      appendFileSync(path, text + '\n');
      say(text);
      assert.equal(code, exit, command);
      return result.output.trim();
    }
    if (expected === 0) await record('kubectl rollout status deployment/web --timeout=60s');
    const check = `ready=$(kubectl get deployment web -o jsonpath='{.status.readyReplicas}') || exit 2
echo "\${ready:-0}/3 replicas ready"
test "\${ready:-0}" = 3`;
    assert.equal(await record(check, expected), expected === 0 ? '3/3 replicas ready' : '0/3 replicas ready');
    assert.ok(await record('kubectl get nodes,deployments,pods,services,endpointslices -o wide'), 'kubectl returned no resources');
    const { programs } = await cauldron.machine();
    const usage = await memory();
    let note;
    if (!usage.each.length) note = 'no running containers for Docker stats';
    else if (usage.each.some(line => line.endsWith(' 0'))) note = '0 MB means rounded down or unavailable in Docker stats';
    const sizes = JSON.stringify({
      programs: programs ?? 'no program limit reported by the engine',
      memoryMB: { ...usage, page: usage.page || 'renderer footprint unavailable' },
      note,
    });
    appendFileSync(path, sizes + '\n');
    say(sizes);
  }

  async function verify(killed?: string) {
    let current: Pod[] = [];
    let slices: Slice[] = [];
    await waitFor('three ready service endpoints', async () => {
      const { State } = await docker.containers.inspect(node);
      if (!State.Running) throw new Error(`${node} ${State.Status}, exit ${State.ExitCode} ${State.Error}`);
      current = await pods();
      const waiting = current.map(({ metadata, spec, status }) => {
        const container = status.containerStatuses?.[0];
        if (killed && container?.containerID === 'docker://' + killed) return metadata.name + ' still reports the killed container';
        if (container?.ready) return '';
        return [metadata.name, spec.nodeName, status.phase, status.podIP, status.message || 'not ready'].filter(Boolean).join(' ');
      }).filter(Boolean);
      if (current.length !== 3 || waiting.length) return `${current.length} web Pods, waiting for ${waiting.sort().join(', ') || 'three replicas'}`;
      slices = JSON.parse(await kubectl('get endpointslices -l kubernetes.io/service-name=web -o json')).items;
      // The Service controller may still list the previous address after the replacement starts.
      const ready = slices.flatMap(s => s.endpoints ?? []).filter(e => e.conditions.ready);
      if (ready.length !== 3 || !current.every(p => ready.some(e => e.targetRef.uid === p.metadata.uid && e.addresses[0] === p.status.podIP))) {
        return `Pod addresses ${current.map(p => p.status.podIP)}, ready endpoints ${JSON.stringify(ready)}`;
      }
    });
    assert.deepEqual(current.map(p => p.metadata.uid).sort(), uids);
    const endpoints = slices.flatMap(s => s.endpoints ?? []);
    assert.deepEqual(endpoints.map(e => e.targetRef.uid).sort(), uids);
    for (const slice of slices) assert.deepEqual(slice.ports?.map(p => p.port), [80]);
    const all = await docker.containers.list({ all: true });
    if (killed) assert.equal(all.some(c => c.Id === killed), false);
    const actual = all.filter(c => c.Labels['io.kubernetes.pod.uid']);
    assert.equal(actual.length, 3);
    assert.equal(new Set(current.map(p => p.status.podIP)).size, 3);
    assert.equal((await docker.containers.inspect(node)).NetworkSettings.Networks.lab_default.NetworkID, network);
    const ids = new Map<string, string>();
    for (const { metadata, spec, status } of current) {
      const { uid } = metadata;
      const container = actual.find(c => c.Labels['io.kubernetes.pod.uid'] === uid)!;
      assert.equal(container.State, 'running');
      assert.equal(container.Labels['cauldron.project'], 'lab');
      assert.equal(container.Labels['io.kubernetes.pod.name'], metadata.name);
      assert.equal(container.NetworkSettings.Networks.lab_default.NetworkID, network);
      assert.equal(spec.nodeName, 'v8s');
      assert.equal(status.phase, 'Running');
      assert.equal(status.conditions?.find(c => c.type === 'Ready')?.status, 'True');
      assert.equal(status.containerStatuses?.[0]?.containerID, 'docker://' + container.Id);
      assert.equal(status.containerStatuses?.[0]?.restartCount, killed && uid === victim ? 1 : 0);
      const ip = container.NetworkSettings.Networks.lab_default.IPAddress;
      assert.ok(isIPv4(ip));
      assert.equal(status.podIP, ip);
      assert.deepEqual(endpoints.find(e => e.targetRef.uid === uid)?.addresses, [ip]);
      assert.match(await run(engine, dev, `wget -T 5 -qO- http://${ip}/`), /Welcome to nginx!/);
      // What Kubernetes mounts by itself is enough to ask the API who this is.
      const inside = await run(engine, container.Id, `echo "$LINE"; cd /var/run/secrets/kubernetes.io/serviceaccount && cat namespace && echo && curl -sS --max-time 20 --cacert ca.crt -H "Authorization: Bearer $(cat token)" -H 'Content-Type: application/json' -d '{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview"}' "https://$KUBERNETES_SERVICE_HOST:$KUBERNETES_SERVICE_PORT/apis/authentication.k8s.io/v1/selfsubjectreviews"`);
      const [line, namespace, ...answer] = inside.trim().split('\n');
      assert.deepEqual([line, namespace], ['hello from a ConfigMap, kept', 'default']);
      const { userInfo } = JSON.parse(answer.join('\n')).status;
      assert.equal(userInfo.username, 'system:serviceaccount:default:default');
      assert.deepEqual(userInfo.extra['authentication.kubernetes.io/pod-uid'], [uid]);
      ids.set(uid, container.Id);
      say(`${metadata.name} ${uid} docker://${container.Id} ${ip}:80 answered, and the API knows it as ${userInfo.username}`);
    }
    return ids;
  }
}

async function start(what: string, events: Promise<ReadableStream<EnvironmentEvent>>) {
  say(what);
  let ended = false;
  for await (const event of await events) {
    if ((event.type === 'step' && event.status === 'error') || (event.type === 'message' && event.level === 'error')) say(event.text);
    if (event.type !== 'end') continue;
    if (event.code !== 0) throw new Error(`${what} failed with exit ${event.code}, ${event.error ?? 'no error text'}`);
    ended = true;
  }
  assert.ok(ended, what + ' stopped without an end event');
}

async function waitFor(what: string, check: () => Promise<string | undefined>) {
  const end = Date.now() + 120_000;
  let last = '';
  for (;;) {
    const reason = await check();
    if (reason === undefined) return;
    if (last !== reason) say(`Waiting for ${what}, ${reason}`);
    last = reason;
    if (Date.now() >= end) throw new Error(`Timed out waiting for ${what}, ${reason}`);
    await sleep(1500);
  }
}
