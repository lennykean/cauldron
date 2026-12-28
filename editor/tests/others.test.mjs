// When our own language servers step back: see overlay/src/vs/code/browser/installedExtensions/languages.ts.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { forgetLanguages, hearsAbout, languagesOfInstalled, onLanguagesOfInstalled } from '../overlay/src/vs/code/browser/installedExtensions/languages.ts';

const told = [];
onLanguagesOfInstalled(languages => told.push(languages));
beforeEach(() => { forgetLanguages(); told.length = 0; });

const [DEFINITIONS, COMPLETION, HOVER] = ['$registerDefinitionSupport', '$registerCompletionsProvider', '$registerHoverProvider'];
const go = [{ language: 'go', scheme: 'file' }, { language: 'go.mod' }];

test('a language server that does everything takes the languages that it names', () => {
	hearsAbout(DEFINITIONS, [1, go]);
	hearsAbout(COMPLETION, [2, go]);
	assert.deepEqual(told, []);
	hearsAbout(HOVER, [3, [{ language: 'go' }]]);
	assert.deepEqual(told, [['go']]);
});

test('what only adds something leaves the language to us', () => {
	hearsAbout(COMPLETION, [1, 'python']);
	hearsAbout(HOVER, [2, [{ language: 'python' }]]);
	hearsAbout('$registerDocumentFormattingSupport', [3, [{ language: 'python' }]]);
	assert.deepEqual(languagesOfInstalled(), []);
});

test('what is for all files does not know a language', () => {
	for (const [handle, kind] of [DEFINITIONS, COMPLETION, HOVER].entries()) hearsAbout(kind, [handle, [{ language: '*' }, { scheme: 'file' }, { pattern: '**/*.py' }]]);
	assert.deepEqual(languagesOfInstalled(), []);
});

test('it comes back to us when a part is gone, or the host with all of them', () => {
	for (const [handle, kind] of [DEFINITIONS, COMPLETION, HOVER].entries()) hearsAbout(kind, [handle, 'python']);
	hearsAbout('$unregister', [1]);
	hearsAbout(COMPLETION, [4, 'python']);
	forgetLanguages();
	assert.deepEqual(told, [['python'], [], ['python'], []]);
});
