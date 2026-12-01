import { expect, test } from 'bun:test';
import { chmod, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentPreset } from '../acp/agents';
import { runPrompt, withAgentSession } from '../acp/session';
import { MAS } from '../main';
import { requireDefinition } from '../space/loader';
import { currentRevision } from '../space/revisions';
import type { TaskBridge } from '../space/task-bridge';
import { prepareAgy } from './agy';

test('prepareAgy configures args, MCP servers, skill paths, and strict tool permissions', async () => {
	const cwd = await mkdtemp(join(tmpdir(), 'cospace-agy-test-'));
	const previousKb = process.env.MAS_KB_URL;
	try {
		await cp(join(import.meta.dir, '../../.space'), join(cwd, '.space'), { recursive: true });
		const space = (await currentRevision(cwd))!;
		const manager = requireDefinition(space.agents, space.manager, 'manager');
		const builder = requireDefinition(space.agents, 'builder', 'builder');

		delete process.env.MAS_KB_URL;
		const managerOptions = prepareAgy(space, manager);
		expect(managerOptions.args).toEqual(['--include-default-customizations=false']);
		expect(managerOptions.mcpServers?.map(({ name }) => name)).toEqual(['space']);
		const managerPrompt = (managerOptions.sessionMeta as { antigravity: { systemPrompt: { append: string } } }).antigravity.systemPrompt.append;
		expect(managerPrompt).toContain('You are the sole space manager');
		expect(managerPrompt).not.toContain('SKILL.md');

		// Manager only gets its assigned MCP tool (`delegate`), never native read/search/edit/execute.
		expect(managerOptions.allowToolCall!({ toolCallId: '1', name: 'space_delegate', kind: 'other' })).toBe(true);
		expect(managerOptions.allowToolCall!({ toolCallId: '2', name: 'delegate', kind: 'other' })).toBe(true);
		expect(managerOptions.allowToolCall!({ toolCallId: '3', title: 'delegate', kind: 'other' })).toBe(true);
		expect(managerOptions.allowToolCall!({ toolCallId: '4', title: 'delegate', kind: 'execute' })).toBe(false);
		expect(managerOptions.allowToolCall!({ toolCallId: '5', name: 'read_file', kind: 'read' })).toBe(false);
		expect(managerOptions.allowToolCall!({ toolCallId: '6', name: 'grep_search', kind: 'search' })).toBe(false);
		expect(managerOptions.allowToolCall!({ toolCallId: '7', name: 'write-file', kind: 'edit' })).toBe(false);

		// Specialist gets pinned skill references, read/search inspection, and assigned MCP tools only.
		process.env.MAS_KB_URL = 'http://127.0.0.1:4321';
		const bridge: TaskBridge = { url: 'http://127.0.0.1:9999', key: 'k', selected: true, delegation: false };
		const builderOptions = prepareAgy(space, builder, builder.model, bridge, cwd);
		const builderPrompt = (builderOptions.sessionMeta as { antigravity: { systemPrompt: { append: string } } }).antigravity.systemPrompt.append;
		expect(builderPrompt).toContain(join(space.root, 'skills', 'bun-conventions', 'SKILL.md'));
		expect(builderPrompt).toContain(join(space.root, 'skills', 'dogfood-loop', 'SKILL.md'));
		expect(builderPrompt).toContain('Use space_kb-home to orient');

		expect(builderOptions.allowToolCall!({ toolCallId: '10', name: 'view_file', kind: 'read' })).toBe(true);
		expect(builderOptions.allowToolCall!({ toolCallId: '11', name: 'grep_search', kind: 'search' })).toBe(true);
		expect(builderOptions.allowToolCall!({ toolCallId: '12', name: 'space_write-file', kind: 'edit' })).toBe(true);
		expect(builderOptions.allowToolCall!({ toolCallId: '13', name: 'run-command', kind: 'execute' })).toBe(true);
		expect(builderOptions.allowToolCall!({ toolCallId: '14', name: 'space_kb-get', kind: 'fetch' })).toBe(true);
		expect(builderOptions.allowToolCall!({ toolCallId: '15', name: 'task-knowledge-get', kind: 'other' })).toBe(true);
		expect(builderOptions.allowToolCall!({ toolCallId: '16', name: 'replace_file_content', kind: 'edit' })).toBe(false);
		expect(builderOptions.allowToolCall!({ toolCallId: '17', name: 'bash', kind: 'execute' })).toBe(false);
		expect(builderOptions.allowToolCall!({ toolCallId: '18', name: 'delete_file', kind: 'delete' })).toBe(false);
		expect(builderOptions.allowToolCall!({ toolCallId: '19', name: 'move_file', kind: 'move' })).toBe(false);
		expect(builderOptions.allowToolCall!({ toolCallId: '20', name: 'delegate', kind: 'other' })).toBe(false);

		// Pilot mode strips toolsForAgent from allowToolCall while keeping pilot task tools.
		const pilotBridge: TaskBridge = {
			url: 'http://127.0.0.1:9999',
			key: 'k',
			selected: true,
			delegation: false,
			pilot: { patch: true, review: false, approve: false, merge: false },
		};
		const pilotOptions = prepareAgy(space, builder, builder.model, pilotBridge, cwd);
		expect(pilotOptions.allowToolCall!({ toolCallId: '21', name: 'space_write-file', kind: 'edit' })).toBe(false);
		expect(pilotOptions.allowToolCall!({ toolCallId: '22', name: 'space_task-patch', kind: 'other' })).toBe(true);
	} finally {
		if (previousKb === undefined) delete process.env.MAS_KB_URL;
		else process.env.MAS_KB_URL = previousKb;
		await rm(cwd, { recursive: true, force: true });
	}
});

test('Antigravity ACP session forwards args, _meta, permission decisions, and skips unsupported setMode/setConfigOption', async () => {
	const cwd = await mkdtemp(join(tmpdir(), 'cospace-agy-acp-'));
	const fixture = join(cwd, 'agy-fixture.ts');
	const stub = join(cwd, 'agy');
	try {
		await cp(join(import.meta.dir, '../../.space'), join(cwd, '.space'), { recursive: true });
		await Bun.write(fixture, `
			import { PROTOCOL_VERSION } from ${JSON.stringify(import.meta.resolve('@agentclientprotocol/sdk'))};
			import { createInterface } from 'node:readline';

			const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
			let reqId = 0;
			const pending = new Map<number, (reply: any) => void>();
			let sessionMeta: unknown;
			let sessionId = 'agy-session-1';

			createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async (line) => {
				const msg = JSON.parse(line);
				if (msg.id !== undefined && !msg.method) {
					pending.get(msg.id)?.(msg.result);
					pending.delete(msg.id);
					return;
				}
				const { id, method, params } = msg;
				if (id === undefined) return;
				if (method === 'initialize') {
					send({
						id,
						result: {
							protocolVersion: PROTOCOL_VERSION,
							agentCapabilities: {
								loadSession: true,
								sessionCapabilities: { resume: {} },
								_meta: { antigravity: { systemPrompt: { append: true } } },
							},
						},
					});
				} else if (method === 'session/new' || method === 'session/resume') {
					sessionMeta = params._meta;
					send({ id, result: { sessionId: params.sessionId ?? sessionId } });
				} else if (method === 'session/set_mode' || method === 'session/set_config_option') {
					send({ id, error: { code: -32601, message: 'Unsupported method: ' + method } });
				} else if (method === 'session/prompt') {
					const askPermission = (toolCall: object, options: object[]) => new Promise((resolve) => {
						const permId = ++reqId;
						pending.set(permId, resolve);
						send({ id: permId, method: 'session/request_permission', params: { sessionId, toolCall, options } });
					});
					const allowOnce = await askPermission(
						{ toolCallId: 't1', name: 'space_delegate', kind: 'other' },
						[{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'once', name: 'Once', kind: 'allow_once' }],
					);
					const allowAlwaysFallback = await askPermission(
						{ toolCallId: 't2', name: 'delegate', kind: 'other' },
						[{ optionId: 'always-only', name: 'Always', kind: 'allow_always' }],
					);
					const denied = await askPermission(
						{ toolCallId: 't3', name: 'bash', kind: 'execute' },
						[{ optionId: 'once', name: 'Once', kind: 'allow_once' }],
					);
					send({
						method: 'session/update',
						params: {
							sessionId,
							update: {
								sessionUpdate: 'agent_message_chunk',
								content: {
									type: 'text',
									text: JSON.stringify({ argv: Bun.argv.slice(2), sessionMeta, allowOnce, allowAlwaysFallback, denied }),
								},
							},
						},
					});
					send({ id, result: { stopReason: 'end_turn' } });
				}
			});
		`);
		await Bun.write(stub, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} "$@"\n`);
		await chmod(stub, 0o755);

		const space = (await currentRevision(cwd))!;
		const manager = requireDefinition(space.agents, space.manager, 'manager');
		const harness: AgentPreset = { name: 'Antigravity', command: [stub, 'acp'] };
		const options = { ...prepareAgy(space, manager, 'google/gemini-2.5-pro'), modeId: 'ignored-mode', harness };

		const result = await withAgentSession(harness.command, new AbortController().signal, async (session) => {
			let text = '';
			await runPrompt(session, 'Test prompt', (update) => {
				if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') text += update.content.text;
			});
			return JSON.parse(text);
		}, cwd, undefined, options);

		expect(result.argv).toEqual(['acp', '--include-default-customizations=false']);
		expect(result.sessionMeta.antigravity.systemPrompt.append).toContain('You are the sole space manager');
		expect(result.allowOnce).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
		expect(result.allowAlwaysFallback).toEqual({ outcome: { outcome: 'selected', optionId: 'always-only' } });
		expect(result.denied).toEqual({ outcome: { outcome: 'cancelled' } });

		// Also verify MAS.ask routes to Antigravity harness cleanly.
		const mas = new MAS(cwd);
		mas.availableAcps = [harness];
		const askResult = await mas.ask('Hello team', undefined, null, 'Antigravity', undefined, { chunk() {}, end() {} });
		const parsedAsk = JSON.parse(askResult.response);
		expect(parsedAsk.argv).toEqual(['acp', '--include-default-customizations=false']);
		expect(parsedAsk.sessionMeta.antigravity.systemPrompt.append).toContain('You are the sole space manager');
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
