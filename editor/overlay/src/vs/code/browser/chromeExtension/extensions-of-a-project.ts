// The dev container of a project can name extensions. Its files are the text of a stranger, so nothing installs them:
// they stand in the list where everybody installs extensions, with their publishers, and people choose.

import { CommandsRegistry } from '../../../platform/commands/common/commands.js';
import { EXTENSION_IDENTIFIER_REGEX } from '../../../platform/extensionManagement/common/extensionManagement.js';
import { namedByProject } from '../../../workbench/contrib/extensions/browser/namedByProject.js';
import { OURS } from '../../../workbench/contrib/extensions/browser/notInStore.js';
import { IExtensionsWorkbenchService } from '../../../workbench/contrib/extensions/common/extensions.js';

/** More than anybody looks through. */
const MOST = 100;

function idsOf(named: unknown): string[] {
	const isId = (id: unknown): id is string => typeof id === 'string' && EXTENSION_IDENTIFIER_REGEX.test(id) && !OURS.test(id);
	return (Array.isArray(named) ? named : []).filter(isId).slice(0, MOST);
}

/** From now on, they are among the recommendations of VS Code. */
CommandsRegistry.registerCommand('_editor.showExtensionsAsRecommended', (_accessor, named: unknown) => namedByProject.set(idsOf(named)));

/** Shows these extensions. The list says itself which of them the store does not have. */
CommandsRegistry.registerCommand('_editor.showExtensions', async (accessor, named: unknown) => {
	const extensions = accessor.get(IExtensionsWorkbenchService);
	const ids = idsOf(named);
	if (ids.length) {
		await extensions.openSearch(ids.map(id => `@id:${id}`).join(' '));
	}
});
