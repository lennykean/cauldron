// What the projects of the workbench may use. The real answers are in core/crates/wci-core/src/access.rs.

import { jsonResponse, type AccessLine, type AccessState, type ApiRequest, type ApiResponse, type ProjectAccess } from '@cauldron/api-client';

const ALL: AccessState[] = ['never', 'asks', 'always'];
const NEW: AccessLine[] = [
  { id: 'agents/see', section: 'agents', what: 'See and point', covers: 'Open files, selection and problems in the editor, mark lines there', state: 'always', states: ['never', 'always'], used: null },
  { id: 'agents/change', section: 'agents', what: 'Change containers', covers: "Start, stop, create and remove containers, run commands in them", state: 'asks', states: ALL, used: null },
  { id: 'containers/docker', section: 'programs', what: 'Use Docker', covers: "docker, Compose and all other programs with Docker's socket", state: 'always', states: ALL, used: null },
  { id: 'projects/blog', section: 'projects', what: 'blog', covers: 'Files, secrets, logins, containers and ports', state: 'never', states: ['never', 'always'], used: null },
  { id: 'projects/everything', section: 'projects', what: 'Everything in Cauldron', covers: 'All containers, volumes and files', state: 'never', states: ['never', 'always'], used: null },
];

export class AccessStandIn {
  readonly #lines = new Map<string, AccessLine[]>();

  answer({ method, body }: ApiRequest, name: string, running: string[]): ApiResponse {
    const lines = this.#lines.get(name) ?? NEW;
    const change: { id: string; state: AccessState } | undefined = method === 'POST' ? JSON.parse(body ?? '{}') : undefined;
    const next = lines.map((line) => (line.id === change?.id ? { ...line, state: change.state } : line));
    this.#lines.set(name, next);
    const by = { project: { id: name, name }, container: `${name}-dev`, command: 'docker', startedBy: null, agent: null };
    const refused = [{ request: 'docker inspect blog-db', reason: `there is a container blog-db, but it does not belong to ${name}`, by, time: Date.now() - 200_000, count: 2 }];
    return jsonResponse(200, { project: by.project, lines: next, running, leftovers: [], refused } satisfies ProjectAccess);
  }
}
