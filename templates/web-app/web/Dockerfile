# The context is the folder above, because all packages share one package-lock.json.
FROM node:26-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY api/package.json api/
COPY web/package.json web/
RUN npm ci --workspace web

COPY web web
RUN npm run build --workspace web

FROM nginx:1.30-alpine-slim
COPY web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/web/dist /usr/share/nginx/html
