// Adapts VS Code's `context.messagePassingProtocol` to the `Channel` interface of `@cauldron/api-client`.

import type * as vscode from 'vscode';
import type { Channel, Message } from '@cauldron/api-client';

export function vscodeChannel(protocol: vscode.MessagePassingProtocol): Channel {
  const channel: Channel = {
    send(message: Message) {
      if (message.type === 'data') {
        // Send a standalone view so structured cloning does not copy an underlying larger buffer.
        protocol.postMessage({ ...message, data: new Uint8Array(message.data) });
      } else {
        protocol.postMessage(message);
      }
    },
    close() {
      subscription.dispose();
    },
    onMessage: () => {},
    onClose: () => {},
  };
  const subscription = protocol.onDidReceiveMessage((message: Message) => {
    channel.onMessage(message);
  });
  return channel;
}
