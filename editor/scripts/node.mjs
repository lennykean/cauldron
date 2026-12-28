// VS Code's build runs with the version of Node that VS Code asks for, and not with the one on the PC.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cacheDir } from '../../tools/cache.ts';
import { vscodeDir } from './paths.mjs';

const system = `${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;

/** The path of its program. Downloads it first if it is not there yet. */
export async function vscodeNode() {
	const version = fs.readFileSync(path.join(vscodeDir, '.nvmrc'), 'utf8').trim();
	const name = `node-v${version}-${system}`;
	const folder = path.join(cacheDir, 'node');
	const program = path.join(folder, name, process.platform === 'win32' ? 'node.exe' : 'bin/node');
	if (fs.existsSync(program)) return program;

	console.log(`Downloading Node ${version}`);
	const file = `${name}.${process.platform === 'win32' ? 'zip' : 'tar.gz'}`;
	const get = async name => {
		const response = await fetch(`https://nodejs.org/dist/v${version}/${name}`);
		if (!response.ok) throw new Error(`${response.status} ${response.url}`);
		return Buffer.from(await response.arrayBuffer());
	};
	const [archive, sums] = await Promise.all([get(file), get('SHASUMS256.txt')]);
	if (!sums.toString().includes(`${createHash('sha256').update(archive).digest('hex')}  ${file}\n`)) throw new Error(`${file} does not have the right checksum`);
	fs.mkdirSync(folder, { recursive: true });
	fs.writeFileSync(path.join(folder, file), archive);
	// The `tar` of Windows also unpacks zip files.
	execFileSync('tar', ['-xf', file], { cwd: folder });
	fs.rmSync(path.join(folder, file));
	return program;
}
