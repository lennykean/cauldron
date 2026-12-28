// The script of every webview. VS Code provides `acquireVsCodeApi`.

import type { FromView, ToView } from './protocol.ts';
import { hostThrough } from './host/host.ts';
import { showView } from './views/view.tsx';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

// VS Code opens the address of every link that somebody clicks, also when the view has done something else instead.
// It listens at the window, so this comes first.
document.addEventListener('click', (event) => {
  if (event.defaultPrevented) event.stopPropagation();
});

const { postMessage } = acquireVsCodeApi();
const host = hostThrough(
  (message: FromView) => postMessage(message),
  (receive) => addEventListener('message', ({ data, source }: MessageEvent<ToView>) => {
    // An app in a preview can send messages to this window too, and must not pass for the engine. VS Code passes
    // its own on in this window (see editor/patches/05), and the page for development has the view in a frame.
    if (source === window || source === window.parent) receive(data);
  }),
);
showView(document.getElementById('root')!, host);
