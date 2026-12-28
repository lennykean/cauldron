# The context is the folder above, because all packages share one package-lock.json.
FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
COPY api/package.json api/
COPY web/package.json web/
RUN npm ci --workspace api --omit=dev

# Node runs the TypeScript files as they are, so there is nothing to build.
COPY api api
WORKDIR /app/api
USER node
EXPOSE 3000
CMD ["node", "src/server.ts"]
