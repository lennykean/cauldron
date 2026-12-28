// Gets the language servers that come with the page. Each is one static program for Linux, so it runs in every image, and
// a container needs nothing for it except the tools of the language itself.

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildGo, download, once, pack, unpack } from '../debugging/linux-programs.ts';

/** For Python, by Astral. MIT. */
const ty = {
  address: 'https://files.pythonhosted.org/packages/60/2f/d7d65c8cd78e6977d9210f4a08f2e923ef86b8260f784d85fcf0ebfe1f77/ty-1.5.0-py3-none-musllinux_1_2_aarch64.whl',
  checksum: '863714d5126a10890132c4c82d6056e8e87c0971ec89723897bd8ff7bd42a2f7',
  program: 'ty-1.5.0.data/scripts/ty',
  licence: 'ty-1.5.0.dist-info/licenses/LICENSE',
};

/** For Go, by its authors. BSD. They only have the source. */
const gopls = { name: 'gopls', module: 'golang.org/x/tools/gopls', version: 'v0.25.0' };

/** The debugger for Go. MIT. Nothing here uses it, but extensions for Go look for it: see ../container-tools/ready. */
const dlv = { name: 'dlv', module: 'github.com/go-delve/delve', folder: '/cmd/dlv', version: 'v1.28.0' };

/** By its name in the extension: each program, packed, and its licence. */
export async function buildServers(): Promise<Record<string, Uint8Array>> {
  const folders = { ty: await unpackTy(), gopls: await buildGo(gopls), dlv: await buildGo(dlv) };
  return Object.fromEntries(
    Object.entries(folders).flatMap(([name, folder]) => [
      [`${name}.gz`, readFileSync(join(folder, `${name}.gz`))],
      [`${name}-LICENSE.txt`, readFileSync(join(folder, 'LICENSE'))],
    ]),
  );
}

const unpackTy = () =>
  once('ty-1.5.0', async (folder) => {
    const wheel = join(folder, 'wheel');
    unpack(await download(ty.address, ty.checksum), wheel);
    pack(join(wheel, ty.program), join(folder, 'ty.gz'));
    writeFileSync(join(folder, 'LICENSE'), readFileSync(join(wheel, ty.licence)));
    rmSync(wheel, { recursive: true });
  });

if (import.meta.main) for (const [name, { length }] of Object.entries(await buildServers())) console.log(name, length);
