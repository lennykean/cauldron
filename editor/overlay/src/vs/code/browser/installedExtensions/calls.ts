// What an extension from the store may ask of VS Code's main side. Such an extension is the code of a stranger, and its
// worker can send every message that VS Code knows, whatever the public API offers. So this is a list of what is allowed.
// A call that is not here is refused, and `npm run test:calls` fails until somebody has sorted it.

import type { Reach } from './reach.js';

/** What the host for the desktop asks for when an extension wants to install a file: the file, and the ID of the extension. See replacing.ts. */
export const REPLACE_ITSELF = '_installedExtensions.replaceItself';

/** Throws if this call wants too much, or returns 'ignore', a list of better arguments, or a promise, which is the answer then. The arguments have passed the checks for all calls already: see limits.ts. */
export type Check = (reach: Reach, ...args: any[]) => unknown;
/** Another call that says enough. */
interface Other { instead: string; args(...args: any[]): unknown[] }
export type Rule = 'allow' | 'ignore' | 'refuse' | Check | Other;
type Rules = Record<string, Rule>;

const all = (rule: Rule, names: string): Rules => Object.fromEntries(names.trim().split(/\s+/).map(name => [name, rule]));
/** The ordinary API of VS Code. What these get and change is part of the project, or belongs to the extension itself. */
const allow = (names: string) => all('allow', names);
/** An extension host says these about itself when it starts. The one of our own extensions has said them for the whole window. */
const ignore = (names: string) => all('ignore', names);
/** Only VS Code's own extensions have an API for these, or they need an account or a service that Cauldron does not have. */
const refuse = (names: string) => all('refuse', names);

/** The ID of an extension that a call names is one from the same host. VS Code only believes it. */
const own = (index: number): Check => (reach, ...args) => reach.ofExtension(args[index]);
/** A terminal in the container of the project. */
const terminal: Check = (reach, id) => reach.terminal(id);
/** A name that everybody can see, such as that of a view: ours stay ours. */
const newName = (index: number): Check => (reach, ...args) => reach.newName(args[index]);
const newScheme = (index: number): Check => (reach, ...args) => reach.newScheme(args[index]);

export const CALLS: Record<string, Rules> = {
	MainThreadAuthentication: {
		...allow('$registerAuthenticationProvider $unregisterAuthenticationProvider $sendDidChangeSessions $getAccounts $waitForUriHandler $showContinueNotification $showDeviceCodeModal'),
		$ensureProvider: (reach, provider) => reach.offersSignIn(provider) ? undefined : 'ignore',
		$getSession: (reach, provider, scopes, extension, _name, options) => reach.signIn(provider, scopes, extension, options),
		...refuse('$removeSession $promptForClientRegistration $promptForResourceClientSecret $registerDynamicAuthenticationProvider $setSessionsForDynamicAuthProvider $sendDidChangeDynamicProviderInfo'),
	},
	MainThreadBulkEdits: allow('$tryApplyWorkspaceEdit $tryApplyWorkspaceEditSequence'),
	MainThreadLanguageModels: {
		...allow('$registerLanguageModelProvider $onLMProviderChange $unregisterProvider $reportResponsePart $reportResponseDone $selectChatModels $countTokens $cancelLanguageModelChatRequest'),
		$tryStartChatRequest: own(0),
		...refuse('$fileIsIgnored $registerFileIgnoreProvider $unregisterFileIgnoreProvider'),
	},
	MainThreadEmbeddings: refuse('$registerEmbeddingProvider $unregisterEmbeddingProvider $computeEmbeddings'),
	MainThreadChatAgents2: {
		...allow('$registerAgent $updateAgent $unregisterAgent $handleProgressChunk $handleAnchorResolve'),
		...refuse(`$registerChatParticipantDetectionProvider $unregisterChatParticipantDetectionProvider $registerPromptFileProvider $unregisterPromptFileProvider
			$onDidChangePromptFiles $registerChatSessionCustomizationProvider $unregisterChatSessionCustomizationProvider $onDidChangeCustomizations
			$registerAgentCompletionsProvider $unregisterAgentCompletionsProvider $transferActiveChatSession $provideCustomAgents $provideInstructions $provideSkills
			$provideSlashCommands $provideHooks $providePlugins`),
	},
	MainThreadCodeMapper: refuse('$registerCodeMapperProvider $unregisterCodeMapperProvider $handleProgress'),
	// One of VS Code's own tools runs programs, and it asks in a chat that Cauldron does not show.
	MainThreadChatSkills: { ...allow('$getTools $registerTool $unregisterTool $acceptToolProgress'), ...refuse('$invokeTool $countTokensForInvocation $registerToolWithDefinition') },
	MainThreadGitExtension: refuse('$onDidChangeRepository'),
	MainThreadClipboard: allow('$readText $writeText'),
	MainThreadCommands: {
		$registerCommand: newName(0),
		...allow('$unregisterCommand $fireCommandActivationEvent $getCommands $mayRun'),
		$executeCommand: (reach, id, args) => {
			if (id === REPLACE_ITSELF) {
				const [source, by] = args?.value ?? args ?? [];
				return reach.replace(source, by);
			}
			reach.dropEnable(id, args?.value ?? args);
			reach.command(id, args?.value ?? args ?? []);
			return reach.pageOf(id, args?.value ?? args ?? []);
		},
	},
	MainThreadComments: allow('$registerCommentController $unregisterCommentController $updateCommentControllerFeatures $createCommentThread $updateCommentThread $deleteCommentThread $updateCommentingRanges $revealCommentThread $hideCommentThread'),
	MainThreadConfiguration: {
		$updateConfigurationOption: (reach, target, key) => reach.setting(target, key),
		$removeConfigurationOption: (reach, target, key) => reach.setting(target, key),
	},
	MainThreadConsole: allow('$logExtensionHostMessage'),
	MainThreadDebugService: allow(`$registerDebugTypes $sessionCached $acceptDAMessage $acceptDAError $acceptDAExit $registerDebugConfigurationProvider $registerDebugAdapterDescriptorFactory
		$unregisterDebugConfigurationProvider $unregisterDebugAdapterDescriptorFactory $startDebugging $stopDebugging $setDebugSessionName $customDebugAdapterRequest $getDebugProtocolBreakpoint
		$appendDebugConsole $registerBreakpoints $unregisterBreakpoints $registerDebugVisualizer $unregisterDebugVisualizer $registerDebugVisualizerTree $unregisterDebugVisualizerTree`),
	MainThreadDecorations: allow('$registerDecorationProvider $unregisterDecorationProvider $onDidChange'),
	MainThreadDiagnostics: allow('$changeMany $clear'),
	MainThreadDiaglogs: allow('$showOpenDialog $showSaveDialog'),
	MainThreadDocuments: allow('$tryCreateDocument $tryOpenDocument $trySaveDocument'),
	MainThreadDocumentContentProviders: { $registerTextContentProvider: newScheme(1), ...allow('$unregisterTextContentProvider $onVirtualDocumentChange') },
	MainThreadTextEditors: allow(`$tryShowTextDocument $registerTextEditorDecorationType $removeTextEditorDecorationType $tryShowEditor $tryHideEditor $trySetOptions $trySetDecorations
		$trySetDecorationsFast $tryRevealRange $trySetSelections $tryApplyEdits $tryInsertSnippet $getDiffInformation`),
	MainThreadEditorInsets: allow('$createEditorInset $disposeEditorInset $setHtml $setOptions $postMessage'),
	MainThreadEditorTabs: allow('$moveTab $closeTab $closeGroup'),
	MainThreadErrors: allow('$onUnexpectedError'),
	MainThreadTreeViews: { $registerTreeViewDataProvider: newName(0), ...allow('$refresh $reveal $setMessage $setTitle $setBadge $resolveDropFileData $disposeTree $logResolveTreeNodeFailure') },
	MainThreadDownloadService: { $download: (reach, from) => reach.download(from) },
	MainThreadLanguageFeatures: allow(`$isFrom $unregister $registerDocumentSymbolProvider $registerStructuralDiffProvider $registerCodeLensSupport $emitCodeLensEvent $registerDefinitionSupport
		$registerDeclarationSupport $registerImplementationSupport $registerTypeDefinitionSupport $registerHoverProvider $registerEvaluatableExpressionProvider $registerInlineValuesProvider
		$emitInlineValuesEvent $registerDocumentHighlightProvider $registerMultiDocumentHighlightProvider $registerLinkedEditingRangeProvider $registerReferenceSupport $registerCodeActionSupport
		$registerPasteEditProvider $registerDocumentFormattingSupport $registerRangeFormattingSupport $registerOnTypeFormattingSupport $registerNavigateTypeSupport $registerRenameSupport
		$registerNewSymbolNamesProvider $registerDocumentSemanticTokensProvider $emitDocumentSemanticTokensEvent $registerDocumentRangeSemanticTokensProvider $emitDocumentRangeSemanticTokensEvent
		$registerCompletionsProvider $registerInlineCompletionsSupport $emitInlineCompletionsChange $emitInlineCompletionModelInfoChange $emitInlineCompletionProviderOptionsChange
		$registerSignatureHelpProvider $registerInlayHintsProvider $emitInlayHintsEvent $registerDocumentLinkProvider $registerDocumentColorProvider $registerFoldingRangeProvider
		$emitFoldingRangeEvent $registerSelectionRangeProvider $registerCallHierarchyProvider $registerTypeHierarchyProvider $registerDocumentOnDropEditProvider $resolvePasteFileData
		$resolveDocumentOnDropFileData $setLanguageConfiguration`),
	MainThreadLanguages: allow('$changeLanguage $tokensAtPosition $computeFullSyntaxHighlighting $setLanguageStatus $removeLanguageStatus'),
	MainThreadLogger: allow('$log $flush $createLogger $registerLogger $deregisterLogger $setVisibility'),
	// The name of who speaks stands below the message.
	MainThreadMessageService: { $showMessage: (reach, _severity, _text, options) => reach.ofExtension(options?.source?.identifier) },
	MainThreadOutputService: { $register: own(3), ...allow('$update $reveal $close $dispose') },
	MainThreadProgress: { $startProgress: (reach, _handle, _options, extension) => extension === undefined || reach.ofExtension(extension), ...allow('$progressReport $progressEnd') },
	MainThreadQuickDiff: allow('$registerQuickDiffProvider $unregisterQuickDiffProvider $createSourceControlDiffInformation $disposeSourceControlDiffInformation'),
	MainThreadAgentEditorComments: refuse('$createAgentEditorComments $addComment $deleteComment $disposeAgentEditorComments'),
	MainThreadDocumentDiff: allow('$computeDocumentDiff'),
	MainThreadQuickOpen: allow('$show $setItems $setError $input $createOrUpdate $dispose'),
	MainThreadStatusBar: allow('$setEntry $disposeEntry'),
	MainThreadSecretState: all(own(0), '$getPassword $setPassword $deletePassword $getKeys'),
	MainThreadStorage: { ...all(own(1), '$initializeExtensionStorage $setValue'), $registerExtensionStorageKeysToSync: (reach, extension) => reach.ofExtension(extension?.id) },
	MainThreadSpeechProvider: refuse('$registerProvider $registerVoiceLiveSessionProvider $unregisterProvider $emitSpeechToTextEvent $emitTextToSpeechEvent $emitKeywordRecognitionEvent'),
	MainThreadTelemetry: ignore('$publicLog $publicLog2'),
	MainThreadMeteredConnection: {},
	MainThreadTerminalService: {
		$createTerminal: (reach, _id, launch) => reach.launch(launch),
		...all(terminal, '$dispose $hide $sendText $show'),
		$registerProfileProvider: own(1),
		$setEnvironmentVariableCollection: (reach, extension) => reach.variables(extension),
		...allow('$unregisterProfileProvider $startSendingDataEvents $stopSendingDataEvents $startSendingCommandEvents $stopSendingCommandEvents $startLinkProvider $stopLinkProvider'),
		// Their numbers are those of terminals that this host has made itself. VS Code does not know others.
		...allow('$sendProcessData $sendProcessReady $sendProcessProperty $sendProcessExit'),
		...ignore('$registerProcessSupport'),
		// These see what stands in every terminal.
		...refuse('$registerCompletionProvider $unregisterCompletionProvider $registerQuickFixProvider $unregisterQuickFixProvider'),
	},
	MainThreadTerminalShellIntegration: { $executeCommand: terminal },
	MainThreadWebviews: allow('$setHtml $setOptions $postMessage'),
	MainThreadWebviewPanels: { $createWebviewPanel: (reach, extension) => reach.ofExtension(extension?.id), ...allow('$disposeWebview $reveal $setTitle $setIconPath $registerSerializer $unregisterSerializer') },
	MainThreadWebviewViews: {
		$registerWebviewViewProvider: (reach, extension, name) => { reach.ofExtension(extension?.id); reach.newName(name); },
		...allow('$unregisterWebviewViewProvider $setWebviewViewTitle $setWebviewViewDescription $setWebviewViewBadge $show'),
	},
	MainThreadCustomEditors: {
		...all((reach, extension) => reach.ofExtension(extension?.id), '$registerTextEditorProvider $registerCustomEditorProvider'),
		...allow('$onDidChangeCustomTextEditorSelection $onDidChangeCustomEditorOutline $unregisterEditorProvider $onDidEdit $onContentChange'),
	},
	MainThreadUrls: { $registerUriHandler: own(1), ...allow('$unregisterUriHandler $createAppUri') },
	MainThreadUriOpeners: { $registerUriOpener: own(2), ...allow('$unregisterUriOpener') },
	MainThreadProfileContentHandlers: refuse('$registerProfileContentHandler $unregisterProfileContentHandler'),
	MainThreadWorkspace: {
		...allow(`$getWorkspaceFolderLocations $startFileSearch $startTextSearch $checkExists $save $saveAll $updateWorkspaceFolders $resolveProxy $loadCertificates $requestWorkspaceTrust
			$isResourceTrusted $resolveDecoding $validateDetectedEncoding $resolveEncoding`),
		// Git asks for the folder of a repository. This only says what the person has decided elsewhere, and asks nobody.
		$requestResourceTrust: { instead: '$isResourceTrusted', args: options => [options?.uri] },
		...refuse(`$lookupAuthorization $lookupKerberosAuthorization $registerEditSessionIdentityProvider $unregisterEditSessionIdentityProvider
			$registerCanonicalUriProvider $unregisterCanonicalUriProvider`),
	},
	MainThreadFileSystem: {
		$registerFileSystemProvider: newScheme(1),
		...allow('$unregisterProvider $onFileSystemChange $stat $readdir $readFile $writeFile $rename $copy $mkdir $delete $ensureActivation'),
	},
	MainThreadFileSystemEventService: { $watch: own(0), ...allow('$unwatch') },
	MainThreadExtensionService: {
		...allow('$getExtension $activateExtension $asBrowserUri $releaseExtensionLock'),
		...all(own(0), '$onWillActivateExtension $onDidActivateExtension $onExtensionActivationError $onExtensionRuntimeError $missesExtension'),
		$acquireExtensionLock: own(1),
		$missesFolders: (reach, folders) => reach.folders(folders),
		...ignore('$setPerformanceMarks'),
	},
	MainThreadSCM: allow(`$registerSourceControl $updateSourceControl $unregisterSourceControl $registerGroups $updateGroup $updateGroupLabel $unregisterGroup $spliceResourceStates $setInputBoxValue
		$setInputBoxPlaceholder $setInputBoxEnablement $setInputBoxVisibility $showValidationMessage $setValidationProviderIsEnabled $onDidChangeHistoryProviderCurrentHistoryItemRefs
		$onDidChangeHistoryProviderHistoryItemRefs $onDidChangeArtifacts`),
	MainThreadSearch: {
		...all(newScheme(1), '$registerFileSearchProvider $registerAITextSearchProvider $registerTextSearchProvider'),
		...allow('$unregisterProvider $handleFileMatch $handleTextMatch $handleKeywordResult'),
		...ignore('$handleTelemetry'),
	},
	MainThreadShare: refuse('$registerShareProvider $unregisterShareProvider'),
	MainThreadTask: {
		...allow('$createTaskId $registerTaskProvider $unregisterTaskProvider $fetchTasks $getTaskExecution $executeTask $terminateTask $customExecutionComplete'),
		...ignore('$registerTaskSystem $registerSupportedExecutions'),
	},
	MainThreadWindow: { $getInitialState: 'allow', $openUri: (reach, uri, text) => {
		reach.text(text);
		return reach.page(uri, text);
	}, $asExternalUri: 'allow' },
	MainThreadPower: refuse('$getSystemIdleState $getSystemIdleTime $getCurrentThermalState $isOnBatteryPower $startPowerSaveBlocker $stopPowerSaveBlocker $isPowerSaveBlockerStarted'),
	MainThreadGitHub: refuse(`$getClient $getAnonymousClient $releaseClient $getGist $createGist $getGitHubUser $getGitHubRepository $listGitHubRepositories $searchGitHubRepositories $listGitHubBranches
		$createGitHubRepository $forkGitHubRepository $listGitHubPullRequests $createGitHubPullRequest $getGitHubRepositoryViewerInfo $listGitHubRulesetConnection $listGitHubAssignableUsers $getGitHubCommitAuthor`),
	MainThreadLabelService: refuse('$registerResourceLabelFormatter $unregisterResourceLabelFormatter'),
	MainThreadNotebook: allow('$registerNotebookSerializer $unregisterNotebookSerializer $registerNotebookCellStatusBarItemProvider $unregisterNotebookCellStatusBarItemProvider $emitCellStatusBarEvent'),
	MainThreadNotebookDocumentsShape: allow('$tryCreateNotebook $tryOpenNotebook $trySaveNotebook'),
	MainThreadNotebookEditorsShape: allow('$tryShowNotebookDocument $tryRevealRange $trySetSelections'),
	MainThreadNotebookKernels: allow(`$postMessage $addKernel $updateKernel $removeKernel $updateNotebookPriority $createExecution $updateExecution $completeExecution $createNotebookExecution
		$beginNotebookExecution $completeNotebookExecution $addKernelDetectionTask $removeKernelDetectionTask $addKernelSourceActionProvider $removeKernelSourceActionProvider
		$emitNotebookKernelSourceActionsChangeEvent $receiveVariable $variablesUpdated`),
	MainThreadNotebookRenderers: allow('$postMessage'),
	MainThreadInteractive: {},
	MainThreadTheming: {},
	MainThreadTunnelService: {
		...allow('$getTunnels $hasTunnelProvider'),
		...ignore('$setTunnelProvider $setRemoteTunnelService $setCandidateFilter $onFoundNewCandidates $setCandidatePortSource'),
		// Says whether VS Code should tell about a new port. Here, Cauldron does that itself.
		...ignore('$registerPortsAttributesProvider $unregisterPortsAttributesProvider'),
		...refuse('$openTunnel $closeTunnel'),
	},
	MainThreadManagedSockets: refuse('$registerSocketFactory $unregisterSocketFactory $onDidManagedSocketHaveData $onDidManagedSocketClose $onDidManagedSocketEnd'),
	MainThreadBrowserTunnelProxy: refuse('$openNetworkConnection $readNetworkConnection $writeNetworkConnection $endNetworkConnection $closeNetworkConnection'),
	MainThreadTimeline: {
		$registerTimelineProvider: (reach, provider) => reach.history(provider?.id),
		...all((reach, id) => reach.history(id), '$unregisterTimelineProvider $emitTimelineChangeEvent'),
		// Those of the whole project are only for VS Code's agents.
		...refuse('$registerWorkspaceTimelineProvider $unregisterWorkspaceTimelineProvider'), ...ignore('$emitWorkspaceTimelineChangeEvent'),
	},
	MainThreadChatArtifactIntegrations: refuse('$registerProvider $unregisterProvider $onDidChangeProvider $onDidChangeIntegration $onDidChangeDetails $runAutomation $writeAutomationState $reconcileAutomationRun $disableAutomation'),
	MainThreadTesting: allow(`$registerTestController $updateController $unregisterTestController $subscribeToDiffs $unsubscribeFromDiffs $publishDiff $getCoverageDetails $publishTestRunProfile
		$updateTestRunConfig $removeTestProfile $applyTestRunUpdates $runTests $addTestsToRun $updateTestStateInRun $appendTestMessagesInRun $appendOutputToRun $appendCoverage $startedTestRunTask
		$finishedTestRunTask $startedExtensionTestRun $finishedExtensionTestRun $markTestRetired`),
	MainThreadLocalizationShape: allow('$fetchBuiltInBundleUri $fetchBundleContents'),
	MainThreadMcpShape: {
		...allow('$checkMcpServerAllowed $onDidChangeState $onDidPublishLog $onDidReceiveMessage $upsertMcpCollection $deleteMcpCollection'),
		...refuse('$getTokenFromServerMetadata $getTokenForProviderId $logMcpAuthSetup'),
	},
	MainThreadAiRelatedInformation: refuse('$getAiRelatedInformation $registerAiRelatedInformationProvider $unregisterAiRelatedInformationProvider'),
	MainThreadAiEmbeddingVector: refuse('$registerAiEmbeddingVectorProvider $unregisterAiEmbeddingVectorProvider'),
	MainThreadChatStatus: refuse('$setEntry $disposeEntry'),
	MainThreadChatQuota: refuse('$updateQuotas'),
	MainThreadChatInputNotification: refuse('$setNotification $disposeNotification'),
	MainThreadAiSettingsSearch: refuse('$registerAiSettingsSearchProvider $unregisterAiSettingsSearchProvider $handleSearchResult'),
	MainThreadDataChannels: refuse('$createLinkPresentationWatcher $disposeLinkPresentationWatcher $registerLinkPresentationProvider $unregisterLinkPresentationProvider $acceptLinkPresentationProviderData'),
	MainThreadChatSessions: refuse(`$registerChatSessionItemController $updateChatSessionItemControllerCapabilities $unregisterChatSessionItemController $updateChatSessionItems $addOrUpdateChatSessionItem
		$onDidCommitChatSessionItem $registerChatSessionContentProvider $unregisterChatSessionContentProvider $onDidChangeChatSessionOptions $onDidChangeChatSessionProviderOptions
		$updateChatSessionInputState $handleProgressChunk $handleAnchorResolve $handleProgressComplete`),
	MainThreadChatOutputRenderer: refuse('$registerChatOutputRenderer $unregisterChatOutputRenderer'),
	MainThreadChatContext: refuse('$registerChatWorkspaceContextProvider $registerChatExplicitContextProvider $registerChatResourceContextProvider $unregisterChatContextProvider $updateWorkspaceContextItems $executeChatContextItemCommand'),
	MainThreadChatDebug: refuse('$registerChatDebugLogProvider $unregisterChatDebugLogProvider $acceptChatDebugEvent $subscribeToCoreDebugEvents $unsubscribeFromCoreDebugEvents'),
	MainThreadBrowsers: refuse('$openBrowserTab $closeBrowserTab $startCDPSession $closeCDPSession $sendCDPMessage'),
	MainThreadRemoteAgentHosts: refuse('$registerRemoteAgentHost $unregisterRemoteAgentHost'),
};
