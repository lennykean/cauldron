// js-debug copies everything out of `vscode` by its names, so it needs the object itself and not a module with it.

module.exports = require('./vscode.ts').facade;
