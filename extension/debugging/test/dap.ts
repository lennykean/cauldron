// A small client for debug adapters: what VS Code does, without VS Code.

export interface DapMessage {
  seq: number;
  type: 'request' | 'response' | 'event';
  command?: string;
  event?: string;
  request_seq?: number;
  success?: boolean;
  message?: string;
  arguments?: any;
  body?: any;
}

export class DapSession {
  readonly #send: (message: DapMessage) => void;
  readonly #answers = new Map<number, { resolve(body: any): void; reject(error: Error): void }>();
  readonly #events: DapMessage[] = [];
  readonly #waiting: { name: string; fits(body: any): boolean; resolve(body: any): void }[] = [];
  #next = 1;
  /** For `startDebugging` and `runInTerminal`. What it returns is the answer. */
  onRequest: (command: string, args: any) => unknown = () => ({});
  output = '';

  constructor(send: (message: DapMessage) => void) {
    this.#send = send;
  }

  receive(message: DapMessage): void {
    if (message.type === 'response') {
      const { resolve, reject } = this.#answers.get(message.request_seq!)!;
      this.#answers.delete(message.request_seq!);
      if (message.success) resolve(message.body);
      else reject(new Error(message.body?.error?.format ?? message.message));
    } else if (message.type === 'request') {
      const body = this.onRequest(message.command!, message.arguments);
      this.#send({ seq: this.#next++, type: 'response', request_seq: message.seq, command: message.command, success: true, body: body ?? {} });
    } else {
      if (message.event === 'output' && message.body.category !== 'telemetry') this.output += message.body.output;
      const at = this.#waiting.findIndex(({ name, fits }) => name === message.event && fits(message.body));
      if (at < 0) this.#events.push(message);
      else this.#waiting.splice(at, 1)[0]!.resolve(message.body);
    }
  }

  request(command: string, args: object = {}): Promise<any> {
    const seq = this.#next++;
    return new Promise((resolve, reject) => {
      this.#answers.set(seq, { resolve, reject });
      this.#send({ seq, type: 'request', command, arguments: args });
    });
  }

  /** The next event with this name, also one that has come already. */
  event(name: string, fits: (body: any) => boolean = () => true): Promise<any> {
    const at = this.#events.findIndex(({ event, body }) => event === name && fits(body));
    if (at >= 0) return Promise.resolve(this.#events.splice(at, 1)[0]!.body);
    return new Promise((resolve) => this.#waiting.push({ name, fits, resolve }));
  }
}
