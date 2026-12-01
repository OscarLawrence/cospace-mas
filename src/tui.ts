import { parseArgs } from 'node:util';
import {
	BoxRenderable,
	ScrollBoxRenderable,
	TextRenderable,
	TextareaRenderable,
	createCliRenderer,
	type CliRenderer,
} from '@opentui/core';
import { ChatConnection, chatEndpoint, type ChatOptions, type ChatState } from './chat-connection';

const colors = {
	background: '#111827', panel: '#1f2937', accent: '#67e8f9',
	text: '#e5e7eb', muted: '#9ca3af', error: '#fda4af',
};
const stateLabels: Record<ChatState, string> = {
	disconnected: 'Offline · /reconnect to resume',
	connecting: 'Starting MAS session…',
	ready: 'Ready',
	working: 'Working…',
	disconnecting: 'Closing connection…',
};
const commands = '/help · /auth · /new · /reconnect · /session · /exit';

type Login = (signal: AbortSignal) => Promise<number>;

export function mountChat(renderer: CliRenderer, endpoint: URL, options: ChatOptions, login?: Login) {
	const layout = new BoxRenderable(renderer, {
		width: '100%', height: '100%', flexDirection: 'column', paddingX: 1, backgroundColor: colors.background,
	});
	const header = new TextRenderable(renderer, { content: ` CoSpace MAS  ·  ${endpoint.host}`, height: 1, flexShrink: 0, fg: colors.accent, bg: colors.panel });
	const status = new TextRenderable(renderer, { height: 1, flexShrink: 0, fg: colors.muted });
	const transcript = new ScrollBoxRenderable(renderer, {
		flexGrow: 1, minHeight: 0, stickyScroll: true, stickyStart: 'bottom', scrollX: false,
		contentOptions: { flexDirection: 'column', paddingX: 1 },
	});
	const composer = new BoxRenderable(renderer, {
		height: 5, flexShrink: 0, border: true, borderColor: colors.accent, title: ' Message ', backgroundColor: colors.panel,
	});
	const input = new TextareaRenderable(renderer, {
		width: '100%', height: '100%', placeholder: 'Ask your team or type /help', placeholderColor: colors.muted,
		textColor: colors.text, focusedBackgroundColor: colors.panel, wrapMode: 'word',
		keyBindings: [{ name: 'return', action: 'submit' }, { name: 'return', shift: true, action: 'newline' }, { name: 'return', meta: true, action: 'newline' }],
	});
	const footer = new TextRenderable(renderer, {
		content: ' Enter send · Shift/Alt+Enter newline · PgUp/PgDn scroll · Esc cancel · Ctrl+C quit',
		height: 1, flexShrink: 0, fg: colors.muted,
	});
	composer.add(input);
	for (const part of [header, status, transcript, composer, footer]) layout.add(part);
	renderer.root.add(layout);

	function append(content: string, fg = colors.text) {
		const entry = new TextRenderable(renderer, { content, fg, wrapMode: 'word', flexShrink: 0, marginBottom: 1 });
		transcript.add(entry);
		return entry;
	}

	let reply: TextRenderable | undefined;
	let replyText = '';
	const chat = new ChatConnection(endpoint, options, (event) => {
		switch (event.type) {
			case 'state':
				status.content = ` ${stateLabels[event.state]}${chat.sessionId ? `  ·  Session ${chat.sessionId}` : ''}`;
				if (event.state !== 'working') reply = undefined;
				break;
			case 'chunk':
				if (!reply) {
					reply = append('MAS\n');
					replyText = 'MAS\n';
				}
				replyText += event.text;
				reply.content = replyText;
				break;
			case 'done':
				if (!reply && event.stopReason === 'end_turn') append('Turn finished without assistant text.', colors.muted);
				reply = undefined;
				if (event.stopReason !== 'end_turn') append(`Turn ended: ${event.stopReason}`, colors.muted);
				break;
			case 'info': append(event.message, colors.muted); break;
			case 'error': append(event.message, colors.error); break;
			case 'closed': append('MAS ended the session. Use /reconnect to resume or /new to start over.', colors.muted); break;
		}
	});

	let authenticating = false;
	async function authenticate(login: Login) {
		authenticating = true;
		chat.close();
		status.content = ' OpenCode provider login…';
		const stop = new AbortController();
		const abort = () => stop.abort();
		renderer.once('destroy', abort);
		let suspended = false;
		let error: string | undefined;
		try {
			await renderer.suspend();
			suspended = true;
			stop.signal.throwIfAborted();
			const code = await login(stop.signal);
			if (code !== 0) error = `OpenCode login exited with status ${code}.`;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			renderer.off('destroy', abort);
		}
		if (renderer.isDestroyed) return;
		if (suspended) {
			try { await renderer.resume(); } catch { renderer.destroy(); return; }
		}
		if (renderer.isDestroyed) return;
		authenticating = false;
		input.focus();
		if (error) {
			status.content = ` ${stateLabels.disconnected}`;
			append(`${error} Use /auth to try again or /reconnect to return to chat.`, colors.error);
		} else {
			append('OpenCode login finished. Reconnecting to MAS…', colors.muted);
			chat.connect();
		}
		transcript.scrollTo(Infinity);
	}

	input.onSubmit = () => {
		if (authenticating) return;
		const question = input.plainText.trim();
		if (!question) return;
		switch (question) {
			case '/exit': renderer.destroy(); return;
			case '/help':
				append(`Client commands: ${commands}\nUse /auth for OpenCode login, /resume <task UUID> to start a fresh chat for a task, or /reload to apply team changes. Workflow shortcuts like /team ask the manager.`, colors.muted);
				break;
			case '/auth':
				if (!login) append('/auth is available for the local Compose MAS with OpenCode.', colors.muted);
				else if (chat.state === 'working' || chat.state === 'disconnecting') append('Wait for the current turn to finish or cancel it before logging in.', colors.muted);
				else {
					input.clear();
					void authenticate(login);
					return;
				}
				break;
			case '/session': append(chat.sessionId ? `Session: ${chat.sessionId}` : 'No session ID yet.', colors.muted); break;
			case '/reconnect':
				if (!chat.connect()) append('/reconnect is available when offline.', colors.muted);
				break;
			case '/new':
				if (chat.connect(true)) {
					for (const entry of transcript.getChildren()) entry.destroy();
					append('Starting a new conversation.', colors.muted);
				} else append('Wait for this turn or connection to finish before starting a new chat.', colors.muted);
				break;
			default: {
				const error = chat.send(question);
				if (error) {
					append(error, colors.error);
					transcript.scrollTo(Infinity);
					return;
				}
				append(`You\n${question}`, colors.accent);
			}
		}
		input.clear();
		transcript.scrollTo(Infinity);
	};

	renderer.keyInput.on('keypress', (key) => {
		if (key.name === 'escape' && chat.cancel()) {
			append('Cancelled. Use /reconnect to continue from the last session ID.', colors.muted);
			transcript.scrollTo(Infinity);
		} else if (key.name === 'pageup' || key.name === 'pagedown') {
			transcript.scrollBy(key.name === 'pageup' ? -1 : 1, 'viewport');
		} else if (key.name === 'return' && !input.focused) {
			input.focus();
		} else return;
		key.preventDefault();
	});
	renderer.once('destroy', () => chat.close());
	input.focus();
	append('Type /help for client commands. Team commands run in the MAS workspace.', colors.muted);
	chat.connect();
	return chat;
}

const usage = `Usage: bun run tui [--url URL] [--session ID] [--agent ID] [--acp NAME]

Connect to the MAS chat API. By default, use MAS_URL or http://127.0.0.1:3000
(MAS_PORT overrides the default port). For a published CoSpace manager, use
its full chat URL and set MAS_TOKEN to the space's bearer token.`;

function loginToOpenCode(signal: AbortSignal) {
	const openCodeLogin = ['opencode', 'auth', 'login'];
	const command = Bun.env.MAS_TUI_IN_CONTAINER === '1'
		? openCodeLogin
		: ['docker', 'compose', 'exec', 'dev', ...openCodeLogin];
	return Bun.spawn(command, {
		cwd: `${import.meta.dir}/..`,
		stdin: 'inherit', stdout: 'inherit', stderr: 'inherit', signal,
	}).exited;
}

async function main() {
	const { values } = parseArgs({ options: {
		url: { type: 'string' }, session: { type: 'string' }, agent: { type: 'string' },
		acp: { type: 'string' }, help: { type: 'boolean', short: 'h' },
	} });
	if (values.help) return console.log(usage);
	const { url, session, agent, acp } = values;
	if ([url, session, agent, acp].some((value) => value !== undefined && !value.trim())) throw new Error(usage);
	const local = `http://127.0.0.1:${Bun.env.MAS_PORT || '3000'}`;
	const endpoint = chatEndpoint(url ?? Bun.env.MAS_URL ?? local);
	const published = endpoint.pathname.startsWith('/spaces/');
	const token = published ? Bun.env.MAS_TOKEN : undefined;
	if (published && (!token || agent || acp)) throw new Error('Published manager chat requires MAS_TOKEN and does not accept --agent or --acp');
	if (token && endpoint.protocol !== 'wss:' && !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)) {
		throw new Error('Use WSS for a remote manager chat');
	}
	const login = endpoint.href === chatEndpoint(local).href && (!acp || acp === 'OpenCode') ? loginToOpenCode : undefined;
	if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('MAS TUI needs an interactive terminal.');
	const renderer = await createCliRenderer({ screenMode: 'alternate-screen', exitOnCtrlC: true, backgroundColor: colors.background });
	let chat: ChatConnection | undefined;
	try {
		chat = mountChat(renderer, endpoint, { sessionId: session, agentId: agent, acp, token }, login);
		await renderer.closed;
	} finally {
		renderer.destroy();
		await renderer.closed;
	}
	if (chat?.sessionId) console.log(`MAS session ID: ${chat.sessionId}`);
}

if (import.meta.main) {
	await main().catch((error) => {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	});
}
