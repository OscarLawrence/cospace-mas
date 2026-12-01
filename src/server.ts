import { z } from 'zod';
import { MAS, type ChatIO } from './main';

const sessionOptions = z.strictObject({
	sessionId: z.string().min(1).optional(),
	acp: z.string().min(1).optional(),
	agentId: z.string().min(1).optional(),
});
const promptBody = z.strictObject({ question: z.string().trim().min(1) });
const askBody = sessionOptions.extend(promptBody.shape);
const maxPayload = 64 * 1024;
const silent = { chunk() {}, end() {} };

type ChatSocket = z.infer<typeof sessionOptions> & {
	stop: AbortController;
	receive?: (question: string | null) => void;
};

function failure(error: string, status: number) {
	return Response.json({ error }, { status });
}

function json(text: string): unknown {
	try { return JSON.parse(text); } catch { return undefined; }
}

export function startServer(
	mas: Pick<MAS, 'ask' | 'chat'> = new MAS(),
	{ hostname = '127.0.0.1', port = 3000 } = {},
) {
	return Bun.serve<ChatSocket>({
		hostname,
		port,
		maxRequestBodySize: maxPayload,
		async fetch(req, server) {
			const url = new URL(req.url);
			// Provider login does not authenticate API clients. Keep browser requests local and same-origin.
			const origin = req.headers.get('origin');
			if (origin !== null && (origin !== url.origin || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
				return failure('Origin not allowed', 403);
			}
			switch (url.pathname) {
			case '/health':
				if (req.method !== 'GET') return failure('Expected GET', 405);
				return Response.json({ status: 'ok' });
			case '/ask': {
				if (req.method !== 'POST') return failure('Expected POST', 405);
				if (req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
					return failure('Expected application/json', 415);
				}
				const input = askBody.safeParse(await req.json().catch(() => undefined));
				if (!input.success) return failure('Expected { question, sessionId?, acp?, agentId? }', 400);
				const { question, sessionId, acp, agentId } = input.data;
				server.timeout(req, 0);
				const stop = new AbortController();
				const abort = () => stop.abort(req.signal.reason);
				req.signal.addEventListener('abort', abort, { once: true });
				if (req.signal.aborted) abort();
				const timer = setTimeout(() => stop.abort(), 120_000);
				try {
					const result = await mas.ask(question, stop, sessionId, acp, agentId, silent);
					return Response.json({ response: result.response, sessionId: result.sessionId });
				} catch (error) {
					if (stop.signal.aborted) return failure('Ask cancelled or timed out', 504);
					console.error('Ask failed:', error);
					return failure('Ask failed; check MAS logs', 500);
				} finally {
					clearTimeout(timer);
					req.signal.removeEventListener('abort', abort);
				}
			}
			case '/chat': {
				if (req.method !== 'GET') return failure('Expected GET', 405);
				const input = sessionOptions.safeParse(Object.fromEntries(url.searchParams));
				if (!input.success) return failure('Invalid chat session options', 400);
				if (server.upgrade(req, { data: { ...input.data, stop: new AbortController() } })) return;
				return failure('Expected a WebSocket upgrade', 426);
			}
			default:
				return failure('Not found', 404);
			}
		},
		websocket: {
			idleTimeout: 0,
			maxPayloadLength: maxPayload,
			closeOnBackpressureLimit: true,
			open(ws) {
				const { stop, acp, sessionId, agentId } = ws.data;
				const send = (type: string, fields: Record<string, unknown>) => {
					if (!stop.signal.aborted) ws.send(JSON.stringify({ type, ...fields }));
				};
				const io: ChatIO = {
					read(sessionId) {
						if (stop.signal.aborted) return null;
						return new Promise((resolve) => {
							ws.data.receive = resolve;
							send('ready', { sessionId });
						});
					},
					info: (message) => send('info', { message }),
					error: (message) => send('error', { message }),
					chunk: (text) => send('chunk', { text }),
					end: (_response, stopReason) => send('done', { stopReason }),
				};
				void mas.chat(stop, acp, sessionId, agentId, io).then((result) => {
					if (stop.signal.aborted) return;
					send('closed', { sessionId: result.sessionId });
					ws.close();
				}).catch((error) => {
					if (stop.signal.aborted) return;
					console.error('Chat failed:', error);
					send('error', { message: 'Chat failed; check MAS logs' });
					ws.close(1011, 'Chat failed');
				});
			},
			message(ws, message) {
				const input = promptBody.safeParse(typeof message === 'string' ? json(message) : undefined);
				const receive = ws.data.receive;
				if (!input.success || !receive) {
					ws.send(JSON.stringify({ type: 'error', message: input.success ? 'Wait for ready' : 'Expected { question }' }));
					return;
				}
				delete ws.data.receive;
				receive(input.data.question);
			},
			close(ws) {
				ws.data.stop.abort();
				ws.data.receive?.(null);
				delete ws.data.receive;
			},
		},
	});
}

if (import.meta.main) {
	const server = startServer(undefined, {
		hostname: Bun.env.MAS_HOST,
		port: Bun.env.MAS_PORT === undefined ? undefined : Number(Bun.env.MAS_PORT),
	});
	console.log(`MAS listening at ${server.url}`);
}
