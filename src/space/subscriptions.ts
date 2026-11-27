import { isAbsolute } from 'node:path';
import { z } from 'zod';

const absolutePath = z.string().refine(isAbsolute, 'Use an absolute path');
export const subscriptionSource = z.discriminatedUnion('kind', [
	z.strictObject({ kind: z.literal('codex'), home: absolutePath }),
	z.strictObject({ kind: z.literal('claude-statusline'), file: absolutePath }),
]);

const percent = z.number().min(0).max(100);
const timestamp = z.number().int().positive();
const windowSchema = z.object({ usedPercent: percent, resetsAt: timestamp, windowMinutes: z.number().positive().optional(), bucket: z.string().max(80).optional() });
type QuotaWindow = z.infer<typeof windowSchema>;
const snapshot = z.strictObject({ observedAt: timestamp, windows: z.array(windowSchema).max(20) });
const claudeWindow = z.object({ used_percentage: percent, resets_at: timestamp });
const codexWindow = z.object({ usedPercent: percent, resetsAt: timestamp, windowDurationMins: z.number().positive().optional() });
const nowSeconds = () => Math.floor(Date.now() / 1000);

function object(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function claudeSnapshot(input: unknown, observedAt = nowSeconds()) {
	const limits = object(object(input).rate_limits);
	const windows = Object.entries({ five_hour: 300, seven_day: 10080 }).flatMap(([key, windowMinutes]) => {
		const parsed = claudeWindow.safeParse(limits[key]);
		return parsed.success ? [{ usedPercent: parsed.data.used_percentage, resetsAt: parsed.data.resets_at, windowMinutes }] : [];
	});
	return { observedAt, windows };
}

export function codexSnapshot(account: unknown, limits: unknown, observedAt = nowSeconds()) {
	const identity = object(object(account).account);
	if (identity.type !== 'chatgpt' && identity.type !== 'chatgptAuthTokens') throw new Error('Expected a ChatGPT account');
	const plan = z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/).safeParse(identity.planType);
	const data = object(limits);
	const buckets = Object.entries(object(data.rateLimitsByLimitId));
	const windows = (buckets.length ? buckets : [['codex', data.rateLimits]] as const).slice(0, 10).flatMap(([key, value]) => {
		const bucket = /^[a-zA-Z0-9_.-]{1,80}$/.test(key) ? key : undefined;
		return ['primary', 'secondary'].flatMap((slot) => {
			const parsed = codexWindow.safeParse(object(value)[slot]);
			if (!parsed.success) return [];
			const { usedPercent, resetsAt, windowDurationMins: windowMinutes } = parsed.data;
			return [{ usedPercent, resetsAt, windowMinutes, bucket }];
		});
	});
	return { plan: plan.success ? plan.data : undefined, observedAt, windows };
}

async function queryCodex(home: string, signal: AbortSignal) {
	const child = Bun.spawn(['codex', 'app-server'], {
		cwd: home, env: { ...process.env, CODEX_HOME: home }, signal, killSignal: 'SIGKILL',
		stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
	});
	const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
	let buffer = '';
	async function send(message: object) {
		child.stdin.write(`${JSON.stringify(message)}\n`);
		await child.stdin.flush();
	}
	async function request(id: number, method: string, params?: object) {
		await send({ id, method, params });
		while (true) {
			const end = buffer.indexOf('\n');
			if (end < 0) {
				const result = await reader.read();
				if (result.done) throw new Error('Codex closed the connection');
				buffer += result.value;
				if (buffer.length > 262_144) throw new Error('Oversized Codex response');
				continue;
			}
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 1);
			const message = object(JSON.parse(line));
			if (message.id !== id) continue;
			if (!('result' in message)) throw new Error('Codex request failed');
			return message.result;
		}
	}
	try {
		await request(1, 'initialize', { clientInfo: { name: 'cospace_mas', version: '0.1.0' } });
		await send({ method: 'initialized' });
		const account = await request(2, 'account/read', { refreshToken: false });
		const limits = await request(3, 'account/rateLimits/read').catch(() => undefined);
		return codexSnapshot(account, limits);
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
		await reader.cancel().catch(() => {});
		await child.exited;
	}
}

export type Subscription = {
	source: 'codex' | 'claude-statusline' | 'declared';
	plan?: string;
	planSource?: 'codex' | 'declared';
	observedAt?: number;
	quota: QuotaWindow[] | 'unknown';
};

export async function readSubscription(
	source: z.infer<typeof subscriptionSource> | undefined, declaredPlan?: string, signal?: AbortSignal,
): Promise<Subscription> {
	const base: Omit<Subscription, 'quota'> = { source: source?.kind ?? 'declared', ...(declaredPlan && { plan: declaredPlan, planSource: 'declared' }) };
	try {
		const timeout = AbortSignal.timeout(2500);
		const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
		deadline.throwIfAborted();
		const data = source?.kind === 'codex'
			? await queryCodex(source.home, deadline)
			: source?.kind === 'claude-statusline'
				? snapshot.parse(await Bun.file(source.file).json())
				: undefined;
		const now = nowSeconds();
		if (data && data.observedAt <= now + 10 && now - data.observedAt <= 900) {
			const quota = data.windows.filter(({ resetsAt }) => resetsAt > now);
			return { ...base, ...('plan' in data && typeof data.plan === 'string' ? { plan: data.plan, planSource: 'codex' as const } : {}), observedAt: data.observedAt, quota: quota.length ? quota : 'unknown' };
		}
		return { ...base, observedAt: data?.observedAt, quota: 'unknown' };
	} catch {
		return { ...base, quota: 'unknown' };
	}
}

// Claude Code runs this with its status-line JSON on stdin. Persist only quota data.
if (import.meta.main) {
	const file = absolutePath.parse(Bun.argv[2]);
	const data = claudeSnapshot(JSON.parse(await Bun.stdin.text()));
	if (data.windows.length) {
		const { rename, rm, writeFile } = await import('node:fs/promises');
		const temp = `${file}.${crypto.randomUUID()}.tmp`;
		try {
			await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
			await rename(temp, file);
		} finally {
			await rm(temp, { force: true });
		}
		console.log(data.windows.map(({ windowMinutes, usedPercent }) => `${windowMinutes === 300 ? '5h' : '7d'}: ${Math.round(usedPercent)}%`).join(' | '));
	}
}
