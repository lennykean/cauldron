// Sends messages from the page to the script that started Chrome.
export const report = (message) =>
  fetch('/report', { method: 'POST', body: JSON.stringify(message) });

export function reportErrors() {
  const send = (error) => report({ error: String(error?.stack ?? error) });
  addEventListener('error', (event) => send(event.error ?? event.message));
  addEventListener('unhandledrejection', (event) => send(event.reason));
}
