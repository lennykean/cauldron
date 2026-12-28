// A debug session for Python. pydevd, the part of debugpy that runs in the program, speaks the Debug Adapter Protocol
// itself. So there is no adapter in the container, and little to do here: start the program, connect with it, and say
// what it cannot say, such as how it has ended.

import * as vscode from 'vscode';
import { decodeDap, encodeDap } from '../dap-stream.ts';
import { event, refusal, response, type Message } from '../dap.ts';
import { capabilities } from './capabilities.ts';
import { commandLine, type PythonConfig } from './command-line.ts';
import type { PythonPrograms, Run } from './programs.ts';

/** What launch.json can say, after ./configuration.ts has filled in the rest. */
interface Config extends PythonConfig {
  cwd?: string;
  env?: Record<string, string>;
  console?: 'internalConsole' | 'integratedTerminal' | 'externalTerminal';
  subProcess?: boolean;
  /** For "Run Without Debugging". */
  noDebug?: boolean;
  connect?: { port: number };
}

/** Our own request to the program. VS Code counts from 1. */
const OWN = 0;

export class PythonAdapter implements vscode.DebugAdapter {
  readonly #messages = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.#messages.event;
  /** Those of the container where the program runs. */
  readonly #programs: PythonPrograms;
  readonly #session: vscode.DebugSession;
  /** What VS Code says about itself. */
  #client: object = {};
  /** What it has asked before there was a program that could answer. */
  #waiting: Message[] | undefined = [];
  #connection: WritableStreamDefaultWriter<Uint8Array> | undefined;
  #run: Run | undefined;
  #port: number | undefined;
  #hasEnded = false;

  constructor(programs: PythonPrograms, session: vscode.DebugSession) {
    this.#programs = programs;
    this.#session = session;
  }

  handleMessage(message: vscode.DebugProtocolMessage): void {
    const request = message as Message;
    switch (request.command) {
      case 'initialize':
        this.#client = request.arguments;
        this.#say(response(request, capabilities));
        break;
      case 'launch':
      case 'attach':
        this.#start(request).catch((error: Error) => {
          this.#say(refusal(request, error.message));
          this.#end();
        });
        break;
      case 'terminate':
      case 'disconnect':
        this.#stop(request);
        break;
      default:
        if (this.#waiting) this.#waiting.push(request);
        else this.#ask(request);
    }
  }

  async #start(request: Message): Promise<void> {
    const config = request.arguments as Config;
    let port = config.connect?.port;
    if (request.command === 'launch') {
      this.#run = await this.#launch(config);
      if (config.noDebug) return this.#pretend(request);
      port = await this.#run.port;
    }
    if (!port) throw new Error('This configuration does not say where the program is. "connect" needs a "port".');
    this.#port = port;
    await this.#connect(port);
    this.#ask({ type: 'request', seq: OWN, command: 'initialize', arguments: this.#client });
    this.#ask(request);
    this.#flush();
  }

  async #launch(config: Config): Promise<Run> {
    const { cwd = this.#programs.environment.folder, env = {}, console, noDebug, subProcess } = config;
    const terminal = console === 'internalConsole' ? undefined : this.#session.name;
    const launch = { command: commandLine(config), python: [config.python ?? 'python3'].flat()[0]!, cwd, env, terminal, isDebugged: !noDebug, withChildren: subProcess !== false };
    const run = await this.#programs.run(launch, this.#session, (category, output) => this.#say(event('output', { category, output })));
    run.ended.then(
      (exitCode) => {
        if (exitCode !== undefined) this.#say(event('exited', { exitCode }));
        this.#end();
      },
      // It could not start. Then there is no port either, and #start says why.
      () => {},
    );
    return run;
  }

  async #connect(port: number): Promise<void> {
    const { readable, writable } = await this.#programs.connect(port);
    this.#connection = writable.getWriter();
    void this.#read(readable);
  }

  async #read(readable: ReadableStream<Uint8Array>): Promise<void> {
    const decode = decodeDap<Message>((message) => {
      if (message.type === 'response' && message.command === 'configurationDone' && this.#port) this.#programs.sayReady(this.#port);
      const isOwn = message.type === 'response' && message.request_seq === OWN;
      // A program says goodbye before it has ended, and VS Code would stop it then.
      const isGoodbye = this.#run && (message.event === 'terminated' || message.event === 'exited');
      if (!isOwn && !isGoodbye) this.#say(message);
    });
    try {
      for await (const data of readable) decode(data);
    } catch {
      // The program is gone.
    }
    this.#connection = undefined;
    // For a program that was started here, there is more to say: how it has ended.
    if (!this.#run) this.#end();
  }

  /** Without a debugger, somebody still has to answer. */
  #pretend(request: Message): void {
    this.#say(event('initialized'));
    this.#say(response(request));
    this.#flush();
  }

  #flush(): void {
    const waiting = this.#waiting ?? [];
    this.#waiting = undefined;
    for (const request of waiting) this.#ask(request);
  }

  #ask(request: Message): void {
    if (this.#connection) this.#connection.write(encodeDap(request)).catch(() => {});
    else this.#say(response(request, { breakpoints: [], threads: [] }));
  }

  /** The program goes with everything that it has started. One that was there before goes on. */
  #stop(request: Message): void {
    if (this.#run) {
      this.#run.kill();
      this.#say(response(request));
    } else if (this.#connection) {
      this.#ask({ ...request, command: 'disconnect', arguments: { terminateDebuggee: false } });
    } else {
      this.#say(response(request));
      this.#end();
    }
  }

  #end(): void {
    if (this.#hasEnded) return;
    this.#hasEnded = true;
    if (this.#port) this.#programs.forget(this.#port);
    this.#say(event('terminated'));
  }

  #say(message: Message): void {
    this.#messages.fire(message);
  }

  dispose(): void {
    this.#run?.kill();
    this.#connection?.close().catch(() => {});
    this.#messages.dispose();
  }
}
