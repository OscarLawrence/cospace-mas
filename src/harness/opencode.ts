import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionOptions } from '../acp/session';
import { toolsForAgent, type SpaceAgent } from '../space/loader';
import type { SpaceRevision } from '../space/revisions';

const profileId = (id: string) => `space-${id}`;
const mcpEntry = fileURLToPath(new URL('../space/mcp.ts', import.meta.url));

function object(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function prepareOpenCode(space: SpaceRevision, selected: SpaceAgent, model = selected.model): SessionOptions {
	const inherited = object(process.env.OPENCODE_CONFIG_CONTENT
		? Bun.JSONC.parse(process.env.OPENCODE_CONFIG_CONTENT)
		: undefined);
	const inheritedSkills = object(inherited.skills);
	const paths = Array.isArray(inherited.skills) ? inherited.skills : Array.isArray(inheritedSkills.paths) ? inheritedSkills.paths : [];
	const specialists = [...space.agents.values()].filter((agent) => agent.id !== space.manager);
	const managerContext = [
		'You are the sole space manager and the user-facing point of contact. Coordinate and review work; delegate all operational work, including edits to the team, to specialists. Treat their results as reports to review and summarize for the user.',
		'Specialists:', ...specialists.map(({ id, description }) => `- ${id}: ${description}`),
		'Workflows:', ...[...space.commands.values()].map(({ id, description }) => `- /${id}: ${description}`),
	].join('\n');
	const agents = Object.fromEntries([...space.agents.values()].map((agent) => {
		const profileModel = agent.id === selected.id ? model : agent.model;
		return [profileId(agent.id), {
			description: agent.description,
			...(profileModel && { model: profileModel }),
			mode: 'primary',
			prompt: agent.id === space.manager ? `${managerContext}\n\n${agent.body}` : agent.body,
			permission: {
				'*': 'deny',
				...(agent.id !== space.manager && {
					read: 'allow', glob: 'allow', grep: 'allow', list: 'allow',
					skill: { '*': 'deny', ...Object.fromEntries(agent.skills.map((id) => [id, 'allow'])) },
				}),
				...Object.fromEntries(toolsForAgent(space, agent).map(({ id }) => [`space_${id}`, 'allow'])),
			},
		}];
	}));
	const modeId = profileId(selected.id);
	return {
		modeId,
		modelId: model,
		env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({
			...inherited,
			$schema: 'https://opencode.ai/config.json',
			default_agent: modeId,
			agent: { ...object(inherited.agent), ...agents },
			...(space.skills.size > 0 ? { skills: { ...inheritedSkills, paths: [...paths, join(space.root, 'skills')] } } : {}),
		}) },
		mcpServers: toolsForAgent(space, selected).length ? [{
			name: 'space',
			command: process.execPath,
			args: [mcpEntry, space.cwd, selected.id, space.revision],
			env: process.env.MAS_MODEL_POLICY ? [{ name: 'MAS_MODEL_POLICY', value: process.env.MAS_MODEL_POLICY }] : [],
		}] : [],
	};
}
