import { z } from 'zod';

export type ChatOptions = { sessionId?: string; agentId?: string; acp?: string; token?: string };
export type ChatState = 'disconnected' | 'connecting' | 'ready' | 'working' | 'disconnecting';

const chatEvent = z.discriminatedUnion('type', [
	z.object({ type: z.literal('ready'), sessionId: z.string().min(1) }),
	z.object({ type: z.literal('chunk'), text: z.string() }),
	z.object({ type: z.literal('done'), stopReason: z.string() }),
	z.object({ type: z.literal('info'), message: z.string() }),
	z.object({ type: z.literal('error'), message: z.string() }),
	z.object({ type: z.literal('closed'), sessionId: z.string().min(1).nullable() }),
]);

type ChatUpdate = z.infer<typeof chatEvent> | { type: 'state'; state: ChatState };

export function chatEndpoint(address: string) {
	const url = new URL(address);
	const protocols: Record<string, string> = { 'http:': 'ws:', 'https:': 'wss:', 'ws:': 'ws:', 'wss:': 'wss:' };
	const protocol = protocols[url.protocol];
	if (!protocol || url.username || url.password || url.search || url.hash ||
		!['/', '/chat'].includes(url.pathname) && !/^\/spaces\/[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*\/chat$/.test(url.pathname)) {
		throw new Error('Use a MAS server URL or a published CoSpace manager chat URL');
	}
	url.protocol = protocol;
	if (url.pathname === '/') url.pathname = '/chat';
	return url;
}

export class ChatConnection {
	private socket?: WebSocket;
	private currentState: ChatState = 'disconnected';
	private currentSession?: string;

	constructor(
		private endpoint: URL,
		private options: ChatOptions,
		private update: (event: ChatUpdate) => void,
	) {
		this.currentSession = options.sessionId;
	}

	get state() { return this.currentState; }
	get sessionId() { return this.currentSession; }

	private setState(state: ChatState) {
		this.currentState = state;
		this.update({ type: 'state', state });
	}

	connect(fresh = false) {
		if (this.state !== 'disconnected' && !(fresh && this.state === 'ready')) return false;
		this.close();
		if (fresh) this.currentSession = undefined;
		const url = new URL(this.endpoint);
		const { agentId, acp, token } = this.options;
		for (const [key, value] of Object.entries({ sessionId: this.sessionId, agentId, acp })) {
			if (value) url.searchParams.set(key, value);
		}
		const socket = this.socket = token ? new WebSocket(url, { headers: { authorization: `Bearer ${token}` } }) : new WebSocket(url);
		this.setState('connecting');
		let opened = false;
		socket.onopen = () => { opened = true; };
		socket.onmessage = ({ data }) => {
			if (this.socket !== socket || this.state === 'disconnecting' || typeof data !== 'string') return;
			let input: unknown;
			try { input = JSON.parse(data); } catch { return; }
			const event = chatEvent.safeParse(input);
			if (!event.success) return;
			if (event.data.type === 'ready') {
				this.currentSession = event.data.sessionId;
				this.setState('ready');
			} else if (event.data.type === 'closed') {
				this.currentSession = event.data.sessionId ?? this.sessionId;
				this.setState('disconnecting');
			}
			this.update(event.data);
		};
		socket.onclose = () => {
			if (this.socket !== socket) return;
			const cancelled = this.state === 'disconnecting';
			this.socket = undefined;
			this.setState('disconnected');
			if (!cancelled) {
				this.update({ type: 'error', message: opened
					? 'MAS disconnected. Use /reconnect to resume.'
					: `Could not connect to ${this.endpoint.host}. Check docker compose ps and try /reconnect.` });
			}
		};
		return true;
	}

	send(question: string): string | null {
		if (this.state !== 'ready' || this.socket?.readyState !== WebSocket.OPEN) {
			return this.state === 'disconnected' ? 'Use /reconnect or /new first.' : 'Wait for MAS to be ready.';
		}
		const message = JSON.stringify({ question });
		if (Buffer.byteLength(message) > 64 * 1024) return 'Prompt exceeds the MAS 64 KiB message limit.';
		try { this.socket.send(message); } catch { return 'Could not send the prompt; check the connection.'; }
		this.setState('working');
		return null;
	}

	cancel() {
		if (this.state !== 'working' && this.state !== 'connecting') return false;
		this.setState('disconnecting');
		this.socket?.close();
		return true;
	}

	close() {
		const socket = this.socket;
		this.socket = undefined;
		this.currentState = 'disconnected';
		socket?.close();
	}
}
