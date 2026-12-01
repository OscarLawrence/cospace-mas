import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { appendFile } from 'node:fs/promises';

let modeId = '';
let modelId: string | undefined;
let mcpServers: Array<{ name: string; command: string; args: string[]; env?: { name: string; value: string }[] }> = [];
let sessionId = 'test-session';
const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const update = (update: object) => send({ method: 'session/update', params: { sessionId, update } });
const chunk = (text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

async function mcpRequest(method: string, params?: object) {
	const server = mcpServers.find(({ name }) => name === 'space')!;
	const child = Bun.spawn([server.command, ...server.args], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
		env: { ...process.env, ...Object.fromEntries(server.env?.map(({ name, value }) => [name, value]) ?? []) },
	});
	const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
	const output = createInterface({ input: Readable.from(child.stdout), crlfDelay: Infinity });
	try {
		send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'acp-fixture', version: '1' } } });
		for await (const line of output) {
			const reply = JSON.parse(line);
			if (reply.id === 1) {
				send({ method: 'notifications/initialized' });
				send({ id: 2, method, params });
			} else if (reply.id === 2) return reply.result ?? reply.error;
		}
		return { isError: true, error: 'MCP process exited' };
	} finally {
		output.close();
		child.kill();
		await child.exited;
	}
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) continue;
	let result: object = {};
	switch (method) {
		case 'initialize': result = { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }; break;
		case 'session/new':
			if (process.env.MAS_FIXTURE_TASKS) sessionId = `test-${crypto.randomUUID()}`;
			mcpServers = params.mcpServers;
			result = { sessionId };
			break;
		case 'session/load':
			sessionId = params.sessionId;
			mcpServers = params.mcpServers;
			result = { sessionId };
			break;
		case 'session/set_mode': modeId = params.modeId; break;
		case 'session/set_config_option': modelId = params.value; result = { configOptions: [] }; break;
		case 'session/prompt': {
			const prompt: string = params.prompt[0].text;
			if (prompt === 'Wait without replying') process.on('SIGTERM', () => {});
			if (process.env.MAS_FIXTURE_LOG) await appendFile(process.env.MAS_FIXTURE_LOG, `${JSON.stringify({ prompt, modelId, modeId })}\n`);
			const primary = modelId === 'openai/gpt-5.6-terra';
			if (prompt === 'Wait without replying') {
				await new Promise(() => {});
			}
			if (primary && prompt === 'Delegate to builder: Recover delegated task') {
				while (!await Bun.file('release-attempt').exists()) await Bun.sleep(5);
			}
			if (prompt === 'Hit the provider limit' || prompt === 'Fail every model' || (primary && (
				['Recover', 'Reply then fail', 'Tool then fail', 'Delegate to builder: Recover delegated task', 'Recover delegated task'].includes(prompt)
			))) {
				if (prompt === 'Reply then fail') chunk('Partial answer');
				if (prompt === 'Tool then fail') update({ sessionUpdate: 'tool_call', toolCallId: 'write', title: 'Write', status: 'in_progress' });
				send({ id, error: { code: -32603, message: 'You have reached your free usage limit', data: { service: 'session', errorName: 'APIError' } } });
				continue;
			}
			let delegation;
			const request = prompt.startsWith('Active task snapshot') ? prompt.split('\n\nRequest:\n').at(-1)! : prompt;
			if (request.startsWith('Delegate to builder: ')) {
				update({ sessionUpdate: 'tool_call', toolCallId: 'delegate', title: 'space_delegate', status: 'pending' });
				delegation = await mcpRequest('tools/call', { name: 'delegate', arguments: { agentId: 'builder', task: request.slice('Delegate to builder: '.length) } });
				update({ sessionUpdate: 'tool_call_update', toolCallId: 'delegate', status: delegation.isError ? 'failed' : 'completed',
					content: [{ type: 'content', content: { type: 'text', text: delegation.content.map(({ text }: { text: string }) => text).join('\n\n') } }],
				});
			}
			const profile = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}').agent?.[modeId];
			const taskTools = process.env.MAS_FIXTURE_TASKS && mcpServers.length ? await mcpRequest('tools/list') : undefined;
			const page = process.env.MAS_FIXTURE_TASKS && request === 'Read task page'
				? await mcpRequest('tools/call', { name: 'task-knowledge-get', arguments: { slug: 'notes' } }) : undefined;
			let taskEdit;
			if (process.env.MAS_FIXTURE_TASKS && request === 'Edit and commit task') {
				const call = (name: string, args: object) => mcpRequest('tools/call', { name, arguments: args });
				const outside = await call('write-file', { path: '../outside-task.txt', content: 'must not write' });
				const write = await call('write-file', { path: 'task.txt', content: 'task change\n' });
				const commit = await call('run-command', { command: [
					'test -z "${MAS_TASK_TOKEN+x}${MAS_TASK_URL+x}${MAS_TASK_BRIDGE+x}"',
					'git add -- task.txt',
					'git -c user.name=Fixture -c user.email=fixture@example.test commit -m "Task change"',
				].join(' && ') });
				taskEdit = { outside, write, commit };
			}
			const leakedCredentials = process.env.MAS_FIXTURE_TASKS ? Boolean(process.env.MAS_TASK_URL || process.env.MAS_TASK_TOKEN || mcpServers.some(server => server.env?.some(({ name }) => name === 'MAS_TASK_TOKEN' || name === 'MAS_TASK_URL'))) : undefined;
			chunk(JSON.stringify({ modeId, modelId, profileModel: profile?.model, mcpServers: mcpServers.map(({ name }) => name), prompt, delegation, instructions: profile?.prompt, permission: profile?.permission, taskTools, page, taskEdit, leakedCredentials, cwd: process.cwd() }));
			result = { stopReason: 'end_turn' };
			break;
		}
	}
	send({ id, result });
}
