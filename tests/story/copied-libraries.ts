// Copied tools bring their shared libraries along, including dynamically loaded ones, without
// language-specific workarounds such as DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/copied-libraries.ts --out FOLDER
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { builtBridge } from '../../server/bridge.ts';
import { openPage, sleep } from '../../editor/tests/harness.mjs';
import { cacheFolder, tree } from '../src/paths.ts';
import { engineOf, finished, run } from './containers.ts';
import { serveRepository } from './repository.ts';

const { values: options } = parseArgs({
  options: { out: { type: 'string', default: join(cacheFolder, 'story', 'copied-libraries') } },
});
mkdirSync(options.out, { recursive: true });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

/** Reads the exact COPY_LIBRARIES script from core/crates/environments/src/needs/tools.rs. */
function copyLibrariesScript(): string {
  const source = readFileSync(join(tree, 'core/crates/environments/src/needs/tools.rs'), 'utf8');
  const match = source.match(/const COPY_LIBRARIES: &str = r#"([\s\S]*?)"#;/);
  if (!match) throw new Error('Could not find COPY_LIBRARIES in tools.rs');
  return match[1]!;
}

/** Reads .NET's after_copy fallback snippet from core/crates/environments/src/needs/languages.rs. */
function dotnetAfterCopyScript(): string {
  const source = readFileSync(join(tree, 'core/crates/environments/src/needs/languages.rs'), 'utf8');
  const match = source.match(/const DOTNET_AFTER_COPY: &str = r#"([\s\S]*?)"#;/);
  if (!match) throw new Error('Could not find DOTNET_AFTER_COPY in languages.rs');
  return match[1]!;
}

const projectFiles: Record<string, string> = {
  // A distribution base without ICU, so tools::together copies .NET on top of it.
  Dockerfile: 'FROM debian:stable-slim\nRUN true\n',
  'App.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
  </PropertyGroup>
</Project>
`,
  'Program.cs': `using System.Globalization;
if (args.Contains("--number")) {
    Console.WriteLine($"num|{1234.5:F1}");
} else {
    var fr = CultureInfo.GetCultureInfo("fr-FR");
    Console.WriteLine($"{fr.Name}|{new DateTime(2026, 12, 26).ToString("MMMM", fr)}");
}
`,
};

const place = mkdtempSync(join(tmpdir(), 'cauldron-copied-libs-'));
for (const [path, text] of Object.entries(projectFiles)) writeFileSync(join(place, path), text);

const repository = await serveRepository(place, 'dotnet-mix');
const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
let code = 0;

try {
  const engine = await engineOf(page);
  say('the page can be used');

  // 1. Real dev environment: .NET copied onto debian:stable-slim without DOTNET_SYSTEM_GLOBALIZATION_INVARIANT.
  await finished(engine.cauldron.environments.create({ from: { git: repository.address }, name: 'dotnet-mix' }));
  say('dotnet-mix environment created');
  await page.screenshot({ path: join(options.out, '1-environment.png') });

  const info = await engine.docker.containers.inspect('dotnet-mix-dev');
  const env = info.Config?.Env ?? [];
  if (env.some((entry) => entry.startsWith('DOTNET_SYSTEM_GLOBALIZATION_INVARIANT='))) {
    throw new Error(`DOTNET_SYSTEM_GLOBALIZATION_INVARIANT is still set in dotnet-mix-dev: ${env.join(', ')}`);
  }
  say('DOTNET_SYSTEM_GLOBALIZATION_INVARIANT is not set');

  const version = (await run(engine, 'dotnet-mix-dev', 'DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 dotnet --version')).trim();
  say(`dotnet --version: ${version}`);
  const copiedDotnet = (await run(
    engine,
    'dotnet-mix-dev',
    `sh -c 'cat /etc/ld.so.conf.d/zzz-cauldron-copied.conf 2>/dev/null || true; echo "---"; echo "count=$(ls /usr/local/lib/cauldron-copied 2>/dev/null | wc -l)"; du -sh /usr/local/lib/cauldron-copied 2>/dev/null || true; ls /usr/local/lib/cauldron-copied 2>/dev/null | tr "\\n" " "'`,
  )).trim();
  say(`dotnet-mix copied libs:\n${copiedDotnet}`);
  if (!copiedDotnet.includes('/lib\n/usr/lib\n/usr/local/lib/cauldron-copied')) {
    throw new Error(`Expected system dirs before cauldron-copied in zzz-cauldron-copied.conf, got:\n${copiedDotnet}`);
  }

  // 2. Programs nobody had in mind on musl: two binaries in one folder (clusterdb + postgres) from
  //    postgres:17-alpine onto alpine:3.20.5 fail without COPY_LIBRARIES and both work with it.
  const script = copyLibrariesScript();
  const withoutLibs = `FROM alpine:3.20.5
COPY --from=postgres:17-alpine /usr/local/bin/clusterdb /usr/local/bin/postgres /tmp/pgbin/
`;
  const withLibs = `FROM alpine:3.20.5
COPY --from=postgres:17-alpine /usr/local/bin/clusterdb /usr/local/bin/postgres /tmp/pgbin/
RUN --mount=from=postgres:17-alpine,target=/from <<'EOF'
set -- /tmp/pgbin
${script}EOF
`;
  await engine.cauldron.files.createFolder({ container: 'dotnet-mix-dev' }, '/tmp/nobody-red').catch(() => {});
  await engine.cauldron.files.write({ container: 'dotnet-mix-dev' }, '/tmp/nobody-red/Dockerfile', new TextEncoder().encode(withoutLibs));
  await run(engine, 'dotnet-mix-dev', 'docker build -t nobody-red /tmp/nobody-red');
  const redOut = (await run(engine, 'dotnet-mix-dev', 'docker run --rm nobody-red /tmp/pgbin/postgres --version 2>&1 || true')).trim();
  say(`postgres without COPY_LIBRARIES: ${redOut.split('\n')[0]}`);
  if (!/Error loading shared library|cannot open shared object file|not found/i.test(redOut)) {
    throw new Error(`Expected missing shared library error without COPY_LIBRARIES, got:\n${redOut}`);
  }

  await engine.cauldron.files.createFolder({ container: 'dotnet-mix-dev' }, '/tmp/nobody-green').catch(() => {});
  await engine.cauldron.files.write({ container: 'dotnet-mix-dev' }, '/tmp/nobody-green/Dockerfile', new TextEncoder().encode(withLibs));
  await run(engine, 'dotnet-mix-dev', 'docker build -t nobody-green /tmp/nobody-green');
  const greenOut = (
    await run(engine, 'dotnet-mix-dev', 'docker run --rm nobody-green sh -c "/tmp/pgbin/clusterdb --version && /tmp/pgbin/postgres --version" 2>&1')
  ).trim();
  say(`clusterdb + postgres with COPY_LIBRARIES: ${greenOut.replace(/\n/g, ' | ')}`);
  if (!greenOut.includes('clusterdb (PostgreSQL)') || !greenOut.includes('postgres (PostgreSQL)')) {
    throw new Error(`Expected both clusterdb and postgres version outputs, got:\n${greenOut}`);
  }
  const muslOrder = (await run(
    engine,
    'dotnet-mix-dev',
    `docker run --rm nobody-green sh -c 'cat /etc/ld-musl-*.path; echo "---"; ls /usr/local/lib/cauldron-copied | wc -l; du -sh /usr/local/lib/cauldron-copied'`,
  )).trim();
  say(`musl path order & copied libs:\n${muslOrder}`);
  if (!muslOrder.includes('/lib\n/usr/local/lib\n/usr/lib\n/usr/local/lib/cauldron-copied')) {
    throw new Error(`Expected cauldron-copied last in ld-musl path, got:\n${muslOrder}`);
  }

  // 3. Library in a subdirectory below /usr/lib (busctl -> libsystemd-shared-257.so).
  const subdirDockerfile = `FROM debian:stable-slim
COPY --from=postgres:latest /usr/bin/busctl /usr/local/bin/busctl
RUN --mount=from=postgres:latest,target=/from <<'EOF'
set -- /usr/local/bin/busctl
${script}EOF
`;
  await engine.cauldron.files.createFolder({ container: 'dotnet-mix-dev' }, '/tmp/subdir-lib').catch(() => {});
  await engine.cauldron.files.write({ container: 'dotnet-mix-dev' }, '/tmp/subdir-lib/Dockerfile', new TextEncoder().encode(subdirDockerfile));
  await run(engine, 'dotnet-mix-dev', 'docker build -t subdir-lib /tmp/subdir-lib');
  const busctlOut = (await run(engine, 'dotnet-mix-dev', 'docker run --rm subdir-lib /usr/local/bin/busctl --version 2>&1')).trim();
  say(`busctl (subdir lib) with COPY_LIBRARIES: ${busctlOut.split('\n')[0]}`);
  if (!/systemd/i.test(busctlOut)) {
    throw new Error(`Expected busctl systemd output, got:\n${busctlOut}`);
  }

  // 4. Fedora (/lib64) search order: system /lib64 must win over /usr/local/lib/cauldron-copied even on collision.
  const fedoraDockerfile = `FROM fedora:latest
RUN mkdir -p /usr/local/lib/cauldron-copied && cp /lib64/libz.so.1 /usr/local/lib/cauldron-copied/libz.so.1
RUN --mount=from=debian:stable-slim,target=/from <<'EOF'
set -- /usr/bin/curl
${script}EOF
`;
  await engine.cauldron.files.createFolder({ container: 'dotnet-mix-dev' }, '/tmp/fedora-order').catch(() => {});
  await engine.cauldron.files.write({ container: 'dotnet-mix-dev' }, '/tmp/fedora-order/Dockerfile', new TextEncoder().encode(fedoraDockerfile));
  await run(engine, 'dotnet-mix-dev', 'docker build -t fedora-order /tmp/fedora-order');
  const fedoraOut = (
    await run(engine, 'dotnet-mix-dev', `docker run --rm fedora-order sh -c 'test -f /usr/local/lib/cauldron-copied/libz.so.1; cat /etc/ld.so.conf.d/zzz-cauldron-copied.conf; echo "---"; ldd /usr/bin/curl | grep libz.so.1'`)
  ).trim();
  say(`fedora order check:\n${fedoraOut}`);
  if (!fedoraOut.includes('=> /lib64/libz.so.1') || fedoraOut.includes('=> /usr/local/lib/cauldron-copied/libz.so.1')) {
    throw new Error(`Expected Fedora system /lib64/libz.so.1 to win over cauldron-copied, got:\n${fedoraOut}`);
  }

  // 5. Cross-libc safety: copying from Alpine (musl) onto Debian (glibc) must copy no musl libraries.
  const crossDockerfile = `FROM debian:stable-slim
RUN --mount=from=alpine:3.20.5,target=/from <<'EOF'
set -- /usr/local/
${script}EOF
`;
  await engine.cauldron.files.createFolder({ container: 'dotnet-mix-dev' }, '/tmp/cross').catch(() => {});
  await engine.cauldron.files.write({ container: 'dotnet-mix-dev' }, '/tmp/cross/Dockerfile', new TextEncoder().encode(crossDockerfile));
  await run(engine, 'dotnet-mix-dev', 'docker build -t cross-libc /tmp/cross');
  const muslCheck = (await run(
    engine,
    'dotnet-mix-dev',
    `docker run --rm cross-libc sh -c 'ls /usr/local/lib/cauldron-copied 2>/dev/null | grep -E "musl|apk" || echo clean'`,
  )).trim();
  say(`cross-libc check: ${muslCheck}`);
  if (muslCheck !== 'clean') {
    throw new Error(`Unexpected musl libraries copied into glibc image: ${muslCheck}`);
  }

  // 6. Real .NET 10 ICU globalization on debian:stable-slim (builds App.dll without InvariantGlobalization).
  const globe = (await run(
    engine,
    'dotnet-mix-dev',
    'cd /workspaces/dotnet-mix && DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 dotnet run --no-restore -p:UseSharedCompilation=false -m:1',
  )).trim();
  say(`dotnet globalization output: ${globe}`);
  if (!globe.includes('fr-FR|décembre')) {
    throw new Error(`Expected French globalization output "fr-FR|décembre", got:\n${globe}`);
  }

  // 7. Older glibc base (debian:bookworm-slim, glibc 2.36): incompatible Ubuntu 24.04 ICU is skipped,
  //    .NET falls back to invariant globalization in Microsoft.NETCore.App.runtimeconfig.json and still runs.
  const afterDotnet = dotnetAfterCopyScript();
  const bookwormDockerfile = `FROM debian:bookworm-slim
COPY --from=mcr.microsoft.com/dotnet/sdk:10.0 /usr/share/dotnet/ /usr/share/dotnet/
RUN --mount=from=mcr.microsoft.com/dotnet/sdk:10.0,target=/from <<'EOF'
set -- /usr/share/dotnet/
${script}${afterDotnet}EOF
ENV DOTNET_ROOT=/usr/share/dotnet
ENV PATH=/usr/share/dotnet:$PATH
COPY app/ /app/
`;
  await run(engine, 'dotnet-mix-dev', 'rm -rf /tmp/dotnet-bookworm && mkdir -p /tmp/dotnet-bookworm/app && cp -a /workspaces/dotnet-mix/bin/Debug/net10.0/. /tmp/dotnet-bookworm/app/');
  await engine.cauldron.files.write({ container: 'dotnet-mix-dev' }, '/tmp/dotnet-bookworm/Dockerfile', new TextEncoder().encode(bookwormDockerfile));
  const bookwormBuild = (await run(engine, 'dotnet-mix-dev', 'docker build --progress=plain -t dotnet-bookworm /tmp/dotnet-bookworm 2>&1')).trim();
  if (!bookwormBuild.includes('cauldron: skipped libicu')) {
    throw new Error(`Expected build log to report skipped incompatible ICU, got:\n${bookwormBuild.slice(-1500)}`);
  }
  const bookwormOut = (
    await run(
      engine,
      'dotnet-mix-dev',
      `docker run --rm dotnet-bookworm sh -c 'ls /usr/local/lib/cauldron-copied 2>/dev/null | grep icu || echo no-icu; DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 dotnet /app/App.dll --number'`,
    )
  ).trim();
  say(`dotnet on bookworm-slim (glibc 2.36): ${bookwormOut.replace(/\n/g, ' | ')}`);
  if (!bookwormOut.includes('no-icu') || !bookwormOut.includes('num|1234.5')) {
    throw new Error(`Expected no-icu and num|1234.5 on bookworm-slim, got:\n${bookwormOut}`);
  }

  await page.screenshot({ path: join(options.out, '2-passed.png') });
  say('all checks passed');
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
} finally {
  await Promise.race([editor.close(), sleep(20_000)]);
  repository.close();
  rmSync(place, { recursive: true, force: true });
}
process.exit(code);
