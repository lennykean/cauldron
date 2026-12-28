// VS Code's web workbench for a Chrome extension page. It exports the same functions as
// `workbench.web.main.internal`, and replaces the few services that an extension page does not allow.
//
// This file is copied into VS Code's source tree before the build. It adds to VS Code and changes nothing in it.

export * from '../../../workbench/workbench.web.main.internal.js';

// Must come after the workbench: the last registration of a service wins.
import './services.js';
import './debuggers.js';
import './explorer.js';
import './extensions-of-a-project.js';
import './old-messages.js';
import './file-bar.js';
import './gear-menu.js';
import './open-page.js';
import './save-layout.js';
import './slow-start.js';

export { setAgents } from './agents.js';
export { setOwnerOfPages } from '../installedExtensions/pages.js';
export { setContainerStillRuns } from '../installedExtensions/restart.js';
export { setOwnerOfViews } from '../installedExtensions/views.js';
export { setDoors } from '../installedExtensions/wall.js';
export { setWhereFolderIs } from './about-folder.js';
export { addFirstViewContainer, setStorageDefaults, setTitle } from './built-in-extensions.js';
export { setTerminals } from './page-programs.js';
import './terminals.js';
import '../installedExtensions/limits.js';
import '../installedExtensions/fromFile.js';
import '../installedExtensions/replacing.js';
import '../installedExtensions/question.js';
export { setTitleButton } from './title-button.js';
export { getEditorBackups, setStartupBackupRecovery } from './editor-backups.js';
