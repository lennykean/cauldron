/**
 * Kills the writer at random moments many times, natively and in Chrome, and verifies zero
 * corruption after every single kill: `npm run crash`.
 */

import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Image } from "../../machine/src/types.ts";
import { startServer } from "../../server/serve.ts";
import { limitThisScript } from "../../tools/limit.ts";
import { Chrome } from "./lib/chrome.ts";
import { openStore, pull, root, storeFolder } from "./lib/images.ts";

limitThisScript({ megabytes: 3000, seconds: 900 });

const bin = `${root}/dist/wci-images`;
const workDir = `${root}/cache/crash-work`;

/** Only what the container needs of an image. */
function copyImage({ id, layers }: Image, folder: string): void {
  const names = [`image-${id.slice(7)}.index`, ...layers.map(({ digest }) => `layer-${digest.slice(7)}.tar`)];
  for (const name of names) cpSync(`${storeFolder}/${name}`, `${folder}/${name}`);
}

function nextRand(state: { s: number }): number {
  state.s = (Math.imul(state.s, 1664525) + 1013904223) >>> 0;
  return state.s;
}

/** Kills a native process so many times. With an image, it writes to a container on top of it. */
async function runNativeKills(
  label: string,
  rounds: number,
  image?: Image,
): Promise<{ kills: number; totalVerifiedOps: number }> {
  const beforeDir = `${workDir}/native-${label}-before`;
  const foundDir = `${workDir}/native-${label}-found`;
  rmSync(beforeDir, { recursive: true, force: true });
  rmSync(foundDir, { recursive: true, force: true });

  const rng = { s: image ? 0xdead_beef : 0x1357_9bdf };
  let totalVerifiedOps = 0;

  for (let round = 0; round < rounds; round++) {
    const seed = (image ? 5000 : 100) + round;
    const fresh = round % 5 === 0;
    if (fresh) {
      rmSync(beforeDir, { recursive: true, force: true });
      rmSync(foundDir, { recursive: true, force: true });
      mkdirSync(beforeDir, { recursive: true });
      mkdirSync(foundDir, { recursive: true });
      if (image) {
        for (const folder of [beforeDir, foundDir]) copyImage(image, folder);
      }
    } else {
      rmSync(beforeDir, { recursive: true, force: true });
      cpSync(foundDir, beforeDir, { recursive: true });
    }

    const args = ["crash-write", foundDir, String(seed), ...(image ? ["--image", image.id] : [])];
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let lastDone = 0;
    let stderr = "";
    let sawFirst!: () => void;
    const firstOp = new Promise<void>((resolve) => (sawFirst = resolve));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    createInterface({ input: child.stdout }).on("line", (line) => {
      const n = Number(line.trim());
      if (Number.isFinite(n) && n > lastDone) {
        if (lastDone === 0) sawFirst();
        lastDone = n;
      }
    });

    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    // Wait until at least one operation is committed (or 3s max), then kill at a random moment.
    await Promise.race([firstOp, new Promise((r) => setTimeout(r, 3000))]);
    const delayMs = 2 + (nextRand(rng) % 45);
    await new Promise((r) => setTimeout(r, delayMs));
    const committedBeforeKill = lastDone;
    child.kill("SIGKILL");
    await exited;

    if (stderr.trim()) {
      throw new Error(`native ${label} round ${round} writer stderr: ${stderr.trim()}`);
    }

    const checkArgs = [
      "crash-check",
      beforeDir,
      foundDir,
      String(seed),
      String(committedBeforeKill),
      ...(image ? ["--image", image.id] : []),
    ];
    const out = execFileSync(bin, checkArgs, { encoding: "utf8" }).trim();
    const verified = Number(out);
    if (!Number.isFinite(verified) || verified < committedBeforeKill) {
      throw new Error(`native ${label} round ${round}: unexpected verify output ${out}`);
    }
    totalVerifiedOps += verified;
  }

  rmSync(beforeDir, { recursive: true, force: true });
  rmSync(foundDir, { recursive: true, force: true });
  return { kills: rounds, totalVerifiedOps };
}

/** Kills the entire Chrome process mid-OPFS write and verifies persistence across restarts. */
async function runChromeProcessKills(address: string, rounds: number): Promise<{ kills: number; totalVerifiedOps: number }> {
  const profile = `${workDir}/chrome-process-kill-profile`;
  rmSync(profile, { recursive: true, force: true });
  const rng = { s: 0xfeed_face };
  let totalVerifiedOps = 0;

  try {
    for (let round = 0; round < rounds; round++) {
      const seed = 9000 + round;
      const fresh = round % 3 === 0;
      const chrome = await Chrome.start({ profile });
      let committed = 0;
      try {
        const run = await chrome.open(address);
        await run("startExternalCrashWriter", seed, fresh);
        const waitStart = performance.now();
        while (committed === 0 && performance.now() - waitStart < 5000) {
          committed = await run("getExternalCrashDone");
          if (committed === 0) await new Promise((r) => setTimeout(r, 5));
        }
        const delayMs = 15 + (nextRand(rng) % 85);
        await new Promise((r) => setTimeout(r, delayMs));
        committed = await run("getExternalCrashDone");
        // Abruptly hard-kill the entire Chrome process while OPFS writes are in flight!
        await chrome.kill();
      } catch (err) {
        await chrome.kill();
        throw err;
      }

      // Relaunch Chrome against the exact same OPFS profile and verify consistency.
      const verifyChrome = await Chrome.start({ profile });
      try {
        const run = await verifyChrome.open(address);
        const verified = await run("checkExternalCrash", seed, committed, fresh);
        totalVerifiedOps += verified;
      } finally {
        await verifyChrome.close();
      }
    }
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
  return { kills: rounds, totalVerifiedOps };
}

const store = await openStore();
const alpine = await pull(store, "alpine");
store.close();
mkdirSync(workDir, { recursive: true });

try {
  const nativeVol = await runNativeKills("volume", 30);
  console.log(`PASS  native volume kills: ${nativeVol.kills} kills, ${nativeVol.totalVerifiedOps} verified ops, 0 corruptions`);

  const nativeCtr = await runNativeKills("container", 20, alpine);
  console.log(`PASS  native container (alpine) kills: ${nativeCtr.kills} kills, ${nativeCtr.totalVerifiedOps} verified ops, 0 corruptions`);

  const server = await startServer({ folder: `${root}/dist/volumes`, port: 0 });
  const address = `${server.origin}/index.html`;
  try {
    const chrome = await Chrome.start();
    try {
      const run = await chrome.open(address);
      const workerKills = await run("testCrashWorkerKills", 15);
      console.log(`PASS  Chrome worker kills (OPFS): ${workerKills.kills} kills, ${workerKills.totalVerifiedOps} verified ops, 0 corruptions`);
    } finally {
      await chrome.close();
    }

    const procKills = await runChromeProcessKills(address, 15);
    console.log(`PASS  Chrome process kills (OPFS): ${procKills.kills} kills, ${procKills.totalVerifiedOps} verified ops, 0 corruptions`);
  } finally {
    await server.close();
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
