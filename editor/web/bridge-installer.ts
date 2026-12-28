import type { BridgeTarget, Questions } from '../../desktop/src/protocol.ts';

const installers: Record<BridgeTarget, string> = {
  macos: 'cauldron-bridge-macos.pkg',
  'windows-x64': 'cauldron-bridge-windows-x64.exe',
  'linux-x64': 'cauldron-bridge-linux-x64.tar.gz',
  'linux-arm64': 'cauldron-bridge-linux-arm64.tar.gz',
};
const targets = Object.keys(installers) as BridgeTarget[];
type Files = Record<BridgeTarget, { bytes: number; sha256: string }>;
type Answer = Questions['bridgeInstaller']['answer'];

interface Hints {
  platform: string;
  getHighEntropyValues?(keys: string[]): Promise<{ architecture?: string; bitness?: string }>;
}

/** Chromium can report Linux x86_64 in navigator.platform even on ARM. */
async function preferred(): Promise<BridgeTarget | undefined> {
  const { userAgentData, platform } = navigator as Navigator & { userAgentData?: Hints };
  const system = userAgentData?.platform || platform;
  if (/^mac/i.test(system)) return 'macos';
  if (!/^(win|linux)/i.test(system)) return;

  let hints;
  try {
    hints = await userAgentData?.getHighEntropyValues?.(['architecture', 'bitness']);
  } catch {
    // Architecture hints are optional. Use the legacy platform when the browser declines.
  }
  if (hints?.bitness && hints.bitness !== '64') return;
  const cpu = hints?.architecture || platform;
  if (/^win/i.test(system)) {
    if (!hints?.architecture || /^x86/i.test(cpu)) return 'windows-x64';
  } else {
    if (/\b(arm|arm64|aarch64)\b/i.test(cpu)) return 'linux-arm64';
    if (/\b(x86|x86_64|amd64|x64)\b/i.test(cpu)) return 'linux-x64';
  }
}

/** Bound decoded bytes even for a compressed or chunked response. */
async function read(editor: Document, name: string, limit: number, timeout: number): Promise<Uint8Array<ArrayBuffer>> {
  const url = new URL('bridge/' + name, editor.location.href);
  const response = await fetch(url, {
    mode: 'same-origin', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeout),
  });
  if (response.status !== 200 || !response.body) throw new Error(name + ' unavailable');
  const bytes = new Uint8Array(limit);
  let size = 0;
  for await (const chunk of response.body) {
    if (size + chunk.length > limit) throw new Error(name + ' exceeds the expected size');
    bytes.set(chunk, size);
    size += chunk.length;
  }
  return bytes.subarray(0, size);
}

function valid(entry: Files[BridgeTarget]): boolean {
  return entry && Object.keys(entry).length === 2 && Number.isSafeInteger(entry.bytes) &&
    entry.bytes > 0 && entry.bytes <= 32 * 1024 * 1024 && typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.sha256);
}

async function manifest(editor: Document): Promise<Files> {
  const data = await read(editor, 'installers.json', 16 * 1024, 5_000);
  const release = JSON.parse(new TextDecoder().decode(data)) as { version: number; files: Files };
  if (release?.version !== 1 || Object.keys(release).length !== 2 || !release.files ||
      Object.keys(release.files).length !== targets.length || !targets.every(target => valid(release.files[target]))) {
    throw new Error('Invalid Bridge installer manifest');
  }
  return release.files;
}

async function save(editor: Document, target: BridgeTarget, entry: Files[BridgeTarget]): Promise<void> {
  const name = installers[target];
  const bytes = await read(editor, name, entry.bytes, 60_000);
  if (bytes.length !== entry.bytes) throw new Error(name + ' is incomplete');
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  if (sha256 !== entry.sha256) throw new Error(name + ' checksum mismatch');

  // Save the checked bytes. A second fetch by the browser could get a different file.
  const link = editor.createElement('a');
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  try {
    link.href = url;
    link.download = name;
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

export async function bridgeInstaller(download?: unknown): Promise<Answer> {
  const target = targets.find(key => key === download);
  if (download !== undefined && (!target || !navigator.userActivation?.isActive)) return { targets: [], result: 'failed' };

  // Development builds can omit the installers. Check again on click in case the release changed.
  const answer: Answer = { targets: [] };
  try {
    const editor = top!.document;
    const files = await manifest(editor);
    answer.targets = [...targets];
    if (target) {
      await save(editor, target, files[target]);
      answer.result = 'downloaded';
    } else answer.preferred = await preferred();
  } catch (error) {
    if (target) {
      console.warn('Bridge installer download failed', error);
      answer.result = 'failed';
    }
  }
  return answer;
}
