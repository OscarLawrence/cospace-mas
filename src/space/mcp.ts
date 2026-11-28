import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { MAS } from '../main';
import { kbSlug, kbTools, kbUrl, readKb } from './kb';
import { assignTool, assignToolInput, createDefinition, createInput, createTool, createToolInput, inspectSpace, updateAgent, updateAgentInput } from './bootstrap';
import { id as definitionId, requireDefinition, text, toolsForAgent, type SpaceAgent } from './loader';
import { loadModelPolicy, modelAccess } from './model-routing';
import { currentRevision, readRevision, type SpaceRevision } from './revisions';

export function spaceMcpServer(space: SpaceRevision, agent: SpaceAgent, shutdown?: AbortSignal) {
	const server = new McpServer({ name: 'space', version: '1.0.0' }, { capabilities: { tools: {} } });
	const reply = (value: unknown) => ({
		content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '' }],
	});
	if (kbUrl()) {
		server.registerTool('kb-home', { description: 'Open the home page of this space’s knowledge base.', inputSchema: z.strictObject({}) },
			async (_input, ctx) => reply(await readKb('/pages/home', ctx.mcpReq.signal)));
		server.registerTool('kb-get', { description: 'Open a page by slug in this space’s knowledge base.', inputSchema: z.strictObject({ slug: kbSlug }) },
			async ({ slug }, ctx) => reply(await readKb(`/pages/${slug}`, ctx.mcpReq.signal)));
		server.registerTool('kb-search', { description: 'Search this space’s documentation and decisions.', inputSchema: z.strictObject({ query: z.string().max(200) }) },
			async ({ query }, ctx) => reply(await readKb(`/search?${new URLSearchParams({ q: query })}`, ctx.mcpReq.signal)));
	}
	for (const tool of toolsForAgent(space, agent)) {
		const { id, description } = tool;
		if (kbUrl() && kbTools.some(name => name === id)) continue;
		if (tool.kind === 'builtin') {
			if (tool.handler === 'inspect') {
				server.registerTool(id, { description, inputSchema: z.object({}) }, () => reply(inspectSpace(space)));
			} else if (tool.handler === 'create-tool') {
				server.registerTool(id, { description, inputSchema: createToolInput }, async (input) => reply(await createTool(space.cwd, input)));
			} else if (tool.handler === 'update-agent') {
				server.registerTool(id, { description, inputSchema: updateAgentInput }, async (input) => reply(await updateAgent(space.cwd, input)));
			} else if (tool.handler === 'assign-tool') {
				server.registerTool(id, { description, inputSchema: assignToolInput }, async (input) => reply(await assignTool(space.cwd, input)));
			} else if (tool.handler === 'model-access') {
				server.registerTool(id, { description, inputSchema: z.object({}) }, async (_input, ctx) =>
					reply(await modelAccess(await loadModelPolicy(), ctx.mcpReq.signal)));
			} else if (tool.handler === 'delegate') {
				const inputSchema = z.strictObject({ agentId: definitionId, task: text,
					route: definitionId.optional().describe('Approved one-run model route alias, or auto if enabled. Omit to use the agent default.'),
				});
				server.registerTool(id, { description, inputSchema }, async ({ agentId, task, route }, ctx) => {
					const signals = [ctx.mcpReq.signal, AbortSignal.timeout(90_000)];
					if (shutdown) signals.push(shutdown);
					return reply(await new MAS(space.cwd, space).delegate(agentId, task, route, AbortSignal.any(signals)));
				});
			} else {
				server.registerTool(id, { description, inputSchema: createInput }, async (input) => reply(await createDefinition(space.cwd, input)));
			}
			continue;
		}
		const inputSchema = z.strictObject(Object.fromEntries(Object.entries(tool.inputs).map(([name, field]) => {
			const schema = z.string().describe(field.description);
			return [name, field.required ? schema : schema.optional()];
		})));
		server.registerTool(id, { description, inputSchema }, async (input) => {
			if (tool.kind === 'template') {
				return reply(tool.template.replace(/\{\{([a-z][a-z0-9-]*)\}\}/g, (_, name: string) =>
					Object.hasOwn(input, name) ? input[name] ?? '' : ''));
			}
			const { default: run } = await import(pathToFileURL(join(tool.directory, 'index.ts')).href);
			if (typeof run !== 'function') throw new Error(`Tool ${id} must export a default function`);
			return reply(await run(input, { cwd: space.cwd }));
		});
	}
	return server;
}

if (import.meta.main) {
	const [cwd, agentId, revision] = Bun.argv.slice(2);
	if (!cwd || !agentId) throw new Error('Usage: bun src/space/mcp.ts <workspace> <agent-id> [revision]');
	const space = revision === undefined ? await currentRevision(cwd) : await readRevision(cwd, revision);
	if (!space) throw new Error(`No .space team in ${cwd}`);
	const agent = requireDefinition(space.agents, agentId, 'agent');
	const shutdown = new AbortController();
	const server = serveStdio(() => spaceMcpServer(space, agent, shutdown.signal));
	const close = () => {
		shutdown.abort();
		void server.close();
	};
	process.stdin.once('end', close);
	process.once('SIGTERM', close);
}
