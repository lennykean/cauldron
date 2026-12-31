# Static site

This sample serves HTML, CSS and TypeScript with [Vite](https://vite.dev). You can watch the page update as you edit, then use the Compose build below to serve the compiled site with nginx.

| File | What is in it |
|---|---|
| `index.html` | The home page. To add a page, create another HTML file and register it in [Vite’s multi-page configuration](https://vite.dev/guide/build#multi-page-app) in `vite.config.ts`. |
| `src/styles.css` | How it looks. The colors are at the top |
| `src/main.ts` | What runs in the browser |
| `public` | Files that go to the server as they are |

## Work on it

To see Vite update the page as you edit, open this folder in its development container and wait for Vite to start on port `5173`.

If your editor offers Preview, select the site's port under **Containers** > **Ports**. If the site is forwarded to port `5173` on your computer, open <http://localhost:5173>.

Open `index.html` and find the `<h1>` that says `We design and build websites`. Change the heading and save. You should see the new text on the page without restarting Vite.

### Development commands

Run these commands in the development container's terminal as needed.

| Command | What it does |
|---|---|
| `npm run dev` | Serves the site. The dev container has done that already |
| `npm run build` | Writes everything that a server needs to `dist` |
| `npm run check` | Checks the types |

## Run it as in production

From the folder containing `compose.yaml`, build the site and start nginx.

```sh
docker compose up --build
```

nginx serves the built site. Open the published port `8080` in Preview. With local Docker, open <http://localhost:8080>.
