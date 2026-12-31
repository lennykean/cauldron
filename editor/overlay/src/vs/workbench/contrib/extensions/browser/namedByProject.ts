// The extensions that the dev container of the project names. VS Code only knows those in `.vscode/extensions.json`.
// This is a source of its own because VS Code offers to install all of that file at once, without anybody asking. These
// are only in the lists, where people choose.

import { Emitter } from '../../../../base/common/event.js';
import { localize } from '../../../../nls.js';
import { ExtensionRecommendationReason } from '../../../services/extensionRecommendations/common/extensionRecommendations.js';
import type { GalleryExtensionRecommendation } from './extensionRecommendations.js';

class NamedByProject {
	private readonly changed = new Emitter<void>();
	readonly onDidChange = this.changed.event;
	recommendations: readonly GalleryExtensionRecommendation[] = [];

	set(ids: readonly string[]): void {
		const reason = { reasonId: ExtensionRecommendationReason.Workspace, reasonText: localize('named by the project', "Recommended by this environment") };
		this.recommendations = ids.map(extension => ({ extension, reason }));
		this.changed.fire();
	}
}

export const namedByProject = new NamedByProject();
