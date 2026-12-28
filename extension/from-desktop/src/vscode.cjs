// The extensions take everything out of `vscode` by its names, so they need the object itself and not a module with it.

module.exports = require('./vscode.ts').facade;
