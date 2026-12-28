// Comes first in each Node.js program that somebody debugs: NODE_OPTIONS has `--require` with this file. It opens the
// inspector, tells the debugger where it is, and waits until the debugger lets the program go on.
//
// It takes the place of the file with this name in js-debug, and reads the same options. It has to be small, because
// everything that `npm run` starts loads it, and it has to run in old versions of Node.js.
//
// The debugger can also run it in a program that is there already, with the option `isRunning`.
'use strict';

(function () {
  var mark = '$jsDebugIsRegistered';
  if (mark in global) return;
  // Not enumerable, because some test runners look for new globals.
  Object.defineProperty(global, mark, { value: true, enumerable: false, configurable: true });
  try {
    start();
  } catch (error) {
    console.error('The debugger could not start: ' + ((error && error.stack) || error));
  }
})();

function start() {
  var fs = require('fs');
  var inspector = require('inspector');
  var env = process.env;
  var options = readOptions(env.VSCODE_INSPECTOR_OPTIONS);
  if (!options || !options.inspectorIpc) return;
  var isWorker = !require('worker_threads').isMainThread;
  if (isWorker) return;

  var argv = process.argv;
  var script = argv[1] || '';
  try {
    script = require.resolve(script);
  } catch (error) {
    // Not a file.
  }
  // npm runs these before the program that somebody wants.
  var isPrefixOfNpm = /[\\/]npm-prefix\.js$/.test(script) || (/[\\/]npm-cli\.js$/.test(script) && argv[2] === 'prefix' && argv[3] === '-g');
  if (isPrefixOfNpm || !new RegExp(options.waitForDebugger || '').test(script)) {
    delete env.VSCODE_INSPECTOR_OPTIONS;
    return;
  }

  // Without a reader, this fails at once. Then the debugger is gone, and so it goes for everything below this program.
  var pipe;
  try {
    pipe = fs.openSync(options.inspectorIpc, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
  } catch (error) {
    delete env.VSCODE_INSPECTOR_OPTIONS;
    return;
  }
  if (inspector.url() === undefined) {
    var wants = options.autoAttachMode === 'always' || (options.autoAttachMode === 'smart' && (!argv[1] || matches(script, options.aaPatterns || [])));
    if (!wants) return fs.closeSync(pipe);
    // Port 0 is any free port.
    inspector.open(0, '127.0.0.1', false);
  }
  var id = process.pid + '-' + Date.now().toString(16) + Math.floor(Math.random() * 65536).toString(16);
  var about = { cwd: process.cwd(), processId: process.pid, nodeVersion: process.version, architecture: process.arch };
  var isRunning = options.isRunning;
  delete options.isRunning;
  var hello = { pipe: options.inspectorIpc, id: id, opener: options.openerId, pid: process.pid, isRunning: isRunning, script: script, inspector: inspector.url(), aboutFile: options.fileCallback, about: about };
  fs.writeSync(pipe, JSON.stringify(hello) + '\n');
  fs.closeSync(pipe);

  if (options.onlyEntrypoint) delete env.VSCODE_INSPECTOR_OPTIONS;
  else {
    options.openerId = id;
    delete options.fileCallback;
    env.VSCODE_INSPECTOR_OPTIONS = JSON.stringify(options);
  }
  if (isRunning) return;
  if (inspector.waitForDebugger) inspector.waitForDebugger();
  else inspector.open(undefined, undefined, true);
}

/** A terminal that was opened while another one was debugged has the options of both. */
function readOptions(text) {
  var all = (text || '').split(':::').filter(Boolean);
  try {
    return JSON.parse(all[all.length - 1]);
  } catch (error) {
    return undefined;
  }
}

/** For the setting `debug.javascript.autoAttachSmartPattern`. The last pattern that fits decides. */
function matches(script, patterns) {
  var fits = false;
  patterns.forEach(function (pattern) {
    var isNot = pattern[0] === '!';
    if (toRegExp(isNot ? pattern.slice(1) : pattern).test(script)) fits = !isNot;
  });
  return fits;
}

/** The same as in js-debug. */
var TOOLS = '{mocha,jest,jest-cli,ava,tape,tap,ts-node,babel-node}';

function toRegExp(glob) {
  var text = glob.replace('$KNOWN_TOOLS$', TOOLS);
  var isInGroup = false;
  var source = text.replace(/\*\*\/?|\*|\?|[{},]|[.+^$()|[\]\\]/g, function (part) {
    if (part === '**/') return '(?:.*/)?';
    if (part === '**') return '.*';
    if (part === '*') return '[^/]*';
    if (part === '?') return '[^/]';
    if (part === '{') return (isInGroup = true), '(?:';
    if (part === '}') return (isInGroup = false), ')';
    if (part === ',') return isInGroup ? '|' : ',';
    return '\\' + part;
  });
  return new RegExp('^' + source + '$', 'i');
}
