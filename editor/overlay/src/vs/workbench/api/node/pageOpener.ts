// A program on a PC opens a page in the browser with `xdg-open`, or with the program that the variable BROWSER names. A
// container has no browser. There, both are a program of ours that asks whoever listens at CAULDRON_EDITOR: see
// cli/tools/README.md. For the programs of extensions, this host listens, as VS Code's own does on another computer.

import { createServer, type Socket } from 'net';
import { createRandomIPCHandle } from '../../../base/parts/ipc/node/ipc.net.js';
import { URI } from '../../../base/common/uri.js';
import { IExtHostWindow } from '../common/extHostWindow.js';

const BROWSER = '/opt/cauldron/bin/xdg-open';
/** Longer than any address that a browser takes. */
const MOST = 64 << 10;

export class PageOpener {

	constructor(@IExtHostWindow private readonly window: IExtHostWindow) {
		const path = createRandomIPCHandle();
		const server = createServer(socket => this.serve(socket));
		// Without it, only the programs that open pages miss something.
		server.on('error', error => console.warn(`Programs of extensions cannot open pages: ${error.message}`));
		server.listen(path);
		process.env['CAULDRON_EDITOR'] = path;
		process.env['BROWSER'] ??= BROWSER;
	}

	/** One line of JSON comes, and one goes back. */
	private serve(socket: Socket): void {
		let text = '';
		let isAsked = false;
		socket.setEncoding('utf8');
		socket.on('error', () => socket.destroy());
		socket.on('data', async (part: string) => {
			text += part;
			if (isAsked) {
				return;
			}
			if (text.length > MOST) {
				socket.destroy();
				return;
			}
			if (text.includes('\n')) {
				isAsked = true;
				const problem = await this.open(text.slice(0, text.indexOf('\n'))).catch((error: Error) => error.message);
				socket.end(JSON.stringify(problem ? { errors: `${problem}\n`, exit: 1 } : { exit: 0 }) + '\n');
			}
		});
	}

	/** Returns what went wrong. The window asks the person before it opens a page that they do not know. */
	private async open(question: string): Promise<string | undefined> {
		const { command, arguments: [address] } = JSON.parse(question) as { command: string; arguments: string[] };
		if (command !== 'xdg-open') {
			return `${command} works in a terminal, and not in the programs of an extension`;
		}
		// Files and other programs are for a desktop, which nobody has here.
		if (!/^https?:\/\/[^/]/i.test(address ?? '')) {
			return `${address} is not the address of a page`;
		}
		return await this.window.openUri(URI.parse(address), { allowTunneling: true }) ? undefined : 'Nobody wanted to open the page';
	}
}
