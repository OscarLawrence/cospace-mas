import { lstat, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { isTaskTool, reservedCommands, taskRoles } from './task-contract';

export const id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const text = z.string().trim().min(1);
export const modelId = text.regex(/^[^\s/]+\/[^\s]+$/, 'Use a provider/model ID');
// Copack validates and resolves these paths in the registered workspace.
const manifest = z.strictObject({ version: z.literal(1), manager: id, packages: z.array(z.string()).optional() });
const agentMeta = z.strictObject({
	description: text,
	model: modelId.optional(),
	skills: z.array(id).default([]),
	tools: z.array(id).default([]),
	taskRole: z.enum(taskRoles).optional(),
});
const commandMeta = z.strictObject({ description: text, agent: id });
const skillMeta = z.object({ name: id, description: text });
export const toolInputs = z.record(id, z.strictObject({
	description: text,
	required: z.boolean().default(true),
}));
export const toolManifest = z.discriminatedUnion('kind', [
	z.strictObject({ kind: z.literal('builtin'), description: text, handler: z.enum(['inspect', 'create', 'create-tool', 'update-agent', 'assign-tool', 'delegate', 'model-access']) }),
	z.strictObject({ kind: z.literal('template'), description: text, inputs: toolInputs, template: text }),
	z.strictObject({ kind: z.literal('module'), description: text, inputs: toolInputs }),
]);

export type SpaceAgent = z.infer<typeof agentMeta> & { id: string; body: string };
export type SpaceCommand = z.infer<typeof commandMeta> & { id: string; body: string };
export type SpaceSkill = z.infer<typeof skillMeta> & { id: string; body: string };
export type SpaceTool = z.infer<typeof toolManifest> & { id: string; directory: string };
export type Space = {
	root: string;
	cwd: string;
	manager: string;
	agents: Map<string, SpaceAgent>;
	commands: Map<string, SpaceCommand>;
	skills: Map<string, SpaceSkill>;
	tools: Map<string, SpaceTool>;
};

export async function expectPath(path: string, kind: 'file' | 'directory', optional = false) {
	const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (optional && error.code === 'ENOENT') return null;
		throw error;
	});
	if (!stat) return false;
	if (!(kind === 'file' ? stat.isFile() : stat.isDirectory())) {
		throw new Error(`Expected a regular ${kind}: ${path}`);
	}
	return true;
}

async function parseFile<T>(path: string, parse: (contents: string) => T): Promise<T> {
	try {
		await expectPath(path, 'file');
		return parse(await Bun.file(path).text());
	} catch (cause) {
		throw new Error(`Invalid .space definition at ${path}: ${cause instanceof Error ? cause.message : cause}`, { cause });
	}
}

function markdown<T extends object>(path: string, schema: z.ZodType<T>) {
	return parseFile(path, (contents) => {
		const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/.exec(contents);
		if (!match) throw new Error('Expected YAML frontmatter and a Markdown body');
		return { ...schema.parse(Bun.YAML.parse(match[1]!)), body: text.parse(match[2]) };
	});
}

async function definitions<T>(
	path: string,
	suffix: '.md' | '',
	load: (key: string, path: string) => Promise<T>,
): Promise<Map<string, T>> {
	if (!await expectPath(path, 'directory', true)) return new Map();
	const entries = await readdir(path, { withFileTypes: true });
	const relevant = entries.filter((entry) => !entry.name.startsWith('.') && (suffix
		? entry.name.endsWith(suffix)
		: entry.isDirectory() || entry.isSymbolicLink()));
	return new Map(await Promise.all(relevant.sort((a, b) => a.name.localeCompare(b.name)).map(async (entry) => {
		const name = suffix ? entry.name.slice(0, -suffix.length) : entry.name;
		const parsed = id.safeParse(name);
		if (!parsed.success) throw new Error(`Invalid .space definition name at ${join(path, entry.name)}: ${parsed.error.message}`);
		const key = parsed.data;
		return [key, await load(key, join(path, entry.name))] as const;
	})));
}

export function requireDefinition<T>(definitions: Map<string, T>, key: string, kind: string): T {
	const definition = definitions.get(key);
	if (!definition) throw new Error(`Unknown .space ${kind}: ${key}`);
	return definition;
}

export function isDelegationTool(tool: SpaceTool) {
	return tool.kind === 'builtin' && tool.handler === 'delegate';
}

export function toolsForAgent(space: Space, agent: SpaceAgent) {
	return [...new Set(agent.tools)]
		.map((id) => requireDefinition(space.tools, id, 'tool'))
		.filter((tool) => isDelegationTool(tool) === (agent.id === space.manager));
}

export async function loadSpace(cwd: string, root = join(resolve(cwd), '.space')): Promise<Space | null> {
	cwd = resolve(cwd);
	if (!await expectPath(root, 'directory', true)) return null;
	const { manager } = await parseFile(join(root, 'space.yaml'), (input) => manifest.parse(Bun.YAML.parse(input)));
	const [agents, commands, skills, tools] = await Promise.all([
		definitions(join(root, 'agents'), '.md', async (id, path) => ({ ...await markdown(path, agentMeta), id })),
		definitions(join(root, 'commands'), '.md', async (id, path) => ({ ...await markdown(path, commandMeta), id })),
		definitions(join(root, 'skills'), '', async (id, path) => {
			await expectPath(path, 'directory');
			const skill = await markdown(join(path, 'SKILL.md'), skillMeta);
			if (skill.name !== id) throw new Error(`Skill name must match its directory: ${path}`);
			return { ...skill, id };
		}),
		definitions(join(root, 'tools'), '', async (id, directory) => {
			if (isTaskTool(id)) throw new Error(`${directory}: ${id} is reserved by MAS`);
			await expectPath(directory, 'directory');
			const tool = await parseFile(join(directory, 'tool.json'), (input) => toolManifest.parse(JSON.parse(input)));
			if (tool.kind === 'module') await parseFile(join(directory, 'index.ts'), (source) => {
				if (!new Bun.Transpiler({ loader: 'ts' }).scan(source).exports.includes('default')) {
					throw new Error('Module tools need a default export');
				}
			});
			return { ...tool, id, directory };
		}),
	]);
	requireDefinition(agents, manager, `manager referenced by ${join(root, 'space.yaml')}`);
	for (const command of reservedCommands) {
		if (commands.has(command)) throw new Error(`${join(root, 'commands', `${command}.md`)}: /${command} is reserved by MAS`);
	}
	for (const agent of agents.values()) {
		const path = join(root, 'agents', `${agent.id}.md`);
		for (const id of agent.skills) requireDefinition(skills, id, `skill referenced by ${path}`);
		for (const id of agent.tools) {
			const tool = requireDefinition(tools, id, `tool referenced by ${path}`);
			if (isDelegationTool(tool) && agent.id !== manager) {
				throw new Error(`${path}: Only the .space manager may use delegation tool ${id}`);
			}
		}
	}
	for (const command of commands.values()) requireDefinition(agents, command.agent, `agent referenced by ${join(root, 'commands', `${command.id}.md`)}`);
	return { root, cwd, manager, agents, commands, skills, tools };
}
