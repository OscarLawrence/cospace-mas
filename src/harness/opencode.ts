import type { SessionOptions } from '../acp/session';
import type { SpaceAgent } from '../space/loader';
import type { SpaceRevision } from '../space/revisions';
import type { TaskBridge } from '../space/task-bridge';
import { prepareProfileHarness } from './common';

export function prepareOpenCode(space: SpaceRevision, selected: SpaceAgent, model = selected.model, bridge?: TaskBridge, workdir?: string): SessionOptions {
	return prepareProfileHarness(
		{ envKey: 'OPENCODE_CONFIG_CONTENT', schema: 'https://opencode.ai/config.json', includeModelId: true },
		space,
		selected,
		model,
		bridge,
		workdir,
	);
}
