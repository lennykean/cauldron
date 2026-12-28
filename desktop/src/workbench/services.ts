// Compose fixtures for the development workbench. Each page starts with a fresh stand-in.
import { CauldronClient, DockerClient, type Connection } from '@cauldron/api-client';

// The two networks meet at the client. A single ping checks service discovery without keeping the map busy.
const stack = `services:
  web:
    image: nginx:alpine
    ports: ["8081:80"]
    networks: [front]
    depends_on: [client]
  client:
    image: alpine
    command: ["sh", "-c", "ping -c 1 db && exec sleep infinity"]
    init: true
    stop_grace_period: 1s
    networks: [front, back]
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:17-alpine
    environment:
      POSTGRES_PASSWORD: workbench
    volumes: ["data:/var/lib/postgresql/data"]
    networks: [back]
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "postgres"]
      interval: 10s
      start_period: 2m
      start_interval: 1s
networks:
  front: {}
  back: {}
volumes:
  data: {}
`;

// A second published port for switching previews and checking conflicts.
const http = `services:
  site:
    image: nginx:alpine
    ports: ["8080:80"]
    volumes: ["cache:/var/cache/nginx"]
volumes:
  cache: {}
`;

export async function startServices(connection: Connection, run: string): Promise<void> {
  const docker = new DockerClient(connection);
  const cauldron = new CauldronClient(connection);
  for (const volume of new Set(run.split(','))) {
    if (volume !== 'stack' && volume !== 'http') throw new Error(`Unknown workbench setup: ${volume}`);
    await docker.volumes.create({ Name: volume });
    await cauldron.files.write({ volume }, '/compose.yaml', new TextEncoder().encode(volume === 'stack' ? stack : http));
    const events = await cauldron.projects.up({ volume, folder: '/' }, { detach: true });
    let finished = false;
    for await (const event of events) {
      if (event.type !== 'end') continue;
      if (event.code !== 0) throw new Error(`${volume}: ${event.error ?? `code ${event.code}`}`);
      finished = true;
    }
    if (!finished) throw new Error(`No start result for ${volume}.`);
  }
}
