// `tls`. Nothing here uses it: see https.ts.

import { systemError } from '../host.ts';
import { Socket } from './net.ts';

export class TLSSocket extends Socket {}
export const connect = (): never => {
  throw systemError('ENOSYS', 'connect');
};
export const checkServerIdentity = (): undefined => undefined;
export const createSecureContext = () => ({});
export const rootCertificates: string[] = [];
export default { TLSSocket, connect, checkServerIdentity, createSecureContext, rootCertificates };
