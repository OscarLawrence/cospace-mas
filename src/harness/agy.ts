import { join } from 'node:path';
import type { SessionOptions } from '../acp/session';
import { kbTools } from '../space/kb';
import { toolsForAgent, type SpaceAgent } from '../space/loader';
import type { SpaceRevision } from '../space/revisions';
import type { TaskBridge } from '../space/task-bridge';
import { buildSpaceContext } from './common';

const rejectedKinds = new Set(['edit', 'delete', 'move', 'execute']);

function buildAllowToolCall(
	space: SpaceRevision,
	selected: SpaceAgent,
	kb: string | undefined,
	taskTools: readonly string[],
	bridge?: TaskBridge,
): NonNullable<SessionOptions['allowToolCall']> {
	const isManager = selected.id === space.manager;
	const pilot = selected.taskRole === 'pilot-specialist' || Boolean(bridge?.pilot);
	const allowedIds = [
		...(pilot ? [] : toolsForAgent(space, selected).map(({ id }) => id)),
		...(kb ? kbTools : []),
		...taskTools,
	];
	const allowedNames = new Set(allowedIds.flatMap((id) => [`space_${id}`, id]));

	return (toolCall) => {
		if (!isManager && (toolCall.kind === 'read' || toolCall.kind === 'search')) {
			return true;
		}
		if (typeof toolCall.name === 'string' && toolCall.name.length > 0) {
			return allowedNames.has(toolCall.name);
		}
		if (toolCall.kind && rejectedKinds.has(toolCall.kind)) {
			return false;
		}
		return Boolean(toolCall.title && allowedNames.has(toolCall.title));
	};
}

/**
 * Prepare Antigravity (`agy acp`) session options for the selected `.space` agent.
 * Disables default workspace customizations so `.agents/` cannot override the pinned
 * `.space` revision, and delivers the composed prompt via `_meta.antigravity.systemPrompt.append`.
 */
export function prepareAgy(
	space: SpaceRevision,
	selected: SpaceAgent,
	model = selected.model,
	bridge?: TaskBridge,
	workdir?: string,
): SessionOptions {
	const { kb, taskTools, composePrompt, mcpServers } = buildSpaceContext(space, selected, bridge, workdir);
	const isManager = selected.id === space.manager;
	const skillContext = !isManager && selected.skills.length > 0
		? [
			'Assigned skills (read the referenced SKILL.md files before applying them):',
			...selected.skills.map((id) => `- ${id}: ${join(space.root, 'skills', id, 'SKILL.md')}`),
		].join('\n')
		: '';
	const systemPrompt = composePrompt(selected, skillContext ? [skillContext] : []);

	return {
		args: ['--include-default-customizations=false'],
		...(model && model !== 'harness default' ? { modelId: model } : {}),
		mcpServers,
		allowToolCall: buildAllowToolCall(space, selected, kb, taskTools, bridge),
		sessionMeta: {
			antigravity: {
				systemPrompt: {
					append: systemPrompt,
				},
			},
		},
	};
}
