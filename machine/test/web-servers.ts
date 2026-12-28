// What people do with a web server: it serves files to other containers and to a preview, gets
// new settings while it runs, writes a log, and ends cleanly. The servers run as with
// `docker run -p 8080:80 IMAGE`: with the entry point, command and environment of the image.
import type { Case } from './cases.ts';
import { connectPreview, opens, request } from './network-cases.ts';
import { anyPort, encode, expect, expectEqual, inNetwork, type Sandbox, sleep, until } from './sandbox.ts';

interface Server {
  image: string;
  /** The folder with the pages. */
  pages: string;
  /** A shell command that adds a header to all answers. */
  change: string;
  /** Has it read its settings again. */
  reload: number;
  /** The image's own, for `docker stop`. */
  stop: number;
}

const [SIGHUP, SIGQUIT, SIGUSR1, SIGWINCH] = [1, 3, 10, 28];
const PORT = anyPort();

/** The settings of an image, as far as these tests need them. */
async function settingsOf(sandbox: Sandbox, image: string) {
  const about = JSON.parse(new TextDecoder().decode(await sandbox.read(`rootfs/${image}.json`)));
  const config = about.config ?? about;
  return {
    args: [...(config.Entrypoint ?? []), ...(config.Cmd ?? [])] as string[],
    options: { env: config.Env as string[], workingDir: (config.WorkingDir || '/') as string },
  };
}

/** Asks as the browser does, and returns the header of the answer and its text. */
async function ask(preview: ReturnType<typeof connectPreview>, target: string) {
  preview.send({ ...request(target), port: PORT });
  let answer = await preview.next();
  while (answer.type === 'ports') answer = await preview.next();
  if (answer.type !== 'answer') throw new Error(`No answer for ${target}: ${JSON.stringify(answer)}`);
  const decoder = new TextDecoder();
  for (let text = ''; ; ) {
    const part = await preview.next();
    if (part.type === 'end') return { status: answer.status, headers: new Headers(answer.headers), text };
    if (part.type !== 'data') throw new Error(`The answer for ${target} breaks off: ${JSON.stringify(part)}`);
    text += decoder.decode(part.data, { stream: true });
  }
}

const serves = ({ image, pages, change, reload, stop }: Server): Case => ({
  image,
  seconds: 90,
  async run(sandbox) {
    const { args, options } = await settingsOf(sandbox, image);
    const web = await sandbox.container(image, {
      networks: [inNetwork(1, 2, 'web')],
      ports: [{ protocol: 'tcp', containerPort: 80, hostAddress: '127.0.0.1', hostPort: PORT }],
    });
    const client = await sandbox.container('alpine', { networks: [inNetwork(1, 3, 'client')] });
    const shell = await client.start(['cat'], { input: true });
    const inClient = async (command: string) => (await (await client.exec(['sh', '-c', command])).result()).stdout;
    const get = (path: string) => inClient(`wget -q -S -O - http://web${path} 2>&1`);

    const start = performance.now();
    const server = await web.start(args, options);
    await opens(web, 80, 60);
    expect((await get('/')).includes('200 OK'), 'The first page');
    const first = performance.now() - start;

    const large = new Uint8Array(3_000_000).map((_, index) => index % 251);
    await sandbox.machine.addFiles(web.spec.id, [
      [`${pages}/hello.txt`, { mode: 0o644, content: encode('hello from a file\n') }],
      [`${pages}/large`, { mode: 0o644, content: large }],
    ]);
    const hello = await get('/hello.txt');
    expect(/Content-Type: text\/plain/i.test(hello) && hello.endsWith('hello from a file\n'), hello);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', large));
    const expected = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    expectEqual((await inClient('wget -q -O - http://web/large | sha256sum')).split(' ')[0], expected, 'The large file');

    const preview = connectPreview();
    try {
      await sandbox.machine.servePreview(preview.channel, { port: PORT, home: 'http://cauldron.localhost:2739' });
      const before = await ask(preview, '/hello.txt?from=preview');
      expectEqual([before.status, before.text, before.headers.get('X-Changed')], [200, 'hello from a file\n', null], 'The preview');
      expectEqual((await ask(preview, '/nothing')).status, 404, 'The preview of a missing page');

      // It goes on while it reads its new settings. Until then, the old processes answer.
      expectEqual(await (await web.exec(['sh', '-c', change])).result(), { code: 0, stdout: '', stderr: '' }, 'The change');
      await server.handle.signal(reload);
      await until(async () => {
        const { status, headers } = await ask(preview, '/hello.txt');
        expectEqual(status, 200, 'The status during the change');
        return headers.get('X-Changed') === 'yes' || (await sleep(50));
      }, 'The new settings do not count', 30);
    } finally {
      preview.close();
    }

    await server.handle.signal(stop);
    const { code, stdout } = await server.result();
    expectEqual(code, 0, 'The exit code of the server');
    expect(/"GET \/hello\.txt HTTP\/1\.1" 200 18/.test(stdout), `The request of the other container is not in the log:\n${stdout}`);
    expect(/"GET \/hello\.txt\?from=preview HTTP\/1\.1" 200/.test(stdout), `The request of the preview is not in the log:\n${stdout}`);
    expect(/"GET \/nothing HTTP\/1\.1" 404/.test(stdout), `The missing page is not in the log:\n${stdout}`);
    await shell.handle.endInput();
    await shell.result();
    return `the first page after ${(first / 1000).toFixed(1)} s`;
  },
});

export const webServers: Record<string, Case> = {
  'nginx serves files to other containers and to a preview': serves({
    image: 'nginx',
    pages: '/usr/share/nginx/html',
    change: 'echo "add_header X-Changed yes;" >/etc/nginx/conf.d/changed.conf',
    reload: SIGHUP,
    stop: SIGQUIT,
  }),
  'Apache serves files to other containers and to a preview': serves({
    image: 'httpd',
    pages: '/usr/local/apache2/htdocs',
    change: 'echo "Header set X-Changed yes" >>/usr/local/apache2/conf/httpd.conf',
    reload: SIGUSR1,
    stop: SIGWINCH,
  }),
};
