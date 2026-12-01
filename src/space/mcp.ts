import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { MAS } from '../main';
import { kbSlug, kbTools, kbUrl, readKb } from './kb';
import { delegationStatusPrefix, failureMessage } from '../turn';
import { assignTool, assignToolInput, createDefinition, createInput, createTool, createToolInput, inspectSpace, updateAgent, updateAgentInput } from './bootstrap';
import { requireDefinition, toolsForAgent, type SpaceAgent } from './loader';
import { loadModelPolicy, modelAccess } from './model-routing';
import { currentRevision, readRevision, type SpaceRevision } from './revisions';
import { availableTaskTools, callTaskBridge, delegationInput, taskBridgeSchema, type TaskBridge } from './task-bridge';
import { taskDescriptions, taskSchemas } from './tasks';

export function spaceMcpServer(space: SpaceRevision, agent: SpaceAgent, shutdown?: AbortSignal, bridge?: TaskBridge, workdir = space.cwd) {
	const server = new McpServer({ name: 'space', version: '1.0.0' }, { capabilities: { tools: {} } });
	const reply = (value: unknown) => ({
		content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '' }],
	});
	const toolSignal = (signal: AbortSignal) => shutdown ? AbortSignal.any([signal, shutdown]) : signal;
	if (bridge) for (const name of availableTaskTools(agent.id === space.manager, bridge)) {
		server.registerTool(name, { description: taskDescriptions[name], inputSchema: taskSchemas[name] }, async (input: unknown, ctx: { mcpReq: { signal: AbortSignal } }) => {
			try { return reply(await callTaskBridge(bridge, name, input, toolSignal(ctx.mcpReq.signal))); }
			catch (error) { return { ...reply(failureMessage(error)), isError: true }; }
		});
	}
	if (kbUrl()) {
		server.registerTool('kb-home', { description: 'Open the home page of this space’s knowledge base.', inputSchema: z.strictObject({}) },
			async (_input, ctx) => reply(await readKb('/pages/home', ctx.mcpReq.signal)));
		server.registerTool('kb-get', { description: 'Open a page by slug in this space’s knowledge base.', inputSchema: z.strictObject({ slug: kbSlug }) },
			async ({ slug }, ctx) => reply(await readKb(`/pages/${slug}`, ctx.mcpReq.signal)));
		server.registerTool('kb-search', { description: 'Search this space’s documentation and decisions.', inputSchema: z.strictObject({ query: z.string().max(200) }) },
			async ({ query }, ctx) => reply(await readKb(`/search?${new URLSearchParams({ q: query })}`, ctx.mcpReq.signal)));
	}
	for (const tool of bridge?.pilot || agent.taskRole === 'pilot-specialist' ? [] : toolsForAgent(space, agent)) {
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
				server.registerTool(id, { description, inputSchema: delegationInput }, async ({ agentId, task, route }, ctx) => {
					const signal = toolSignal(ctx.mcpReq.signal);
					const modelEvents: { type: 'info' | 'error'; message: string }[] = [];
					const delegationReply = (value: unknown) => ({ content: [
						// OpenCode joins these blocks, then may truncate long tool output.
						...(modelEvents.length ? reply(`${delegationStatusPrefix}${JSON.stringify(modelEvents)}`).content : []),
						...reply(value).content,
					] });
					try {
						if (bridge?.delegation) {
							const remote = await callTaskBridge(bridge, 'delegate', { agentId, task, route }, signal) as {
								result?: unknown; info: string[]; error?: string;
							};
							modelEvents.push(...remote.info.map(message => ({ type: 'info' as const, message })));
							if (remote.error) throw new Error(remote.error);
							return delegationReply(remote.result);
						}
						const result = await new MAS(space.cwd, space).delegate(agentId, task, route, signal, {
							chunk() {}, end() {}, info: (message) => modelEvents.push({ type: 'info', message }),
						});
						return delegationReply(result);
					} catch (error) {
						signal.throwIfAborted();
						const message = failureMessage(error);
						modelEvents.push({ type: 'error', message });
						return { ...delegationReply({ agentId, error: message }), isError: true };
					}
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
			return reply(await run(input, { cwd: workdir }));
		});
	}
	return server;
}

if (import.meta.main) {
	// This process runs trusted workspace tools, not host API requests. Scrub
	// ambient credentials even if the stdio entrypoint was launched directly.
	delete process.env.MAS_TASK_TOKEN;
	delete process.env.MAS_TASK_AGENT_TOKEN;
	delete process.env.MAS_TASK_URL;
	const bridgeConfig = process.env.MAS_TASK_BRIDGE;
	delete process.env.MAS_TASK_BRIDGE;
	const [cwd, agentId, revision, workdir] = Bun.argv.slice(2);
	if (!cwd || !agentId) throw new Error('Usage: bun src/space/mcp.ts <workspace> <agent-id> [revision]');
	const space = revision === undefined ? await currentRevision(cwd) : await readRevision(cwd, revision);
	if (!space) throw new Error(`No .space team in ${cwd}`);
	const agent = requireDefinition(space.agents, agentId, 'agent');
	const shutdown = new AbortController();
	const bridge = bridgeConfig ? taskBridgeSchema.parse(JSON.parse(bridgeConfig)) : undefined;
	if (workdir) process.chdir(workdir);
	const server = serveStdio(() => spaceMcpServer(space, agent, shutdown.signal, bridge, workdir));
	const close = () => {
		shutdown.abort();
		void server.close();
	};
	process.stdin.once('end', close);
	process.once('SIGTERM', close);
}
