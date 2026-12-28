// Says where Chrome for Testing is, and downloads it first if it is not there yet.
//
//   node tools/chrome.ts
//
// The tests share one copy, and one version, so that their results can be compared. A normal Chrome
// updates itself, and does not load an unpacked extension from a program any more. To try another
// version, set CAULDRON_CHROME to its program.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cacheDir } from './cache.ts';

export const chromeVersion = '159.0.8154.112';

/** For each system: its name in the address, its name in the folder, and the program. */
const systems: Record<string, [string, string, string]> = {
  'darwin-arm64': ['mac-arm64', 'mac_arm', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'],
  'darwin-x64': ['mac-x64', 'mac', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'],
  'linux-x64': ['linux64', 'linux', 'chrome'],
  'linux-arm64': ['linux-arm64', 'linux_arm', 'chrome'],
  'win32-x64': ['win64', 'win64', 'chrome.exe'],
};

export async function chromePath(): Promise<string> {
  if (process.env.CAULDRON_CHROME) return process.env.CAULDRON_CHROME;
  const system = systems[`${process.platform}-${process.arch}`];
  if (!system) throw new Error(`There is no Chrome for Testing for ${process.platform}-${process.arch}. Set CAULDRON_CHROME.`);
  const [name, prefix, program] = system;
  // The same folders as @puppeteer/browsers, so that Puppeteer finds it too.
  const all = path.join(cacheDir, 'chrome', 'chrome');
  const folder = path.join(all, `${prefix}-${chromeVersion}`);
  const file = path.join(folder, `chrome-${name}`, program);
  if (existsSync(file)) return file;

  console.error(`Downloading Chrome for Testing ${chromeVersion}`);
  mkdirSync(all, { recursive: true });
  // Under another name until it is complete, because several tests can start at once.
  const work = mkdtempSync(path.join(all, 'download-'));
  try {
    const response = await fetch(`https://storage.googleapis.com/chrome-for-testing-public/${chromeVersion}/${name}/chrome-${name}.zip`);
    if (!response.ok) throw new Error(`${response.status} ${response.url}`);
    const archive = path.join(work, 'chrome.zip');
    await writeFile(archive, response.body!);
    const unpacked = path.join(work, 'unpacked');
    mkdirSync(unpacked);
    // The `tar` of macOS and Windows also unpacks zip files. That of Linux does not.
    if (process.platform === 'linux') execFileSync('unzip', ['-q', archive, '-d', unpacked]);
    else execFileSync('tar', ['-xf', archive, '-C', unpacked]);
    if (!existsSync(folder)) renameSync(unpacked, folder);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return file;
}

if (import.meta.main) console.log(await chromePath());
