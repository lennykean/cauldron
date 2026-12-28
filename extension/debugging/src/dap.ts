// The parts of the Debug Adapter Protocol that matter here.
// https://microsoft.github.io/debug-adapter-protocol/specification

import type * as vscode from 'vscode';

export interface Message extends vscode.DebugProtocolMessage {
  seq: number;
  type: 'request' | 'response' | 'event';
  /** Of requests and responses. */
  command?: string;
  arguments?: any;
  event?: string;
  body?: any;
  request_seq?: number;
  success?: boolean;
  message?: string;
}

/** VS Code never looks at the number of what it gets, except for requests. */
export const event = (event: string, body?: object): Message => ({ type: 'event', seq: 0, event, body });

export const response = ({ seq, command }: Message, body: object = {}): Message => ({ type: 'response', seq: 0, request_seq: seq, command, success: true, body });

/** VS Code shows the text to the user. */
export const refusal = ({ seq, command }: Message, format: string): Message => ({ type: 'response', seq: 0, request_seq: seq, command, success: false, message: format, body: { error: { id: 1, format, showUser: true } } });
