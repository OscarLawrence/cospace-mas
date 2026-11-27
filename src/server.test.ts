import { expect, test } from 'bun:test';
import { startServer } from './server';

test('REST ask validates input and returns only the response and session ID', async () => {
	let calls = 0;
	const server = startServer({
		async ask(question, _stop, sessionId, acp, agentId) {
			calls++;
			expect([question, sessionId, acp, agentId]).toEqual(['Hello', 'saved', 'OpenCode', 'manager']);
			return { response: 'Hello back', sessionId: 'saved', session: null };
		},
		async chat() { throw new Error('Unexpected chat'); },
	}, { port: 0 });
	const ask = (body: unknown, origin?: string) => fetch(new URL('/ask', server.url), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...(origin && { origin }) },
		body: JSON.stringify(body),
	});
	try {
		expect((await ask({ question: ' ' })).status).toBe(400);
		expect((await ask({ question: 'Hello' }, 'https://example.org')).status).toBe(403);
		const response = await ask({ question: 'Hello', sessionId: 'saved', acp: 'OpenCode', agentId: 'manager' });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ response: 'Hello back', sessionId: 'saved' });
		expect(calls).toBe(1);
	} finally {
		await server.stop(true);
	}
});

test('WebSocket chat streams turns and releases a waiting chat on disconnect', async () => {
	const finished = Promise.withResolvers<boolean>();
	const server = startServer({
		async ask() { throw new Error('Unexpected ask'); },
		async chat(stop, _acp, sessionId, _agentId, io) {
			if (!stop || !sessionId || !io) throw new Error('Missing chat arguments');
			const question = await io.read(sessionId);
			io.chunk(`Echo: ${question}`, true);
			io.end('', 'end_turn');
			const next = await io.read(sessionId);
			finished.resolve(stop.signal.aborted && next === null);
			return { sessionId };
		},
	}, { port: 0 });
	const url = new URL('/chat?sessionId=saved', server.url);
	url.protocol = 'ws:';
	const socket = new WebSocket(url);
	try {
		const events: unknown[] = [];
		await new Promise<void>((resolve, reject) => {
			socket.onerror = () => reject(new Error('WebSocket failed'));
			socket.onclose = () => resolve();
			socket.onmessage = ({ data }) => {
				const event = JSON.parse(data);
				events.push(event);
				if (event.type === 'ready') {
					if (events.length === 1) socket.send(JSON.stringify({ question: 'Hello' }));
					else socket.close();
				}
			};
		});
		expect(events).toEqual([
			{ type: 'ready', sessionId: 'saved' },
			{ type: 'chunk', text: 'Echo: Hello' },
			{ type: 'done', stopReason: 'end_turn' },
			{ type: 'ready', sessionId: 'saved' },
		]);
		expect(await finished.promise).toBe(true);
	} finally {
		await server.stop(true);
	}
});
