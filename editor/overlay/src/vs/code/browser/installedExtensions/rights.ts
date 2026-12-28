// Which of VS Code's own commands an installed extension may run. The first row that fits decides. A command that fits no
// row is refused, and tests/stranger.test.mjs fails until somebody has sorted it.
//
// The rows have beginnings of names. One that ends in `$` is the whole name. This file imports nothing, so that the test
// can read it.

/**
 * - `always`: it changes the project, or how the window looks. Its arguments are checked anyway.
 * - `editor` and `terminal`: the same, but it works with what is active. So that must belong to the project.
 * - `here`: with whatever has the keyboard.
 * - `person`: only with a click or a key of the person. The extension can offer it, but not run it by itself.
 * - `never`: it leads out of the project, answers a question in the person's place, or needs what Cauldron does not have.
 */
export type Right = 'always' | 'editor' | 'terminal' | 'here' | 'person' | 'never';

/**
 * Of the extensions that come with Cauldron. They run next to Cauldron's own, and have more rights than an installed one:
 * Git knows the way to the logins, and js-debug starts programs. An extension that needs more of one can have VS Code's own
 * next to it, with the rights of an installed one: see builtIns.ts. A name can come before its extension has started.
 */
const ours: [Right, string][] = [
	['always', `git.refresh$ git.showOutput$ git.openChange$ git.openAllChanges$ git.openFile$ git.openHEADFile$ typescript.reloadProjects$ javascript.reloadProjects$ typescript.goToProjectConfig$
		javascript.goToProjectConfig$ typescript.openTsServerLog$ typescript.restartTsServer$ typescript.findAllFileReferences$ typescript.goToSourceDefinition$ typescript.sortImports$ javascript.sortImports$
		typescript.removeUnusedImports$ javascript.removeUnusedImports$ json.sort$ json.clearCache$ markdown.showPreview markdown.showLockedPreviewToSide$ markdown.showSource$ markdown.findAllFileReferences$
		markdown.preview.refresh$ references-view. merge-conflict. npm.packageManager$ npm.refresh$
		extension.js-debug.pickNodeProcess$ extension.pickNodeProcess$`],
	// These start what is in the project, in its container. VS Code offers them in links.
	['person', 'npm. _typescript.openExtendsLink$'],
	['editor', 'markdown. pdfPreview.'],
	['never', `git. _git. github. _github. typescript. javascript. _typescript. _javascript. json. _json. _markdown. _mermaid-markdown. ipynb. _ipynb. _npm. simpleBrowser. extension.js-debug. extension.pwa-
		extension.node-debug. _js-debug js-debug.`],
];

const rows: [Right, string][] = [
	// Two links in VS Code's own texts, which show some settings.
	['person', 'settings.filterByTelemetry$ settings.filterUntrusted$'],
	// Ours, and the buttons that already belong to an extension.
	['never', 'cauldron _cauldron _editor.closeMessage _editor.hasKeyboardPlace _editor.keep _editor.showExtensions _editor.unsaved chromeExtension _installedExtensions workbench.actions.treeView.cauldron workbench.view.extension.cauldron'],
	// Answers to questions, and choices in lists. A question can also be about another project.
	['never', `quickInput.accept quickInput.toggleCheckbox workbench.action.acceptSelectedQuickOpenItem workbench.action.alternativeAcceptSelectedQuickOpenItem workbench.action.quickPickManyToggle
		workbench.action.quickOpenSelect notification.acceptPrimaryAction notifications.toggleDoNotDisturb`],
	['person', 'list.select list.toggleSelection$ list.toggleExpand$ list.stickyScrollselect breadcrumbs.selectFocused breadcrumbs.selectEditor breadcrumbs.revealFocused iconSelectBox.selectFocused'],
	// Other windows, other places, and what VS Code knows of them.
	['never', `_remoteCLI. _files. _workbench.fetchJSON _workbench.getRecentlyOpened _workbench.addToRecentlyOpened _workbench.removeFromRecentlyOpened vscode.removeFromRecentlyOpened
		workbench.action.openRecent workbench.action.quickOpenRecent workbench.action.quickOpenNavigateNextInRecentFilesPicker workbench.action.quickOpenNavigatePreviousInRecentFilesPicker
		workbench.action.clearRecentFiles workbench.action.remote. remote.tunnel. remoteExplorer. workbench.action.url. workbench.getCodeExchangeProxyEndpoints workbench.action.openRemoteSettings
		workbench.action.switchFolderLocation workbench.action.returnToPrimaryFolderLocation workbench.experimental.request`],
	// Accounts, trust, profiles, and all settings at once.
	['never', `workbench.trust workbench.profiles workbench.userData workbench.editSessions workbench.action.resetUserData workbench.action.manage workbench.actions.accounts workbench.actions.updateIndicator workbench.action.openProfile workbench.action.syncAccountPolicy
		workbench.action.removeDynamicAuthenticationProviders workbench.action.removeLargeStorageDatabaseEntries workbench.action.logStorage workbench.action.continueOn _manage _signOutOfAccount
		_workbench.whenAccountPolicySettled settings.action. settings.switchToJSON settings.filter keybindings.editor. workbench.extensions.actions.gallery.signIn workbench.extensions.action.manage`],
	// Tools for the developers of VS Code.
	['never', `_developer. _telemetry. _update. update. _extensionTests. _issues. _generate _getAll perf. perfview. extension.bisect. getContextKeyInfo developer. workbench.action.inspect workbench.action.logWorkingCopies
		workbench.action.troubleshootIssue workbench.action.pauseSocketWriting workbench.action.triggerReconnect workbench.action.openProcessExplorer workbench.action.toggleKeybindingsLog
		workbench.action.toggleNotebookClipboardLog workbench.action.showPolicyDiagnostics workbench.action.setLogLevel workbench.action.setDefaultLogLevel workbench.action.exportLogs workbench.action.importLog
		workbench.action.openLogFile workbench.action.openSessionLogFile workbench.action.openActiveLogOutputFile workbench.action.saveActiveLogOutputAs workbench.action.output.activeOutputLogLevel
		merge.dev. multiDiffEditor.openLayoutDebug notebook.developer. notebook.inspectLayout notebook.toggleLayoutTroubleshoot editor.action.debugEditorGpuRenderer editor.action.measureExtHostLatency
		editor.action.inlineSuggest.dev. debug.attachToCurrentCodeRenderer workbench.action.terminal.showTextureAtlas workbench.action.terminal.recordSession workbench.action.terminal.restartPtyHost`],
	// Cauldron does not show VS Code's chat.
	['never', `chat _chat inlineChat _aiEdits aiCustomization agent _agent sessions planReviewFeedback lm. voiceTranscripts interactiveEditor. toggle.chat changeset.review search.action.searchWithAI
		workbench.action.chat workbench.action.agent workbench.action.askVScode workbench.action.openChat workbench.action.openQuickChat workbench.action.quickchat workbench.action.newChatWindow
		workbench.action.edits. workbench.action.sessions workbench.action.showAgentSessions workbench.action.showAiToolUsageProfile workbench.action.openLanguageModelsJson workbench.action.openImagesInCarousel
		workbench.action.hideEditorAreaForChat _configure workbench.action.terminal.chat workbench.action.editorDictation imageCarousel. _workbench.action. workbench.agent workbench.chat workbench.command.new
		workbench.edit.chat workbench.mcp. workbench.panel.chat workbench.view.voice _listExtensionPromptFiles workbench.debug.action.addDebugSessionToChat workbench.debug.action.addScopeToChat
		workbench.debug.action.addVariableToChat workbench.debug.action.addWatchExpressionToChat workbench.scm.action.graph.addHistoryItem workbench.scm.action.graph.summarizeHistoryItem
		workbench.testing.action. notebook.cell.chat notebook.inlineChat notebook.chat notebook.cellOutput.addToChat scm.editor.triggerSetup scm.input.triggerSetup settings.action.toggleAiSearch
		workbench.action.newEmptyEditorWindow workbench.action.addComment$`],
	// A file that nobody has checked. Only people install one, from their own menus: see fromFile.ts.
	['never', 'workbench.extensions.action.installVSIX workbench.extensions.command.installFromVSIX workbench.extensions.action.installExtensionFromLocation'],
	// Extensions may bring others, which get no more than they have themselves.
	['always', 'workbench.extensions.installExtension$ workbench.extensions.uninstallExtension$ workbench.extensions.search$ workbench.extensions.action.show workbench.extensions.action.focusExtensionsView workbench.extensions.action.set'],
	['person', 'workbench.extensions. extensions. _extensions.'],

	// Terminals. A new one is in the container of the project. The active one can be in another.
	['never', `workbench.action.terminal.newWithProfile workbench.action.terminal.attachToSession workbench.action.terminal.selectDefaultShell workbench.action.terminal.writeDataToTerminal
		workbench.action.terminal.killAll workbench.action.terminal.clearPreviousSessionHistory`],
	['always', `workbench.action.terminal.new$ workbench.action.terminal.newInActiveWorkspace workbench.action.terminal.newWithCwd workbench.action.terminal.focus workbench.action.terminal.toggleTerminal
		workbench.action.terminal.openSettings workbench.action.terminal.configureSuggestSettings workbench.action.createTerminalEditor workbench.action.terminal.showEnvironmentContributions
		terminal.resetViewContainerLocation`],
	['terminal', 'workbench.action.terminal. terminalSuggestToggleExplainMode'],
	['here', `editor.action.clipboard editor.action.pasteAs editor.action.selectAll$ cut$ paste$ undo$ redo$ default:cut default:paste default:undo default:redo editor.action.webvieweditor. history.show`],

	// The API has this too.
	['always', 'workbench.action.files.saveAll$ workbench.action.files.saveFiles$'],

	// What is typed goes to the active editor.
	['editor', `type$ default: replacePreviousChar composition tab$ outdent$ lineBreakInsert insertSnippet delete cursor create _moveTo _lastCursor _lineSelect _wordSelect lastCursor columnSelect
		expandLineSelection removeSecondaryCursors cancelSelection setSelection noteMultiCursor. noop$ scroll editorScroll revealLine editor. editor.action. actions.find closeFindWidget toggleFind
		togglePreserveCase accept insert select jumpTo leave hide focusSuggestion focusAndAcceptSuggestion focusNextRenameSuggestion focusPreviousRenameSuggestion cancelRenameInput cancelLinkedEditingInput
		toggleSuggestion toggleExplainMode suggestWidgetCopy showNextParameterHint showPrevParameterHint closeParameterHints previewSelectedCodeAction clearFilterCodeActionWidget
		collapseSectionCodeAction expandSectionCodeAction toggleSectionCodeAction inlayHints. codelens. signals. closeMarkersNavigation closeReferenceSearch goToNextReference goToPreviousReference
		openReference revealReference togglePeekWidgetFocus closeQuickDiff toggleQuickDiffWidgetFocus changeEditorIndentation breakpointWidget. closeBreakpointWidget merge merge-conflict. mergeEditor.
		multiDiffEditor. diffEditor. imagePreview. _snippet. showEditorScreenReaderNotification accessibility.
		workbench.action.files.save workbench.action.files.revert workbench.action.files.copyPathOfActiveFile workbench.action.files.set workbench.action.files.reset workbench.action.files.toggle
		workbench.action.files.showOpenedFileInNewWindow workbench.action.editor. workbench.action.compareEditor. workbench.action.populateFileFromSnippet workbench.action.revertAndCloseActiveEditor
		workbench.action.localHistory. workbench.files.action.acceptLocalChanges workbench.files.action.revertLocalChanges workbench.files.action.compare workbench.files.action.saveAllInGroup
		workbench.action.toggleSearchOnType notebook interactive. _notebook. search.searchEditor. addCursorsAtSearchResults toggleSearchEditor increaseSearchEditor decreaseSearchEditor
		cleanSearchEditorState rerunSearchEditorSearch`],
	['always', 'workbench.action.files. saveAll$'],

	// The features for languages, and what the API of VS Code makes of its own commands.
	['always', `runCommands$ _setContext$ registerWindowTitleVariable _execute _provideDocument _resolveNotebook _workbench. _open.mergeEditor _revealTestInExplorer _testing. vscode. git-base. copyActiveEditor
		moveActiveEditor layoutEditorGroups reopenActiveEditorWith _addReferenceCmd _editor.confirmBeforeClose _editor.setFileBars`],
	// Files, tests, tasks, debugging, search and Git of the project.
	['always', `explorer. filesExplorer. files. openEditors. revealInExplorer copyFilePath copyRelativeFilePath compareFiles compareSelected renameFile moveFileToTrash openInTerminal openInIntegratedTerminal
		addRootFolder removeRootFolder setRootFolder firstCompressedFolder lastCompressedFolder nextCompressedFolder previousCompressedFolder testing. debug. callStack callStack. callStackWidget.
		loadedScripts. timeline. variables. watch. repl. scm. search. toggleSearch closeReplaceInFilesWidget outline. comments problems. refactorPreview workbench.files. workbench.debug. workbench.scm. workbench.explorer.
		workbench.output. workbench.notebook. workbench.action.debug. workbench.action.tasks. workbench.action.search. workbench.action.problems. workbench.actions.`],
	// How the window looks and where the keyboard is.
	['always', `list. tree. quickInput. widgetNavigation. iconSelectBox. breadcrumbs. notification notifications views. menu.resetHiddenStates toggle. hideCustomTitleBar showCustomTitleBar walkthroughs. welcome.
		resetGettingStartedProgress workbench.view. workbench.views. workbench.panel. workbench.statusBar. workbench.banner.
		workbench.action.activityBarLocation workbench.action.addRootFolder workbench.action.align workbench.action.blur workbench.action.browseColorThemesInMarketplace workbench.action.clear
		workbench.action.close workbench.action.collapse workbench.action.configure workbench.action.copyEditor workbench.action.customizeLayout workbench.action.decrease workbench.action.deleteLayout
		workbench.action.disableCompact workbench.action.duplicate workbench.action.editor workbench.action.enableCompact workbench.action.evenEditorWidths workbench.action.exitZenMode workbench.action.expand
		workbench.action.findInFiles workbench.action.firstEditorInGroup workbench.action.focus workbench.action.generateColorTheme workbench.action.getStarted workbench.action.goto workbench.action.hide workbench.action.holdLockedScrolling
		workbench.action.increase workbench.action.interactivePlayground workbench.action.join workbench.action.keepEditor workbench.action.lastEditorInGroup workbench.action.lockEditorGroup
		workbench.action.maximize workbench.action.minimize workbench.action.move workbench.action.navigate workbench.action.newGroup workbench.action.newLayout workbench.action.newWindow
		workbench.action.next workbench.action.onboarding workbench.action.open workbench.action.output. workbench.action.pinEditor workbench.action.position workbench.action.previewColorTheme
		workbench.action.previous workbench.action.quick workbench.action.reloadWindow workbench.action.removeRootFolder workbench.action.renameLayout workbench.action.reopen workbench.action.replaceInFiles
		workbench.action.reset workbench.action.restartExtensionHost workbench.action.restore workbench.action.saveLayout workbench.action.saveWorkspaceAs workbench.action.select workbench.action.setLayoutDensity
		workbench.action.setNotificationsPosition workbench.action.show workbench.action.split workbench.action.switch workbench.action.toggle workbench.action.tryNewDefaultThemes
		workbench.action.unifiedQuickAccess workbench.action.unlockEditorGroup workbench.action.unpinEditor workbench.action.webview. workbench.action.welcome workbench.action.zen`],
];

type Pattern = readonly [right: Right, name: string, isWhole: boolean];
const patternsOf = (rows: [Right, string][]): Pattern[] => rows.flatMap(([right, names]) => names.trim().split(/\s+/).map(name => [right, name.replace(/\$$/, ''), name.endsWith('$')] as const));
const firstOf = (patterns: Pattern[], id: string): Right | undefined => patterns.find(([, name, isWhole]) => isWhole ? id === name : id.startsWith(name))?.[0];
const [patterns, patternsOfOurs] = [patternsOf(rows), patternsOf(ours)];

/** Nothing for a command that belongs to none of the extensions that come with Cauldron. */
export const rightOfOurs = (id: string): Right | undefined => firstOf(patternsOfOurs, id);

/** Each view of VS Code gets these for itself. */
const OF_A_VIEW = /\.(focus|open|toggleVisibility|removeView|resetViewLocation)$/;

/** Nothing for a command that nobody has sorted. */
export function rightOf(id: string): Right | undefined {
	return rightOfOurs(id) ?? firstOf(patterns, id) ?? (OF_A_VIEW.test(id) ? 'always' : undefined);
}
