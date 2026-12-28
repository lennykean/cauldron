// `https`. Programs in the container that a tool of the editor talks with do not use it, and other addresses are for
// `fetch`.

import { Agent as HttpAgent, ClientRequest, readRequest } from './http.ts';
import { systemError } from '../host.ts';

export class Agent extends HttpAgent {
  override defaultPort = 443;
  override protocol = 'https:';
}
export const globalAgent = new Agent();

const refuse = (): never => {
  throw systemError('ENOSYS', 'connect');
};

export function request(...args: unknown[]): ClientRequest {
  const { options, listener } = readRequest(args);
  return new ClientRequest({ ...options, createConnection: options.createConnection ?? refuse }, 443, listener);
}

export function get(...args: unknown[]): ClientRequest {
  const sent = request(...args);
  sent.end();
  return sent;
}

export default { Agent, globalAgent, request, get };
