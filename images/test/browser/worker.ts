/** Runs actions in a worker, where the machine will have the image store too. */

import { actions } from "./actions.ts";

self.onmessage = async ({ data: { id, action, input } }) => {
  try {
    const value = await (actions as Record<string, (...input: unknown[]) => unknown>)[action](...input);
    postMessage({ id, value });
  } catch (error) {
    postMessage({ id, error: String((error as Error).stack ?? error) });
  }
};
