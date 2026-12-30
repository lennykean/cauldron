// What the panel and the editor have in common.
export { connectToProxy, explain, isAddress, messageOf, problems, type Problem, type ProblemName } from './backend.ts';
export { bridgeCommand, installedBridgeCommand, installedBridgePath, readBridgeAddress, type BridgeAddress } from './bridge.ts';
export { imageOf, nameOf, portText, portUrl, stateOf } from './format.ts';
export { consoleOf, type DatabaseConsole } from './console.ts';
export { ageOf, alsoRemoved, changedSince, dataOf, MOST, removeContainer, removeData, wordsForData, type Changed, type Clients, type Data } from './removal.ts';
export { createContainer, parsePorts, pullImage, runImage, splitCommand, type RunInput } from './run.ts';
export { ANY_SHELL, insideOf, programsIn, type Inside } from './inside.ts';
export { DEV_ENVIRONMENT, markOf, type Mark } from './mark.ts';
export { answersOf, aroundOf, linesOf, losesSomething, NOTHING_UNSAVED, notSaved, titleOf, wordsForInside, type Ending, type EndingLine, type Unsaved, type WorkPlace } from './ending.ts';
export { pageOf, startContainer } from './start.ts';
export { DockerStore, type Kind, type Snapshot } from './store.ts';
export { fallbackListRow, listKeys, nextListTarget, type ListKeyOptions } from './list-keys.ts';
export { attachList, keepStill } from './keep-still.ts';
export { DEBUGGER_PORTS } from './ports.ts';
export { NEEDS_DOWNLOAD, TERMINAL, isBuiltInTerminal, templateOffers, fromTemplate, nameFrom, oneLine, readWish, searchFor, searchTermOf, wholeRepository, type Known, type Reading, type Suggestion, type Wish } from './wishes.ts';
