// Node's own modules, for scripts that are loaded at run time. bundle.ts of node-api says what these names lead to.

import assert from 'assert';
import buffer from 'buffer';
import child_process from 'child_process';
import crypto from 'crypto';
import diagnostics_channel from 'diagnostics_channel';
import dns from 'dns';
import events from 'events';
import fs from 'fs';
import http from 'http';
import https from 'https';
import inspector from 'inspector';
import net from 'net';
import os from 'os';
import path from 'path';
import perf_hooks from 'perf_hooks';
import process from 'process';
import querystring from 'querystring';
import readline from 'readline';
import stream from 'stream';
import streamPromises from 'stream/promises';
import string_decoder from 'string_decoder';
import timers from 'timers';
import timersPromises from 'timers/promises';
import tls from 'tls';
import url from 'url';
import util from 'util';
import zlib from 'zlib';

export const builtins: Record<string, unknown> = {
  assert, 'assert/strict': assert, buffer, child_process, constants: { ...os.constants.signals, ...fs.constants }, crypto, diagnostics_channel, dns, 'dns/promises': dns.promises, events, fs, 'fs/promises': fs.promises, http, https, inspector, net, os, path, 'path/posix': path.posix, 'path/win32': path.win32, perf_hooks, process, querystring, readline, stream, 'stream/promises': streamPromises, string_decoder, timers, 'timers/promises': timersPromises, tls, url, util, 'util/types': util.types, zlib,
};
