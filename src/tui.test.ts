import { expect, test } from 'bun:test';
import { createTestRenderer } from '@opentui/core/testing';
import { chatEndpoint } from './chat-connection';
import { startServer } from './server';
import { mountChat } from './tui';

test('TUI streams a multiline turn and reconnects with the MAS session ID after cancellation', async () => {
	const tui = await createTestRenderer({ width: 100, height: 24, kittyKeyboard: true });
	const release = Promise.withResolvers<void>();
	const cancelled = Promise.withResolvers<void>();
	const connections: unknown[][] = [];
	const server = startServer({
		async ask() { throw new Error('Unexpected ask'); },
		async chat(stop, acp, sessionId, agentId, io) {
			if (!stop || !io) throw new Error('Missing chat arguments');
			connections.push([sessionId, acp, agentId]);
			const id = sessionId ?? 'saved-session';
			const question = await io.read(id);
			if (question === 'First\nsecond') {
				io.chunk('Streaming', true);
				await release.promise;
				io.chunk(' works!', false);
				io.end('', 'end_turn');
				if (await io.read(id) === 'Cancel this') {
					stop.signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
					io.chunk('Partial answer', true);
					await cancelled.promise;
				}
			}
			return { sessionId: id };
		},
	}, { port: 0 });
	const frame = async (content: string) => {
		for (let i = 0; i < 100; i++) {
			await tui.renderOnce();
			const text = tui.captureCharFrame();
			if (text.includes(content)) return text;
			await Bun.sleep(10);
		}
		throw new Error(`Expected frame to contain ${content}:\n${tui.captureCharFrame()}`);
	};
	const submit = async (text: string) => {
		await tui.mockInput.typeText(text);
		tui.mockInput.pressEnter();
	};
	try {
		const chat = mountChat(tui.renderer, chatEndpoint(server.url.href), { agentId: 'manager', acp: 'OpenCode' });
		await frame('Ready  ·  Session saved-session');
		await tui.mockInput.typeText('First');
		tui.mockInput.pressEnter({ shift: true });
		await submit('second');
		expect(await frame('Streaming')).toContain('Working…');
		expect(chat.send('Too early')).toBe('Wait for MAS to be ready.');
		release.resolve();
		await frame('Streaming works!');
		await frame('Ready  ·  Session saved-session');
		await submit('Cancel this');
		await frame('Partial answer');
		tui.mockInput.pressEscape();
		await frame('Offline · /reconnect to resume');
		await cancelled.promise;
		await submit('/reconnect');
		await frame('Ready  ·  Session saved-session');
		expect(connections).toEqual([[undefined, 'OpenCode', 'manager'], ['saved-session', 'OpenCode', 'manager']]);
		await submit('/new');
		const newChat = await frame('Ready  ·  Session saved-session');
		expect(newChat).not.toContain('Streaming works!');
		expect(connections.at(-1)).toEqual([undefined, 'OpenCode', 'manager']);
		await submit('/exit');
		await tui.renderer.closed;
	} finally {
		release.resolve();
		await tui.dispose();
		await server.stop(true);
	}
});
