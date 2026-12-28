// Runs other programs with an environment that keeps their files inside the cache. It also hides the user's own npm
// settings, so that no request carries their login.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { vscodeNode } from './node.mjs';
import { vscodeCommit, vscodeDir, workDir } from './paths.mjs';

const home = path.join(workDir, 'home');
const xdg = name => path.join(workDir, 'xdg', name);
fs.mkdirSync(home, { recursive: true });
fs.closeSync(fs.openSync(path.join(home, '.npmrc'), 'a'));

export const env = {
	...process.env,
	HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
	npm_config_userconfig: path.join(home, '.npmrc'), npm_config_globalconfig: path.join(home, 'npmrc-global'), npm_config_cache: path.join(workDir, 'npm-cache'),
	XDG_DATA_HOME: xdg('data'), XDG_CACHE_HOME: xdg('cache'), XDG_STATE_HOME: xdg('state'), XDG_CONFIG_HOME: xdg('config'), PNPM_HOME: xdg('pnpm-home'),
	BUILD_SOURCEVERSION: vscodeCommit,
	GIT_CEILING_DIRECTORIES: workDir, // `git apply` must not take this project's own repository into account
};

export function run(command, args, options = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: 'inherit', env, ...options });
		child.on('error', reject);
		child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} failed (${code})`)));
	});
}

/** Runs a script of VS Code. What it starts finds the same Node first. */
export async function vscodeRun(args, cwd) {
	const node = await vscodeNode();
	await run(node, args, { cwd, env: { ...env, PATH: `${path.dirname(node)}${path.delimiter}${env.PATH}` } });
}

/** The pnpm version that VS Code asks for. */
export async function pnpm(args, cwd) {
	const version = JSON.parse(fs.readFileSync(path.join(vscodeDir, 'package.json'), 'utf8')).packageManager.split('@')[1];
	const tools = path.join(workDir, 'tools');
	const main = path.join(tools, 'node_modules', 'pnpm', 'package.json');
	if (!fs.existsSync(main) || JSON.parse(fs.readFileSync(main, 'utf8')).version !== version) {
		fs.mkdirSync(tools, { recursive: true });
		fs.writeFileSync(path.join(tools, 'package.json'), '{"private":true}');
		await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', `pnpm@${version}`], { cwd: tools, shell: process.platform === 'win32' });
	}
	console.log(`pnpm ${args[0]} in ${path.relative(workDir, cwd)}`);
	await vscodeRun([path.join(path.dirname(main), 'bin', 'pnpm.mjs'), ...args], cwd);
}
