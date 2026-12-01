import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { isTaskTool, reservedCommands } from './task-contract';
import { exchangeDraft, withDraftLock } from './draft-fs';
import { expectPath, id, isDelegationTool, modelId, requireDefinition, text, toolInputs, toolsForAgent, type Space, type SpaceAgent } from './loader';
import { copyRegularTree, validateDraft, withDraftStage } from './revisions';

export const createInput = z.strictObject({
	kind: z.enum(['agent', 'skill', 'command', 'tool']),
	id,
	description: text,
	model: modelId.optional().describe('Model for a new agent, as provider/model.'),
	body: text.describe('Markdown for an agent, skill or command; template or TypeScript source for a tool.'),
	skills: z.array(id).optional().describe('Skills assigned to a new agent.'),
	tools: z.array(id).optional().describe('Tools assigned to a new agent.'),
	agent: id.optional().describe('Target agent for a new command.'),
	implementation: z.enum(['template', 'module']).optional().describe('Tool implementation; defaults to template.'),
	inputs: toolInputs.optional().describe('Named string arguments for a new tool.'),
	assignTo: id.optional().describe('Existing agent to give the new tool to.'),
});

export const createToolInput = z.strictObject({
	id,
	description: text,
	implementation: z.enum(['template', 'module']),
	body: text.describe('Template text or TypeScript source with a default function export.'),
	inputsJson: z.string().optional().describe('JSON object of string arguments, e.g. {"title":{"description":"Raw title"}}. Omit for no arguments.'),
	assignTo: id.optional().describe('Existing agent to give the new tool to. Omit to leave it unassigned.'),
});

export const updateAgentInput = z.strictObject({
	agentId: id,
	description: text.optional(),
	body: text.optional(),
	model: modelId.nullable().optional().describe('Set a model, or pass null to clear it.'),
	skills: z.array(id).optional().describe('Replace the agent’s skill list.'),
	tools: z.array(id).optional().describe('Replace the agent’s tool list.'),
});

export const assignToolInput = z.strictObject({ agentId: id, toolId: id });

export function createTool(cwd: string, { inputsJson, ...input }: z.output<typeof createToolInput>) {
	if (isTaskTool(input.id)) throw new Error(`${input.id} is reserved by MAS`);
	let parsed: unknown = {};
	if (inputsJson !== undefined) {
		try {
			parsed = JSON.parse(inputsJson);
		} catch (cause) {
			throw new Error('inputsJson must be a valid JSON object of named input definitions', { cause });
		}
	}
	const inputs = toolInputs.parse(parsed);
	return createDefinition(cwd, { ...input, kind: 'tool', inputs });
}

export function inspectSpace(space: Space) {
	return {
		manager: space.manager,
		agents: [...space.agents.values()].map((agent) => ({
			id: agent.id, description: agent.description, model: agent.model,
			skills: agent.id === space.manager ? [] : agent.skills,
			tools: toolsForAgent(space, agent).map(({ id }) => id),
		})),
		skills: [...space.skills.values()].map(({ id, description }) => ({ id, description })),
		commands: [...space.commands.values()].map(({ id, description, agent }) => ({ id, description, agent })),
		tools: [...space.tools.values()].map(({ id, description, kind }) => ({ id, description, kind })),
	};
}

function markdown(meta: object, body: string) {
	return `---\n${Bun.YAML.stringify(meta, null, 2).trimEnd()}\n---\n\n${body}\n`;
}

const reload = 'Type /reload in MAS chat to use the updated draft.';

async function editDraft<T>(cwd: string, edit: (space: Space) => Promise<T>) {
	const draft = join(resolve(cwd), '.space');
	return withDraftStage(cwd, (stage) => withDraftLock(dirname(stage), async () => {
		await expectPath(draft, 'directory');
		const candidate = join(stage, '.space');
		await copyRegularTree(draft, candidate);
		const result = await edit(await validateDraft(cwd, candidate));
		await validateDraft(cwd, candidate);
		exchangeDraft(draft, candidate);
		return { ...result, reload };
	}));
}

function writeAgent(space: Space, { id, body, model, ...meta }: Omit<SpaceAgent, 'model'> & { model?: string | null }) {
	return writeFile(join(space.root, 'agents', `${id}.md`), markdown({ ...meta, ...(model && { model }) }, body));
}

function addTool(space: Space, agent: SpaceAgent, toolId: string) {
	checkManagerTools(space, agent.id, [toolId]);
	return writeAgent(space, { ...agent, tools: [...new Set([...agent.tools, toolId])] });
}

function checkManagerTools(space: Space, agentId: string, toolIds: string[]) {
	if (agentId === space.manager && toolIds.some((id) => {
		const tool = space.tools.get(id);
		return !tool || !isDelegationTool(tool);
	})) throw new Error('The .space manager can only use delegation tools');
}

export function updateAgent(cwd: string, input: z.input<typeof updateAgentInput>) {
	const { agentId, ...changes } = updateAgentInput.parse(input);
	return editDraft(cwd, async (space) => {
		const agent = requireDefinition(space.agents, agentId, 'agent');
		if (changes.tools) checkManagerTools(space, agentId, changes.tools);
		await writeAgent(space, { ...agent, ...changes });
		return { updated: `.space/agents/${agentId}.md` };
	});
}

export function assignTool(cwd: string, input: z.input<typeof assignToolInput>) {
	const { agentId, toolId } = assignToolInput.parse(input);
	return editDraft(cwd, async (space) => {
		requireDefinition(space.tools, toolId, 'tool');
		await addTool(space, requireDefinition(space.agents, agentId, 'agent'), toolId);
		return { assignedTo: agentId, toolId };
	});
}

async function directory(space: Space, name: string) {
	const path = join(space.root, name);
	await mkdir(path, { recursive: true });
	await expectPath(path, 'directory');
	return path;
}

export function createDefinition(cwd: string, input: z.input<typeof createInput>) {
	const value = createInput.parse(input);
	return editDraft(cwd, (space) => createInDraft(space, value));
}

async function createInDraft(space: Space, value: z.output<typeof createInput>) {
	const { kind, id, description, body } = value;
	let path: string;
	if (kind === 'agent') {
		const { skills = [], tools = [] } = value;
		for (const skill of skills) requireDefinition(space.skills, skill, 'skill');
		for (const tool of tools) requireDefinition(space.tools, tool, 'tool');
		path = join(await directory(space, 'agents'), `${id}.md`);
		await writeFile(path, markdown({ description, ...(value.model && { model: value.model }), skills, tools }, body), { flag: 'wx' });
	} else if (kind === 'command') {
		const agent = value.agent ?? space.manager;
		requireDefinition(space.agents, agent, 'agent');
		if (reservedCommands.includes(id)) throw new Error(`/${id} is reserved by MAS`);
		path = join(await directory(space, 'commands'), `${id}.md`);
		await writeFile(path, markdown({ description, agent }, body), { flag: 'wx' });
	} else {
		const assignee = kind === 'tool' && value.assignTo ? requireDefinition(space.agents, value.assignTo, 'agent') : undefined;
		const folder = join(await directory(space, `${kind}s`), id);
		await mkdir(folder);
		if (kind === 'skill') {
			path = join(folder, 'SKILL.md');
			await writeFile(path, markdown({ name: id, description }, body), { flag: 'wx' });
		} else {
			path = join(folder, 'tool.json');
			const kind = value.implementation ?? 'template';
			const manifest = { kind, description, inputs: value.inputs ?? {}, ...(kind === 'template' ? { template: body } : {}) };
			if (kind === 'module') await writeFile(join(folder, 'index.ts'), `${body}\n`, { flag: 'wx' });
			await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
			if (assignee) await addTool(space, assignee, id);
		}
	}
	return { created: join('.space', relative(space.root, path)), ...(value.assignTo && kind === 'tool' && { assignedTo: value.assignTo }) };
}
