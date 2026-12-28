// What is in the menu of the gear besides VS Code's own. People look there for tokens. The command comes from the container
// tools, and an extension cannot add to this menu.

import { localize } from '../../../nls.js';
import { MenuId, MenuRegistry } from '../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../platform/contextkey/common/contextkey.js';

MenuRegistry.appendMenuItem(MenuId.GlobalActivity, {
	command: { id: 'cauldron.showSettings', title: localize('cauldron settings', "Cauldron Settings") },
	// Local OPFS settings for Cauldron; hidden when connected to a real Docker proxy.
	when: ContextKeyExpr.deserialize('!cauldron.usesProxy'),
	group: '2_configuration',
	// Directly below Settings (order 2) and before Extensions (order 3).
	order: 2.5,
});

MenuRegistry.appendMenuItem(MenuId.GlobalActivity, {
	command: { id: 'cauldron.showLogins', title: localize('logins and secrets', "Logins and Secrets") },
	// A real Docker has none of them, and it takes a moment until the engine is there.
	when: ContextKeyExpr.deserialize('cauldron.connected && !cauldron.usesProxy'),
	group: '2_configuration',
	// After the extensions, and before the keyboard shortcuts.
	order: 3.5,
});

MenuRegistry.appendMenuItem(MenuId.GlobalActivity, {
	command: { id: 'cauldron.suspend', title: localize('suspend', "Suspend") },
	when: ContextKeyExpr.deserialize('cauldron.canSuspend && !cauldron.usesProxy'),
	group: '3_suspension',
	order: 1,
});
