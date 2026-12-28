/// <reference lib="webworker" />
import { passDownloads } from './everything-stream.ts';

declare const self: ServiceWorkerGlobalScope;

self.addEventListener('install', () => void self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
passDownloads(self);
