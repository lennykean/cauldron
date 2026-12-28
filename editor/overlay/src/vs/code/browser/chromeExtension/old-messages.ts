// A message in the corner stays until somebody closes it, with its buttons, and an extension cannot take it back. Ours
// can: what a message says about a container can be over a second later.

import { CommandsRegistry } from '../../../platform/commands/common/commands.js';
import { INotificationService } from '../../../platform/notification/common/notification.js';
import { NotificationService } from '../../../workbench/services/notification/common/notificationService.js';

/** Closes the message with exactly this text. Whoever waits for the choice of a button hears that there was none. */
CommandsRegistry.registerCommand('_editor.closeMessage', (accessor, text: unknown) => {
	const service = accessor.get(INotificationService);
	if (service instanceof NotificationService) {
		service.model.notifications.filter(({ message }) => message.raw === text).forEach(message => message.close());
	}
});
