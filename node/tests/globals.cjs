// What a loop over the global object finds. Node's own tests end with this check, and in a browser there is more.
const names = [];
for (const name in globalThis) names.push(name);
console.log(names.sort().join(' '));
console.log(['window', 'self', 'document', 'postMessage', 'importScripts', 'TEMPORARY', 'PERSISTENT', 'indexedDB', 'caches'].filter((name) => globalThis[name] !== undefined));
