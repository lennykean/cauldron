/** What the tests of the entry point share. */

import { CauldronClient, MessageConnection, messagePortChannel } from '../../../extension/api-client/src/index.ts';
import type { Cauldron, ConnectOptions } from '../../web/cauldron.ts';
import { createStandIns } from '../../web/stand-ins.ts';

export async function additionsOf(cauldron: Cauldron, options?: ConnectOptions): Promise<CauldronClient> {
  const { port } = await cauldron.connect(options);
  return new CauldronClient(new MessageConnection(messagePortChannel(port)));
}

export const networkOf = async (cauldron: Cauldron) => (await additionsOf(cauldron)).network;
export const loginsOf = async (cauldron: Cauldron, options?: ConnectOptions) => (await additionsOf(cauldron, options)).logins;

/** A machine that only says what it is asked, because the stand-ins have no way out. */
export async function watchedParts(calls: string[]) {
  const { runtime, images } = await createStandIns();
  const note = (name: string, ...values: unknown[]) => void calls.push([name, ...values.map((value) => JSON.stringify(value))].join(' '));
  const network = {
    useBridge: async (address: unknown) => note('useBridge', address),
    openPort: async (container: string, port: number) => {
      note('openPort', container, port);
      if (container === 'nobody') throw Object.assign(new Error('No such container: nobody'), { kind: 'notFound' });
      return port + 1;
    },
    openPortsAgain: async (ports: unknown) => note('openPortsAgain', ports),
    closePort: async (container: string, port: number) => note('closePort', container, port),
  };
  const watched = new Proxy(Object.assign(runtime, network), {
    get(target, name) {
      if (name === 'start') calls.push(name);
      const value = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { runtime: watched, images };
}
