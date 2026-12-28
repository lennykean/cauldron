// The worker in Chrome for replay.mjs and programs.mjs. The message names a module, a function in it, and
// what the function gets.
onmessage = async ({ data: { module, name, input } }) => {
  try {
    postMessage(await (await import(module))[name](input));
  } catch (error) {
    postMessage({ error: error.stack });
  }
};
