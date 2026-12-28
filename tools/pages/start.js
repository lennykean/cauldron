// Inlined as the only module entry. No application code runs on the first, unisolated visit.
const scope = new URL('./', location.href);
const script = new URL('./cauldron-isolate.js?v=VERSION', scope);
const retry = 'cauldronIsolationReload';

function clearRetry() {
  if (!history.state?.[retry]) return;
  const { [retry]: marker, ...state } = history.state;
  history.replaceState(state, '');
}

function failed(message, error) {
  console.error(message, error);
  const warning = document.createElement('p');
  warning.setAttribute('role', 'alert');
  warning.textContent = message;
  const reload = document.createElement('button');
  reload.textContent = 'Reload';
  reload.onclick = () => {
    clearRetry();
    location.reload();
  };
  document.body.replaceChildren(warning, reload);
}

const matches = worker => worker?.scriptURL === script.href;

async function activate(workers, signal) {
  if (matches(workers.controller)) return;
  const registration = await workers.register(script, { scope: scope.href, updateViaCache: 'none' });
  if (registration.scope !== scope.href) throw new Error('Unexpected service worker scope');
  // A forced refresh can bypass an already active worker. Registering it
  // again does not repeat clients.claim(), so a normal reload is needed.
  const worker = [registration.installing, registration.waiting, registration.active].find(matches);
  await new Promise(resolve => {
    function check() {
      if (matches(workers.controller) || worker?.state === 'activated') resolve();
    }
    workers.addEventListener('controllerchange', check, { signal });
    worker?.addEventListener('statechange', check, { signal });
    check();
  });
}

async function start() {
  if (!isSecureContext || !navigator.serviceWorker) return failed('Cauldron requires HTTPS and service workers.');
  const listeners = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Service worker timeout')), 15000);
  });
  try {
    await Promise.race([activate(navigator.serviceWorker, listeners.signal), timeout]);
  } finally {
    listeners.abort();
    clearTimeout(timer);
  }

  // Keep the full URL, including the project and fragment. Bound reloads per history entry.
  if (!matches(navigator.serviceWorker.controller) || !crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    if (history.state?.[retry]) return failed('Shared memory is unavailable.');
    history.replaceState({ ...history.state, [retry]: true }, '');
    // Chrome can restore this same unisolated document on every refresh.
    // Startup has already ended here. Navigate once per cache restore and
    // keep the history guard if the new document still lacks isolation.
    window.addEventListener('pageshow', event => {
      if (event.persisted) location.reload();
    });
    location.reload();
    return;
  }
  clearRetry();
  await import('ENTRY');
}

start().catch(error => failed('Cauldron could not start.', error));
