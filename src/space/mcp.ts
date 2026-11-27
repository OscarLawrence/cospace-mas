import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { MAS } from '../main';
import { createDefinition, createInput, createTool, createToolInput, inspectSpace } from './bootstrap';
import { id as agentId, loadSpace, requireDefinition, text, type Space, type SpaceAgent } from './loader';

export function spaceMcpServer(space: Space, agent: SpaceAgent, shutdown?: AbortSignal) {
	const server = new McpServer({ name: 'space', version: '1.0.0' }, { capabilities: { tools: {} } });
	const reply = (value: unknown) => ({
		content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '' }],
	});
	for (const id of new Set(agent.tools)) {
		const tool = requireDefinition(space.tools, id, 'tool');
		const { description } = tool;
		if (tool.kind === 'builtin') {
			if (tool.handler === 'inspect') {
				server.registerTool(id, { description, inputSchema: z.object({}) }, async () => reply(await inspectSpace(space.cwd)));
			} else if (tool.handler === 'create-tool') {
				server.registerTool(id, { description, inputSchema: createToolInput }, async (input) => reply(await createTool(space.cwd, input)));
			} else if (tool.handler === 'delegate') {
				if (agent.id !== space.manager) continue;
				const inputSchema = z.strictObject({ agentId, task: text });
				server.registerTool(id, { description, inputSchema }, async ({ agentId, task }, ctx) => {
					if (agentId === space.manager) throw new Error('Delegate to a specialist, not the manager');
					requireDefinition(space.agents, agentId, 'specialist');
					const signals = [ctx.mcpReq.signal, AbortSignal.timeout(90_000)];
					if (shutdown) signals.push(shutdown);
					let stopReason: string | undefined;
					const { response } = await new MAS(space.cwd).ask(task, AbortSignal.any(signals), null, 'OpenCode', agentId, {
						chunk() {},
					end(_response, reason) { stopReason = reason; },
					});
					return reply({ agentId, response, stopReason });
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
	const [cwd, agentId] = Bun.argv.slice(2);
	if (!cwd || !agentId) throw new Error('Usage: bun src/space/mcp.ts <workspace> <agent-id>');
	const space = await loadSpace(cwd);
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
