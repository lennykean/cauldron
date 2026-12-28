"""Offline. Real cache keys, editor assembly and shell, small stand-ins for compilers and npm."""
from pathlib import Path
import os
import shutil
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("restore.sh").read_text()
# The private cache still uses the test machine's actual platform and architecture.
RUNNER = 'uname() { if [[ $1 = -m ]]; then echo x86_64; else echo Linux; fi; }\n' + SCRIPT
LAYERS = ["bridge/client/build/bridge-client.wasm", "cli/tools/dist/tools.json", "cli/tools/dist/tools.tar",
          "cli/terminal/dist/terminal.json", "cli/terminal/dist/terminal.tar"]
MACHINE = ["kernel/build/babayaga.wasm", "cpu/dist/emulator-96m.wasm",
           "cpu/dist/emulator.wasm", "cpu/dist/emulator-1g.wasm",
           "cpu/dist/emulator-3g.wasm", "cpu/dist/translator.wasm", "images/dist/images.wasm", *LAYERS]
STAMP = ".cache/editor/extensions-1.151.1/built-by.ts"


class RestoreTests(unittest.TestCase):
    def write(self, path, data="sample", executable=False):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(data)
        if executable:
            file.chmod(0o755)

    def call(self, *args, code=0, **variables):
        env = dict(HOME=str(self.root), PATH=f"{self.root}/mock:{os.environ['PATH']}",
                   CAULDRON_MAIN=str(self.root), GIT_CONFIG_NOSYSTEM="1", **variables)
        result = subprocess.run(args, cwd=self.root, env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, timeout=20)
        self.assertEqual(result.returncode, code, result.stdout)
        return result.stdout

    def run_job(self, *args, **kwargs):
        return self.call("bash", "-c", RUNNER, "runner", *args, **kwargs)

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.call("git", "init", "-q")
        self.write(".gitignore", ".work/\n.cache/\ndist/\nbuild/\n")
        for name in ["tools/env.sh", "tools/reuse.ts", "tools/cache.ts", "tools/chrome.ts",
                     "debugger/build.ts", "extension/js-debug/build.ts", "extension/debugging/linux-programs.ts",
                     "extension/languages/servers.ts", "editor/tests/extension/manifest.json", "editor/page/manifest.json",
                     "editor/page/open-editor.ts", "editor/vscode-LICENSE.txt"]:
            self.write(name, Path(name).read_text())
        shutil.copytree("editor/scripts", self.root / "editor/scripts")
        for folder in ["editor/patches", "editor/overlay", "node/host", "extension/extension-packs/src",
                       "machine", "desktop", "bridge", "cli", "core/crates/api"]:
            (self.root / folder).mkdir(parents=True, exist_ok=True)
        self.write("editor/page/webview/index.html")
        self.write("extension/extension-packs/build.ts")
        self.write("core/crates/api/input")
        self.write("cli/input")
        self.write("tools/build.sh", """#!/bin/bash
set -eu
echo full >> .work/steps
if [[ $STUB = fail ]]; then exit 7; fi
for f in """ + " ".join(LAYERS) + """; do
  mkdir -p "$(dirname "$f")"
  echo "$STUB" > "$f"
done
if [[ $STUB = change ]]; then echo edited > cli/new; fi
if [[ $STUB = short ]]; then rm cli/tools/dist/tools.tar; fi
""", True)
        self.write("mock/npm", """#!/bin/bash
set -eu
echo "$*" >> ../.work/steps
case "$*" in
  'ci --offline --ignore-scripts --no-audit --no-fund') ;;
  'run -s build') cd ..; bash mock/bundle extension/dist/chrome-mv3 ;;
  *) exit 9 ;;
esac
""", True)
        self.write("editor/web/build.ts", """
import { execFileSync } from 'node:child_process';
execFileSync('bash', ['mock/bundle', 'editor/dist/web', ...process.argv.slice(2)]);
""")
        self.write("mock/bundle", """set -e
out=$1
mkdir -p "$out"
cp -R editor/dist/editor "$out/"
for f in index.html manifest.json editor.html everything.html sidepanel.html offscreen.html; do echo test > "$out/$f"; done
if [[ $2 != --stand-ins ]]; then mkdir "$out/machine"; cp """ +
                   " ".join(MACHINE) + ' "$out/machine/"; fi\n')
        self.call("git", "add", ".")
        self.call("git", "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "inputs")
        self.editor = self.call("node", "--input-type=module", "-e",
                                "import {hashOfChanges} from './editor/scripts/patch.mjs'; console.log(hashOfChanges())").strip()
        for name in ["extensions/item", "node_modules/item", "out/vs/cauldron/extension-host.js",
                     "out/vs/code/browser/chromeExtension/workbench.js"]:
            self.write(f".cache/editor/builds/{self.editor}/{name}")
        self.write(STAMP)
        self.write(".cache/editor/extensions-1.151.1/index.json", '{"version":"1234567890abcdef"}')
        self.write(".cache/editor/extensions-1.151.1/1234567890abcdef.zip")
        self.write(".cache/editor/vscode-1.151.1/extensions/node_modules/typescript/lib/typescript.js")
        for name in ["debug/downloads/debugpy-1.8.23-py2.py3-none-any.whl", "debug/downloads/ms-vscode.js-debug.1.151.0.vsix",
                     "languages/servers/ty-1.5.0/ty.gz", "languages/servers/gopls-v0.25.0-go1.27.5/gopls.gz",
                     "languages/servers/dlv-v1.28.0-go1.27.5/dlv.gz"]:
            self.write(f".cache/{name}")

    def clean(self):
        for folder in [".work", "editor/dist", "extension/dist", "bridge/client/build", "bridge/dist", "cli/tools/dist",
                       "cli/terminal/dist", "kernel/build", "images/dist", "cpu/dist", "core/dist", "node/dist"]:
            if (self.root / folder).exists():
                shutil.rmtree(self.root / folder)

    def warm(self):
        self.run_job("build", STUB="first")
        for name in [*MACHINE, "kernel/build/babayaga.wat", "node/dist/node-24.js", "node/dist/node-24.LICENSE.txt",
                     "core/dist/web/wci_core_web.js", "core/dist/web/wci_core_web_bg.wasm",
                     "core/dist/stand-ins/wci_stand_ins_web.js", "core/dist/stand-ins/wci_stand_ins_web_bg.wasm"]:
            self.write(name)
        self.write("bridge/dist/linux/cauldron-bridge", executable=True)
        entries = self.run_job("keys").splitlines()
        self.assertEqual(len(entries), 7)
        for entry in entries:
            if not entry.startswith("runner-machine-v1 "):
                self.call("node", "tools/reuse.ts", *entry.split(), "--", "true")
        self.clean()

    def test_clean_jobs_and_other_consumers(self):
        self.warm()
        self.run_job("check")
        self.assertFalse((self.root / ".work/steps").exists())
        for args in [("page", "bridge"), ("extension",), ("stand-ins",)]:
            with self.subTest(args=args):
                self.clean()
                self.run_job(*args)
                self.assertEqual((self.root / "bridge/dist/linux/cauldron-bridge").exists(), len(args) > 1)
                self.assertEqual((self.root / LAYERS[0]).exists(), args[0] != "stand-ins")
                if args[0] != "stand-ins":
                    self.assertEqual((self.root / LAYERS[0]).read_text(), "first\n")

    def test_cold_is_distinct_from_bad_input(self):
        self.warm()
        self.write("cli/input", "changed")
        self.assertIn("Cold runner-machine-v1", self.run_job("check", code=3))
        self.assertIn("cannot restore runner-machine-v1", self.run_job("page", code=1))
        self.write("editor/overlay/new.ts")
        self.assertIn("Cold ", self.run_job("check", code=3))
        (self.root / "editor/overlay/new.ts").unlink()
        self.write(STAMP, "other")
        self.assertIn("Wrong extension stamp", self.run_job("check", code=1))
        self.assertFalse((self.root / ".work/steps").exists())

    def test_extension_packs_change_during_assembly(self):
        self.warm()
        # Replace the shared directory between the first check and the real
        # assembler. In the last case it has even changed back by the end.
        self.write("mock/node", """#!/bin/bash
set -eu
if [[ $1 != editor/scripts/assemble.mjs ]]; then exec "$NODE" "$@"; fi
packs=.cache/editor/extensions-1.151.1
if [[ $CHANGE != stamp ]]; then mv "$packs" .work/first; mv .work/second "$packs"; fi
"$NODE" "$@"
if [[ $CHANGE = stamp ]]; then echo other > "$packs/built-by.ts"; fi
if [[ $CHANGE = back || $CHANGE = archive ]]; then mv "$packs" .work/second; mv .work/first "$packs"; fi
""", True)
        packs = (self.root / STAMP).parent
        for change in ("stamp", "version", "back", "archive"):
            with self.subTest(change=change):
                self.clean()
                self.write(STAMP)
                self.write(packs / "index.json", '{"version":"1234567890abcdef"}')
                self.write(packs / "1234567890abcdef.zip")
                self.write(".work/second/built-by.ts")
                version = "1234567890abcdef" if change == "archive" else "abcdef1234567890"
                self.write(".work/second/index.json", '{"version":"' + version + '"}')
                self.write(f".work/second/{version}.zip", "other")
                output = self.run_job("page", code=1, NODE=shutil.which("node"), CHANGE=change)
                self.assertIn("Wrong extension stamp" if change == "stamp" else "Desktop extension packs changed", output)
                self.assertNotIn("Ready for", output)
                self.assertFalse((self.root / "editor/dist/web/index.html").exists())

    def test_missing_from_a_publication_is_not_always_a_missing_stamp(self):
        stamp = self.root / STAMP
        stamp.unlink()
        self.assertIn("built-by.ts", self.run_job("check", code=3))
        self.write(STAMP)
        # The editor disappeared during the lookup and returned before the
        # diagnostic. Neither file is missing when we check it again.
        self.write("editor/scripts/published.mjs", "export function readPublished() { return false; }")
        output = self.run_job("check", code=1)
        self.assertIn("Cannot verify the editor publication", output)
        self.assertNotIn("Cold ", output)
        self.assertNotIn("built-by.ts", output)

    def test_pin_covers_installation_and_is_released_on_failure_too(self):
        self.warm()
        reader = self.root / "editor/scripts/published.mjs"
        reader.rename(reader.with_name("original.mjs"))
        self.write(reader, """
export * from './original.mjs';
import { writeFileSync, unlinkSync } from 'node:fs';
export function pinBuild(web) {
  writeFileSync('.work/held', web, { flag: 'wx' });
  return () => unlinkSync('.work/held');
}
""")
        npm = self.root / "mock/npm"
        npm.rename(npm.with_name("original"))
        self.write(npm, """#!/bin/bash
set -eu
[[ $(cat ../.work/held) = "$EXPECTED" ]] || exit 8
if [[ $FAIL = "${PWD##*/}" ]]; then echo "npm failed in $FAIL"; exit 7; fi
exec ../mock/original "$@"
""", True)
        for fail in ("", "desktop"):
            with self.subTest(fail=fail):
                self.clean()
                result = self.run_job("page", code=7 if fail else 0, FAIL=fail,
                                      EXPECTED=str(self.root / ".cache/editor/builds" / self.editor))
                self.assertIn("npm failed in desktop" if fail else "Ready for page", result)
                self.assertFalse((self.root / ".work/held").exists())

    def test_incomplete_cache_is_an_error(self):
        self.warm()
        file = next((self.root / ".cache/built/runner-machine-v1").glob("*/.work/runner-machine/tools.tar"))
        file.unlink()
        self.assertIn("tools.tar", self.run_job("check", code=1))
        self.assertFalse((self.root / ".work/steps").exists())

    def test_missing_download_or_changed_version_stops_before_assembly(self):
        file = self.root / ".cache/languages/servers/dlv-v1.28.0-go1.27.5/dlv.gz"
        file.unlink()
        self.assertIn("dlv.gz", self.run_job("check", code=1))
        self.write("extension/js-debug/build.ts", "const version = 'other';")
        self.assertIn("extension/js-debug/build.ts", self.run_job("check", code=1))
        self.assertFalse((self.root / ".work/steps").exists())

    def test_assembly_must_not_change_a_machine_file(self):
        self.warm()
        with (self.root / "mock/bundle").open("a") as script:
            script.write('echo wrong > "$out/machine/bridge-client.wasm"\n')
        self.assertIn("bridge-client.wasm", self.run_job("page", code=1))

    def test_publish_only_clean_successful_builds(self):
        self.assertIn("BUSYBOX", self.run_job("build", BUSYBOX="custom", code=1))
        self.run_job("build", STUB="fail", code=7)
        self.clean()
        self.assertIn("tools.tar", self.run_job("build", STUB="short", code=1))
        self.clean()
        self.assertIn("changed during", self.run_job("build", STUB="change", code=1))
        self.assertFalse((self.root / ".cache/built/runner-machine-v1").exists())
        self.clean()
        (self.root / "cli/new").unlink()
        self.run_job("build", STUB="first")
        self.clean()
        self.run_job("build", STUB="second", code=1)
        self.assertEqual((self.root / LAYERS[0]).read_text(), "second\n")

    def test_snapshot_before_the_editor_lock(self):
        (self.root / "editor/scripts/source.mjs").unlink()
        self.assertIn("dd463282c", self.run_job("build", STUB="first", code=1))
        self.assertFalse((self.root / ".work/steps").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
