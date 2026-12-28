import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { previewFile } from '../preview/files.ts';

const from = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** Shared memory only works on a page with these headers. server/ sends the same ones. */
const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

/** Answers for the names of previews, such as http://8080.cauldron.localhost:5173. The workbench does the rest. */
const previews: Plugin = {
  name: 'previews',
  configureServer({ middlewares }) {
    middlewares.use(({ headers, url = '/' }, response, next) => {
      const [, home] = /^\d+\.((?:[\w-]+\.)*localhost(?::\d+)?)$/.exec(headers.host ?? '') ?? [];
      if (!home) return next();
      const { status, headers: more, body } = previewFile({
        pathname: new URL(url, 'http://preview').pathname,
        headers,
        home: `http://${home}`,
      });
      response.writeHead(status, more).end(body);
    });
  },
};

export default defineConfig({
  // The page can live in any folder of a server.
  base: './',
  plugins: [react(), previews],
  resolve: {
    alias: {
      '@cauldron/api-client': from('../extension/api-client/src/index.ts'),
      '@cauldron/shared': from('../extension/shared/src/index.ts'),
    },
  },
  worker: { format: 'es' },
  build: { target: 'chrome137', assetsInlineLimit: 0, chunkSizeWarningLimit: 1500 },
  server: { headers, fs: { allow: [from('..')] } },
  preview: { headers },
});
