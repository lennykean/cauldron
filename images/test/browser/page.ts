/** The page of the tests in a browser. The program that controls the browser calls `run`. */

import { actions } from "./actions.ts";

let worker: Worker | undefined;
const waiting = new Map<number, PromiseWithResolvers<unknown>>();
let next = 1;

function inWorker(action: string, input: unknown[]): Promise<unknown> {
  if (!worker) {
    worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    worker.onmessage = ({ data: { id, value, error } }) => {
      if (error) waiting.get(id)!.reject(new Error(error));
      else waiting.get(id)!.resolve(value);
      waiting.delete(id);
    };
  }
  const id = next++;
  const answer = Promise.withResolvers<unknown>();
  waiting.set(id, answer);
  worker.postMessage({ id, action, input });
  return answer.promise;
}

export type Place = "page" | "worker";

const run = (place: Place, action: string, ...input: unknown[]) =>
  place === "worker" ? inWorker(action, input) : (actions as Record<string, (...input: unknown[]) => unknown>)[action](...input);

Object.assign(globalThis, { run });
