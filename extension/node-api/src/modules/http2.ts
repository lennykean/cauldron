// `http2`. Nothing here uses it.

import { systemError } from '../host.ts';

export const connect = (): never => {
  throw systemError('ENOSYS', 'connect');
};
export const constants = {};
export default { connect, constants };
