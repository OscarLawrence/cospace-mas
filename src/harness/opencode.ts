import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionOptions } from '../acp/session';
import type { Space, SpaceAgent } from '../space/loader';

const profileId = (id: string) => `space-${id}`;
const mcpEntry = fileURLToPath(new URL('../space/mcp.ts', import.meta.url));

function object(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function prepareOpenCode(space: Space, selected: SpaceAgent): SessionOptions {
	const inherited = object(process.env.OPENCODE_CONFIG_CONTENT
		? Bun.JSONC.parse(process.env.OPENCODE_CONFIG_CONTENT)
		: undefined);
	const inheritedSkills = object(inherited.skills);
	const paths = Array.isArray(inherited.skills) ? inherited.skills : Array.isArray(inheritedSkills.paths) ? inheritedSkills.paths : [];
	const agents = Object.fromEntries([...space.agents.values()].map((agent) => [profileId(agent.id), {
		description: agent.description,
		...(agent.model && { model: agent.model }),
		mode: 'primary',
		prompt: agent.body,
		permission: {
			'*': 'deny',
			read: 'allow',
			glob: 'allow',
			grep: 'allow',
			list: 'allow',
			skill: { '*': 'deny', ...Object.fromEntries(agent.skills.map((id) => [id, 'allow'])) },
			...Object.fromEntries(agent.tools.map((id) => [`space_${id}`, 'allow'])),
		},
	}]));
	const modeId = profileId(selected.id);
	return {
		modeId,
		modelId: selected.model,
		env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({
			...inherited,
			$schema: 'https://opencode.ai/config.json',
			default_agent: modeId,
			agent: { ...object(inherited.agent), ...agents },
			...(space.skills.size > 0 ? { skills: { ...inheritedSkills, paths: [...paths, join(space.root, 'skills')] } } : {}),
		}) },
		mcpServers: selected.tools.length ? [{
			name: 'space',
			command: process.execPath,
			args: [mcpEntry, space.cwd, selected.id],
			env: [],
		}] : [],
	};
}
