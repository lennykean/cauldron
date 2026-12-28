// The places where Node's own JavaScript is changed. Each one says why there is no other way. The build fails if a
// text does not occur exactly once, so a new version of Node cannot lose a change without anybody noticing.

export interface Patch {
  id: string;
  find: string;
  replace: string;
}

export const PATCHES: Patch[] = [
  {
    // Promises can only go on when nothing is on the stack, so a batch of immediates stops after each one, and the
    // function is called again. The next one to run is kept in a variable for the time in between, and that has to
    // outlive the function: `clearImmediate` in a promise can take it out of the list.
    id: 'internal/timers',
    find: `  function processImmediate() {
    const queue = outstandingQueue.head !== null ?
      outstandingQueue : immediateQueue;
    let immediate = queue.head;`,
    replace: `  let prevImmediate;
  function processImmediate() {
    const queue = outstandingQueue.head !== null ?
      outstandingQueue : immediateQueue;
    let immediate = queue.head;`,
  },
  {
    id: 'internal/timers',
    find: `    let prevImmediate;
    let ranAtLeastOneImmediate = false;`,
    replace: `    let ranAtLeastOneImmediate = false;`,
  },
  {
    // While cauldron-bridge is off, the browser makes the connection and checks the certificate, also its name. Nobody
    // else gets to see it, so there is nothing left to compare. A check that a program brings along is still asked.
    id: 'tls',
    find: `exports.checkServerIdentity = function checkServerIdentity(hostname, cert) {`,
    replace: `const { checkedByBrowser } = internalBinding('tls_wrap');
exports.checkServerIdentity = function checkServerIdentity(hostname, cert) {
  if (cert === checkedByBrowser) return undefined;`,
  },
];
