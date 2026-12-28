// Runs in the page of a test, see `exec` in harness.mjs. It asks the engine as another window would, without VS Code.

import { appear } from '../../core/web/presence.ts';
import { CauldronClient, DockerClient, inContainer, MessageConnection, type AskToAct, messagePortChannel } from '../../extension/api-client/src/index.ts';
import { startProgram } from '../../extension/container-tools/src/programs.ts';

type Bytes = ReadableStream<Uint8Array<ArrayBuffer>>;

/** `worker` is the address of web/windows.ts, and `folder` is where this page's engine stores everything. */
export function connect(worker: string, folder: string) {
  const windows = new SharedWorker(worker, { type: 'module', name: folder }).port;
  const open = (canAnswer: boolean): MessageConnection => {
    const name = `test-${crypto.randomUUID()}`;
    const { port1, port2 } = new MessageChannel();
    void appear(name, 'client').then(() => windows.postMessage({ type: 'connect', name, canAnswer }, [port1]));
    return new MessageConnection(messagePortChannel(port2));
  };
  const connection = open(false);
  /** As the page itself, which speaks for the person. */
  const person = new CauldronClient(open(true));
  const [docker, cauldron] = [new DockerClient(connection), new CauldronClient(connection)];

  /** Runs a script in a container, and returns what it prints. */
  async function exec(container: string, script: string): Promise<string> {
    const program = startProgram(docker, cauldron, { container, command: ['sh', '-c', script] });
    void program.stdin.close();
    const [output, problems, { code }] = await Promise.all([new Response(program.stdout as Bytes).text(), new Response(program.stderr as Bytes).text(), program.ended]);
    if (code !== 0) throw new Error(`"${script}" ended with ${code}: ${output}${problems}`);
    return output;
  }
  /** Asks as the tools of an agent do that works in this container. */
  const askToAct = (container: string, wish: AskToAct) => new CauldronClient(inContainer(connection, container)).access.ask(wish);
  const post = async (path: string) => (await connection.request({ method: 'POST', path: `/v1.45${path}` })).status;
  return { post, docker, cauldron, person, exec, askToAct };
}
