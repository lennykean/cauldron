# Static site

HTML, CSS and TypeScript, without a framework. [Vite](https://vite.dev) serves them while you work, and builds the files for the server.

| File | What is in it |
|---|---|
| `index.html` | The page. A second one is another HTML file, and [a line in `vite.config.ts`](https://vite.dev/guide/build#multi-page-app) |
| `src/styles.css` | How it looks. The colors are at the top |
| `src/main.ts` | What runs in the browser |
| `public` | Files that go to the server as they are |

## Work on it

Open the folder in its dev container. Vite starts on port `5173` and updates the page as you save.

In a browser workspace, select the site's link under **Ports** in **Containers** to open Preview. If the site is forwarded to port `5173` on your computer, open <http://localhost:5173>.

| Command | What it does |
|---|---|
| `npm run dev` | Serves the site. The dev container has done that already |
| `npm run build` | Writes everything that a server needs to `dist` |
| `npm run check` | Checks the types |

## Run it as in production

```sh
docker compose up --build
```

nginx serves the built site. Open the published port `8080` in Preview. With local Docker, open <http://localhost:8080>.
