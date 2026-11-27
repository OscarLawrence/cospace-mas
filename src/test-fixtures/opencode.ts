import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

let modeId = '';
let modelId: string | undefined;
let mcpServers: Array<{ name: string; command: string; args: string[] }> = [];
const sessionId = 'test-session';
const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

async function delegate(task: string) {
	const server = mcpServers.find(({ name }) => name === 'space')!;
	const child = Bun.spawn([server.command, ...server.args], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
	const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
	const output = createInterface({ input: Readable.from(child.stdout), crlfDelay: Infinity });
	try {
		send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'acp-fixture', version: '1' } } });
		for await (const line of output) {
			const reply = JSON.parse(line);
			if (reply.id === 1) {
				send({ method: 'notifications/initialized' });
				send({ id: 2, method: 'tools/call', params: { name: 'delegate', arguments: { agentId: 'builder', task } } });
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
		case 'session/load':
			mcpServers = params.mcpServers;
			result = { sessionId };
			break;
		case 'session/set_mode': modeId = params.modeId; break;
		case 'session/set_config_option': modelId = params.value; result = { configOptions: [] }; break;
		case 'session/prompt': {
			const prompt: string = params.prompt[0].text;
			const delegation = prompt.startsWith('Delegate to builder: ') ? await delegate(prompt.slice('Delegate to builder: '.length)) : undefined;
			const profile = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}').agent?.[modeId];
			send({ method: 'session/update', params: { sessionId, update: {
				sessionUpdate: 'agent_message_chunk',
				content: { type: 'text', text: JSON.stringify({ modeId, modelId, profileModel: profile?.model, mcpServers: mcpServers.map(({ name }) => name), prompt, delegation, instructions: profile?.prompt }) },
			} } });
			result = { stopReason: 'end_turn' };
			break;
		}
	}
	send({ id, result });
}
