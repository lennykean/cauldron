postMessage('ready');
onmessage = ({ data: descriptor }) => {
  globalThis.kept = [];
  try {
    while (kept.length < 5000) kept.push(new WebAssembly.Memory(descriptor));
  } catch { /* the limit */ }
  postMessage(kept.length);
};
