type Target = 'macos' | 'windows-x64' | 'linux-x64' | 'linux-arm64';
interface Manifest {
  version: 1;
  files: Record<Target, { bytes: number; sha256: string }>;
}

export function packageBridge(source: string, output: string): Promise<Manifest>;
export function verifyBridge(source: string, options?: { allowRaw?: boolean }): Promise<Manifest>;
