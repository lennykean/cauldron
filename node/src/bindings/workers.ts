// `internalBinding('worker')`: threads, each in another worker of the browser. node_worker.cc.

import { description, environment } from '../environment.ts';
import { HandleWrap } from '../handle.ts';
import { parse } from '../options.ts';
import { callBack } from '../requests.ts';
import { call } from '../door.ts';
import { SYS } from '../system.ts';
import { canStartThreads, openOffice, ownStart, startThread, stopThread } from '../threads.ts';
import { variablePairs } from '../variables.ts';
import { makeRemotePort, shareChannels } from './messages.ts';
import { currentFolder } from './process.ts';

const LIMITS = 4;
const exitName = 'onexit';

/** Options that belong to the whole process. */
const forProcess = new Set(['--title', '--expose-gc', '--stack-trace-limit', '--max-old-space-size', '--max-semi-space-size']);

class Worker extends HandleWrap {
  declare messagePort: HandleWrap;
  declare invalidExecArgv?: string[];
  declare invalidNodeOptions?: string[];
  threadId: number;
  threadName: string;
  readonly #address: number;
  readonly #limits: Float64Array;
  readonly #start: () => void;
  #isRunning = false;

  constructor(
    _url: string | null, env: Record<string, string> | null | undefined, execArgv: string[] | undefined, limits: Float64Array | undefined,
    _tracksFiles: boolean, isInternal: boolean, name: string,
  ) {
    super('WORKER');
    const values = structuredOptions();
    let own = [...environment.execArgv];
    if (Array.isArray(execArgv)) {
      own = execArgv.map(String);
      try {
        const refused = own.filter((text) => forProcess.has(text.split('=', 1)[0]!));
        const { rest } = parse(['node', ...own], values);
        refused.push(...rest.slice(1));
        if (refused.length) this.invalidExecArgv = refused;
      } catch (problem) {
        this.invalidExecArgv = [String(problem)];
      }
    }
    this.#limits = new Float64Array(LIMITS);
    if (limits) this.#limits.set(limits.subarray(0, LIMITS));
    this.threadName = name;
    this.threadId = -1;
    this.#address = 0;
    this.#start = () => {};
    if (this.invalidExecArgv) return;
    shareChannels();
    const office = openOffice();
    const { thread, id } = office.addThread();
    const [ours, theirs] = office.addChannel(0, thread);
    this.threadId = id;
    this.#address = thread;
    this.messagePort = makeRemotePort(ours);
    office.move(ours, office.thread);
    const start = {
      memory: office.memory, thread, id, name, port: theirs, options: values, execArgv: own, isInternal, limits: this.#limits,
      env: env ? Object.entries(env).map(([key, value]) => `${key}=${value}`) : variablePairs(),
      pid: ownStart()?.pid ?? call(SYS.getpid),
      folder: currentFolder(),
      nodeSocket: environment.nodeSocket,
    };
    this.#start = () => startThread(start, (status, problem) => this.#end(status, problem));
  }

  startThread(): void {
    this.#isRunning = true;
    this.setActive(true);
    if (canStartThreads()) return this.#start();
    this.#end(1, 'Nothing can start a thread here');
  }

  stopThread(): void {
    if (this.#isRunning) stopThread(this.#address);
  }

  #end(status: number, problem?: string): void {
    if (!this.#isRunning) return;
    this.#isRunning = false;
    this.setActive(false);
    callBack(this as any, exitName, status, problem === undefined ? null : 'ERR_WORKER_INIT_FAILED', problem ?? null);
  }

  getResourceLimits(): Float64Array {
    return this.#limits;
  }

  /** The browser does not tell what another thread does. */
  loopStartTime(): number {
    return -1;
  }

  loopIdleTime(): number {
    return 0;
  }
}

const structuredOptions = (): Record<string, unknown> => JSON.parse(JSON.stringify(environment.options));

export function makeWorker(): object {
  const own = ownStart();
  return {
    ...description.bindings.worker,
    isMainThread: !own,
    isInternalThread: own?.isInternal ?? false,
    ownsProcessState: !own,
    resourceLimits: own?.limits ?? new Float64Array(LIMITS),
    threadId: own?.id ?? 0,
    threadName: own?.name ?? '',
    getEnvMessagePort: () => own && makeRemotePort(own.port),
    Worker,
  };
}
