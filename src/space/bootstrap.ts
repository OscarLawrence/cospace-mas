import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { expectPath, id, loadSpace, modelId, requireDefinition, text, toolInputs, type Space } from './loader';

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

export function createTool(cwd: string, { inputsJson, ...input }: z.output<typeof createToolInput>) {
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

export async function inspectSpace(cwd: string) {
	const space = await liveSpace(cwd);
	return {
		manager: space.manager,
		agents: [...space.agents.values()].map(({ id, description, model, skills, tools }) => ({ id, description, model, skills, tools })),
		skills: [...space.skills.values()].map(({ id, description }) => ({ id, description })),
		commands: [...space.commands.values()].map(({ id, description, agent }) => ({ id, description, agent })),
		tools: [...space.tools.values()].map(({ id, description, kind }) => ({ id, description, kind })),
	};
}

async function liveSpace(cwd: string) {
	const space = await loadSpace(cwd);
	if (!space) throw new Error('No .space team in this workspace');
	return space;
}

function markdown(meta: object, body: string) {
	return `---\n${Bun.YAML.stringify(meta, null, 2).trimEnd()}\n---\n\n${body}\n`;
}

async function directory(space: Space, name: string) {
	const path = join(space.root, name);
	await mkdir(path, { recursive: true });
	await expectPath(path, 'directory');
	return path;
}

export async function createDefinition(cwd: string, input: z.input<typeof createInput>) {
	const value = createInput.parse(input);
	const { kind, id, description, body } = value;
	const space = await liveSpace(cwd);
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
		if (id === 'exit' || id === 'reload') throw new Error(`/${id} is reserved by MAS`);
		path = join(await directory(space, 'commands'), `${id}.md`);
		await writeFile(path, markdown({ description, agent }, body), { flag: 'wx' });
	} else {
		const assignee = kind === 'tool' && value.assignTo ? requireDefinition(space.agents, value.assignTo, 'agent') : undefined;
		if (kind === 'tool' && value.implementation === 'module') {
			const transpiler = new Bun.Transpiler({ loader: 'ts' });
			if (!transpiler.scan(body).exports.includes('default')) throw new Error('Module tools need a default function export');
		}
		const folder = join(await directory(space, `${kind}s`), id);
		await mkdir(folder);
		try {
			if (kind === 'skill') {
				path = join(folder, 'SKILL.md');
				await writeFile(path, markdown({ name: id, description }, body), { flag: 'wx' });
			} else {
				path = join(folder, 'tool.json');
				const kind = value.implementation ?? 'template';
				const manifest = { kind, description, inputs: value.inputs ?? {}, ...(kind === 'template' ? { template: body } : {}) };
				if (kind === 'module') await writeFile(join(folder, 'index.ts'), `${body}\n`, { flag: 'wx' });
				await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
				if (assignee) {
					await assignTool(cwd, assignee.id, id);
				}
			}
		} catch (error) {
			await rm(folder, { recursive: true, force: true });
			throw error;
		}
	}
	return { created: relative(space.cwd, path), ...(value.assignTo && kind === 'tool' && { assignedTo: value.assignTo }), reload: 'Type /reload in MAS chat to use the new definition.' };
}

// Serialize read/modify/write assignments from parallel MCP calls in this process.
let assignments = Promise.resolve();
function assignTool(cwd: string, agentId: string, toolId: string) {
	const result = assignments.then(async () => {
		const space = await liveSpace(cwd);
		const { id, body, model, ...meta } = requireDefinition(space.agents, agentId, 'agent');
		const folder = join(space.root, 'agents');
		const temp = join(folder, `.${id}-${crypto.randomUUID()}.tmp`);
		try {
			await writeFile(temp, markdown({ ...meta, ...(model && { model }), tools: [...new Set([...meta.tools, toolId])] }, body), { flag: 'wx' });
			await rename(temp, join(folder, `${id}.md`));
		} finally {
			await rm(temp, { force: true });
		}
	});
	assignments = result.catch(() => {});
	return result;
}
