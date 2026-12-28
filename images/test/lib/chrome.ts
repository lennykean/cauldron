/** Starts a Chrome of its own, without a window. It does not touch the user's. */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { chromePath } from "../../../tools/chrome.ts";
import { root } from "./images.ts";

export interface ChromeOptions {
  /** The folder of its profile. Without one, it gets an empty one that is deleted at the end. */
  profile?: string;
  flags?: string[];
}

export class Chrome {
  readonly #process: ChildProcess;
  readonly #profile: string;
  readonly #isTemporary: boolean;
  readonly #waiting = new Map<number, PromiseWithResolvers<any>>();
  #next = 1;
  /** The page that was opened last. */
  #session: string | undefined;

  static async start({ profile, flags = [] }: ChromeOptions = {}): Promise<Chrome> {
    mkdirSync(`${root}/cache`, { recursive: true });
    const folder = profile ?? mkdtempSync(`${root}/cache/chrome-`);
    const args = [
      "--headless",
      `--user-data-dir=${folder}`,
      "--remote-debugging-pipe",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--use-mock-keychain",
      // Allows `loadExtension`. Only this Chrome, through its private pipe.
      "--enable-unsafe-extension-debugging",
      ...flags,
      "about:blank",
    ];
    // Chrome reads commands from the fourth pipe, and answers on the fifth.
    const process = spawn(await chromePath(), args, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    return new Chrome(process, folder, !profile);
  }

  private constructor(process: ChildProcess, profile: string, isTemporary: boolean) {
    this.#process = process;
    this.#profile = profile;
    this.#isTemporary = isTemporary;
    let text = "";
    (process.stdio[4] as Readable).setEncoding("utf8").on("data", (data: string) => {
      const messages = (text + data).split("\0");
      text = messages.pop()!;
      for (const message of messages) this.#receive(JSON.parse(message));
    });
    process.on("exit", () => {
      for (const { reject } of this.#waiting.values()) reject(new Error("Chrome has stopped"));
      this.#waiting.clear();
    });
  }

  #receive({ id, result, error, method, params }: any): void {
    if (method === "Runtime.exceptionThrown") {
      const { text, exception } = params.exceptionDetails;
      console.error(`In Chrome: ${exception?.description ?? text}`);
    }
    if (method === "Runtime.consoleAPICalled" && params.type !== "debug") {
      console.error(`In Chrome: ${params.args.map((arg: any) => arg.value ?? arg.description).join(" ")}`);
    }
    const waiting = this.#waiting.get(id);
    this.#waiting.delete(id);
    if (error) waiting?.reject(new Error(error.message));
    else waiting?.resolve(result);
  }

  /** Sends a command of the Chrome DevTools Protocol. */
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.#next++;
    const answer = Promise.withResolvers<any>();
    this.#waiting.set(id, answer);
    (this.#process.stdio[3] as Writable).write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    return answer.promise;
  }

  /** Loads an extension from a folder and returns its address. */
  async loadExtension(folder: string): Promise<string> {
    const { id } = await this.send("Extensions.loadUnpacked", { path: resolve(folder) });
    return `chrome-extension://${id}`;
  }

  /** Lets a site store only so many bytes. */
  async limitStorage(origin: string, quotaSize: number): Promise<void> {
    await this.send("Storage.overrideQuotaForOrigin", { origin, quotaSize }, this.#session);
  }

  /** Opens a page, and waits until it has a function `run`. Returns that function. */
  async open(url: string): Promise<(...input: unknown[]) => Promise<any>> {
    const { targetId } = await this.send("Target.createTarget", { url });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    this.#session = sessionId;
    await this.send("Runtime.enable", {}, sessionId);
    const evaluate = async (expression: string) => {
      const options = { expression, awaitPromise: true, returnByValue: true };
      const { result, exceptionDetails } = await this.send("Runtime.evaluate", options, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? "failed");
      return result.value;
    };
    for (let tries = 0; ; tries++) {
      if (await evaluate("typeof run === 'function'").catch(() => false)) break;
      if (tries > 200) throw new Error(`${url} did not load`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return (...input) => evaluate(`run(...${JSON.stringify(input)})`);
  }

  /** Ends Chrome without giving it a chance to finish anything, as if the PC had stopped. */
  async kill(): Promise<void> {
    if (this.#process.exitCode === null) {
      const stopped = new Promise((resolve) => this.#process.once("exit", resolve));
      this.#process.kill("SIGKILL");
      await stopped;
    }
    await this.#deleteProfile();
  }

  async close(): Promise<void> {
    const stopped = new Promise((resolve) => this.#process.once("exit", resolve));
    this.send("Browser.close").catch(() => {});
    const timer = setTimeout(() => this.#process.kill(), 5000);
    await stopped;
    clearTimeout(timer);
    await this.#deleteProfile();
  }

  async #deleteProfile(): Promise<void> {
    if (!this.#isTemporary) return;
    // Some of its processes need a moment longer.
    await rm(this.#profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}
