import { expect, test } from 'bun:test';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fallbackRoutes, parseModelPolicy, routeDelegation } from './model-routing';
import { claudeSnapshot, codexSnapshot, readSubscription } from './subscriptions';

const input = { agentId: 'reviewer', model: 'local/normal', task: 'Review the architecture.' };
const settings = {
	version: 1,
	connections: {
		local: { provider: 'local', billing: 'free' },
		plan: { provider: 'plan', billing: 'included' },
		api: { provider: 'api', billing: 'metered' },
	},
	routes: {
		standard: { connection: 'local', model: 'local/normal' },
		deep: { connection: 'plan', model: 'plan/advanced' },
		metered: { connection: 'api', model: 'api/deep' },
	},
	agents: { reviewer: { deep: 'deep' } },
};

test('routing preserves the agent default, records shadow choices, and rejects paid overrides', async () => {
	const policy = parseModelPolicy({ ...settings, auto: 'shadow' });
	expect(await routeDelegation(policy, input)).toMatchObject({ model: 'local/normal', reason: 'agent default' });
	expect(await routeDelegation(policy, { ...input, route: 'auto' })).toMatchObject({ model: 'local/normal', shadow: { model: 'plan/advanced', tier: 'deep' } });
	expect(await routeDelegation(policy, { ...input, route: 'auto', task: 'Take a look.' })).toMatchObject({ model: 'local/normal', reason: 'agent default (no automatic match)' });
	await expect(routeDelegation(policy, { ...input, route: 'metered' })).rejects.toThrow('billing policy');
	await expect(routeDelegation(undefined, { ...input, route: 'deep' })).rejects.toThrow('MAS_MODEL_POLICY');
	expect(() => parseModelPolicy({ ...settings, routes: { ...settings.routes, wrong: { connection: 'plan', model: 'api/deep' } } })).toThrow('provider ID');
});

test('fallback policy rejects unknown aliases and limits lists to three routes', () => {
	const parse = (fallbacks: string[]) => parseModelPolicy({ ...settings, agents: { reviewer: { fallbacks } } });
	expect(() => parse(['unapproved'])).toThrow('Unknown model route: unapproved');
	expect(() => parse(['standard', 'deep', 'metered', 'standard'])).toThrow();
});

test('autos reserve fresh subscription headroom; explicit routes stop at exhaustion', async () => {
	const cwd = await mkdtemp(join(tmpdir(), 'mas-quota-'));
	try {
		const file = join(cwd, 'quota.json');
		const telemetry = { kind: 'claude-statusline' as const, file };
		const policy = parseModelPolicy({ ...settings, auto: 'on', connections: {
			...settings.connections, plan: { ...settings.connections.plan, telemetry, autoReservePercent: 20 },
		}, agents: { reviewer: { deep: 'deep', fallbacks: ['deep'] } } });
		const fallback = fallbackRoutes(policy, 'reviewer', new AbortController().signal)[0]!;
		const now = Math.floor(Date.now() / 1000);
		const writeUsage = (usedPercent: number, observedAt = now) => Bun.write(file, JSON.stringify(claudeSnapshot({
			rate_limits: { five_hour: { used_percentage: usedPercent, resets_at: now + 600 } }, transcript_path: 'not relevant',
		}, observedAt)));
		await writeUsage(85);
		expect(await routeDelegation(policy, { ...input, route: 'auto' })).toMatchObject({ model: 'local/normal' });
		expect(await routeDelegation(policy, { ...input, route: 'deep' })).toMatchObject({ model: 'plan/advanced' });
		await expect(fallback.check()).rejects.toThrow('automatic routing reserve');
		await writeUsage(100);
		await expect(routeDelegation(policy, { ...input, route: 'deep' })).rejects.toThrow('exhausted');
		await writeUsage(100, now - 1800);
		expect(await readSubscription(telemetry)).toMatchObject({ quota: 'unknown', observedAt: now - 1800 });
		expect(await fallback.check()).toMatchObject({ model: 'plan/advanced' });
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test('Codex account normalization exposes plan and quota windows without account or credit details', () => {
	const account = { account: { type: 'chatgpt', planType: 'pro', email: 'private@example.test' } };
	const limits = { rateLimitsByLimitId: { codex: { primary: { usedPercent: 45, resetsAt: 1234, windowDurationMins: 300 }, secondary: null } }, rateLimitResetCredits: ['private'] };
	expect(codexSnapshot(account, limits, 1000)).toEqual({ plan: 'pro', observedAt: 1000, windows: [{ bucket: 'codex', usedPercent: 45, resetsAt: 1234, windowMinutes: 300 }] });
	expect(() => codexSnapshot({ account: { type: 'apiKey' } }, limits)).toThrow('ChatGPT account');
});

test.skipIf(process.platform === 'win32')('reads plan and quota over the Codex App Server stdio protocol', async () => {
	const home = await mkdtemp(join(tmpdir(), 'mas-codex-'));
	try {
		const codex = join(home, 'codex');
		await Bun.write(codex, `#!${process.execPath}
import { createInterface } from 'node:readline';
if (process.argv[2] !== 'app-server' || process.cwd() !== process.env.CODEX_HOME) process.exit(2);
let initialized = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === 'initialized') { initialized = true; continue; }
  const result = method === 'initialize' ? {} : !initialized ? undefined
    : method === 'account/read' ? { account: { type: 'chatgpt', planType: 'plus', email: 'private' } }
    : method === 'account/rateLimits/read' ? { rateLimits: { primary: { usedPercent: 40, resetsAt: Math.floor(Date.now() / 1000) + 600 } } }
    : undefined;
  console.log(JSON.stringify({ id, result }));
}
`);
		await chmod(codex, 0o755);
		const modulePath = join(import.meta.dir, 'subscriptions.ts');
		const child = Bun.spawn([process.execPath, '-e', `
import { readSubscription } from ${JSON.stringify(modulePath)};
console.log(JSON.stringify(await readSubscription({ kind: 'codex', home: ${JSON.stringify(home)} })));
`], { env: { ...process.env, PATH: `${home}:${process.env.PATH}` }, stdout: 'pipe', stderr: 'inherit' });
		const output = await child.stdout.text();
		expect(await child.exited).toBe(0);
		expect(JSON.parse(output)).toMatchObject({ source: 'codex', plan: 'plus', planSource: 'codex', quota: [{ bucket: 'codex', usedPercent: 40 }] });
		expect(output).not.toContain('private');
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
