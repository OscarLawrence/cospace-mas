import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { createInterface } from 'node:readline';

let modeId = '';
let mcpServers: string[] = [];
const sessionId = 'test-session';
const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) continue;
	let result: object = {};
	switch (method) {
		case 'initialize': result = { protocolVersion: PROTOCOL_VERSION }; break;
		case 'session/new':
			mcpServers = params.mcpServers.map((server: { name: string }) => server.name);
			result = { sessionId };
			break;
		case 'session/set_mode': modeId = params.modeId; break;
		case 'session/prompt':
			send({ method: 'session/update', params: { sessionId, update: {
				sessionUpdate: 'agent_message_chunk',
				content: { type: 'text', text: JSON.stringify({ modeId, mcpServers, prompt: params.prompt[0].text }) },
			} } });
			result = { stopReason: 'end_turn' };
			break;
	}
	send({ id, result });
}
