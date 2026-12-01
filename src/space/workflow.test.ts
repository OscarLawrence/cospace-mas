import { expect, test } from 'bun:test';
import { chmod, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentPreset } from '../acp/agents';
import { MAS } from '../main';
import { reloadRevision } from './revisions';
import { claudeSnapshot } from './subscriptions';

function expectDelegation(response: string, task: string, instructions: string) {
	const manager = JSON.parse(response);
	expect(manager.modeId).toBe('space-manager');
	expect(manager.delegation?.isError).not.toBe(true);
	const result = JSON.parse(manager.delegation.content[0].text);
	expect(result).toMatchObject({ agentId: 'builder', stopReason: 'end_turn' });
	expect(JSON.parse(result.response)).toMatchObject({ modeId: 'space-builder', prompt: task, instructions: expect.stringContaining(instructions) });
}

async function withWorkspace(run: (cwd: string) => Promise<void>) {
	const cwd = await mkdtemp(join(tmpdir(), 'cospace-workflow-'));
	try {
		await cp(join(import.meta.dir, '../../.space'), join(cwd, '.space'), { recursive: true });
		await run(cwd);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

test('a rejected draft reload leaves the manager able to delegate, even after restart', () =>
	withWorkspace(async (cwd) => {
		const stub = join(cwd, 'opencode');
		await Bun.write(stub, `#!/bin/sh\nexport PATH=${JSON.stringify(cwd)}:"$PATH"\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir, '../test-fixtures/opencode.ts'))}\n`);
		await chmod(stub, 0o755);
		const harness: AgentPreset = { name: 'OpenCode', command: [stub, 'acp'] };
		const broken = join(cwd, '.space/agents/model-curator.md');
		const builder = join(cwd, '.space/agents/builder.md');
		const curator = await Bun.file(broken).text();
		await Bun.write(builder, `${await Bun.file(builder).text()}\nOriginal builder revision.\n`);
		const brokenYaml = '---\ndescription: [unterminated\n---\nDraft instructions.\n';
		const errors: string[] = [];
		const responses: string[] = [];
		const sessions = new Set<string>();
		let turn = 0;
		await new MAS(cwd).chat(undefined, harness, null, undefined, {
			async read(sessionId) {
				sessions.add(sessionId);
				switch (turn++) {
					case 0:
						await Bun.write(broken, brokenYaml);
						await Bun.write(builder, (await Bun.file(builder).text()).replace('Original builder revision.', 'Updated builder revision.'));
						return '/reload';
					case 1: return 'Delegate to builder: after rejected reload';
					case 2:
						await Bun.write(broken, curator);
						return '/reload';
					case 3: return 'Delegate to builder: after accepted reload';
					default: return null;
				}
			},
			info() {}, error(message) { errors.push(message); },
			chunk() {}, end(response) { responses.push(response); },
		});
		expect(errors).toEqual([expect.stringMatching(/agents\/model-curator\.md:[\s\S]+/)]);
		expect(sessions.size).toBe(1);
		expect(responses).toHaveLength(2);
		expectDelegation(responses[0]!, 'after rejected reload', 'Original builder revision.');
		expectDelegation(responses[1]!, 'after accepted reload', 'Updated builder revision.');

		await Bun.write(broken, brokenYaml);
		const child = Bun.spawn([process.execPath, '-e', `
			import { MAS } from ${JSON.stringify(join(import.meta.dir, '../main.ts'))};
			const { response } = await new MAS().ask('Delegate to builder: after restart', undefined, null, null, undefined, { chunk() {}, end() {} });
			console.log(response);
		`], { cwd, env: { ...process.env, PATH: `${cwd}:${process.env.PATH}` }, stdout: 'pipe', stderr: 'inherit' });
		const response = await new Response(child.stdout).text();
		expect(await child.exited).toBe(0);
		expectDelegation(response, 'after restart', 'Updated builder revision.');
	}));

test('workflow shortcuts and follow-ups run in the same manager chat', () => withWorkspace(async (cwd) => {
	const mas = new MAS(cwd);
	const harness: AgentPreset = { name: 'OpenCode', command: [process.execPath, join(import.meta.dir, '../test-fixtures/opencode.ts')] };
	const responses: Array<{ modeId: string; prompt: string }> = [];
	const turns = ['/review-team focus on $&', 'What would you do next?'];
	const sessions = new Set<string>();
	const output = { chunk() {}, end(response: string) { responses.push(JSON.parse(response)); } };
	await mas.chat(undefined, harness, null, undefined, {
		...output,
		read(sessionId) { sessions.add(sessionId); return turns.shift() ?? null; },
		info() {},
		error(message) { throw new Error(message); },
	});
	expect(sessions.size).toBe(1);
	expect(responses.map(({ modeId }) => modeId)).toEqual(['space-manager', 'space-manager']);
	expect(responses[0]?.prompt).toContain('Suggested specialist: reviewer.');
	expect(responses[0]?.prompt).toContain('focus on $&');
	expect(responses[1]?.prompt).toBe('What would you do next?');

	const result = await mas.ask('/review-team risks', undefined, null, harness, undefined, output);
	expect(JSON.parse(result.response)).toMatchObject({ modeId: 'space-manager', prompt: expect.stringContaining('Suggested specialist: reviewer.') });
}));

const primary = 'openai/gpt-5.6-terra';
const backup = 'backup/first';
const last = 'backup/last';

async function fallbackWorkspace(run: (cwd: string, mas: MAS, attempts: () => Promise<{ prompt: string; modelId: string; modeId: string }[]>) => Promise<void>) {
	await withWorkspace(async (cwd) => {
		const fixture = join(import.meta.dir, '../test-fixtures/opencode.ts');
		const stub = join(cwd, 'opencode');
		await Bun.write(stub, `#!${process.execPath}\nimport ${JSON.stringify(fixture)};\n`);
		await chmod(stub, 0o755);
		const policy = join(cwd, 'policy.json');
		const log = join(cwd, 'attempts.jsonl');
		const quota = join(cwd, 'quota.json');
		const now = Math.floor(Date.now() / 1000);
		await Bun.write(quota, JSON.stringify(claudeSnapshot({ rate_limits: { five_hour: { used_percentage: 100, resets_at: now + 600 } } }, now)));
		await Bun.write(policy, JSON.stringify({
			version: 1,
			connections: {
				main: { provider: 'openai', billing: 'included' },
				backup: { provider: 'backup', billing: 'free' },
				paid: { provider: 'api', billing: 'metered' },
				empty: { provider: 'empty', billing: 'included', telemetry: { kind: 'claude-statusline', file: quota } },
			},
			routes: {
				primary: { connection: 'main', model: primary },
				first: { connection: 'backup', model: backup },
				last: { connection: 'backup', model: last },
				paid: { connection: 'paid', model: 'api/paid' },
				empty: { connection: 'empty', model: 'empty/empty' },
			},
			agents: {
				manager: { fallbacks: ['primary', 'first', 'last'] },
				builder: { fallbacks: ['paid', 'empty', 'first'] },
			},
		}));
		const env = { PATH: `${cwd}:${process.env.PATH}`, MAS_MODEL_POLICY: policy, MAS_FIXTURE_LOG: log, MAS_TURN_TIMEOUT_MS: '3000' };
		const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
		Object.assign(process.env, env);
		try {
			const mas = new MAS(cwd);
			mas.availableAcps = [{ name: 'OpenCode', command: [stub, 'acp'] }];
			await run(cwd, mas, async () => (await Bun.file(log).exists())
				? (await Bun.file(log).text()).trim().split('\n').map((line) => JSON.parse(line)) : []);
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
}

async function waitForAttempt(attempts: () => Promise<{ prompt: string }[]>, prompt: string) {
	for (let i = 0; i < 200; i++) {
		if ((await attempts()).some((entry) => entry.prompt === prompt)) return;
		await Bun.sleep(5);
	}
	throw new Error(`No ACP prompt: ${prompt}`);
}

test('manager and specialist fallback keep the published revision pinned across model switches', () =>
	fallbackWorkspace(async (cwd, mas, attempts) => {
		const input = 'Delegate to builder: Recover delegated task';
		const infos: string[] = [];
		const ask = mas.ask(input, undefined, null, null, undefined, { chunk() {}, end() {}, info: (message) => infos.push(message) });
		void ask.catch(() => {});
		try {
			await waitForAttempt(attempts, input);
			for (const agentId of ['manager', 'builder']) {
				const path = join(cwd, `.space/agents/${agentId}.md`);
				await Bun.write(path, `${await Bun.file(path).text()}\nNEW REVISION\n`);
			}
			await reloadRevision(cwd, (space) => space);
		} finally {
			await Bun.write(join(cwd, 'release-attempt'), '');
		}
		const manager = JSON.parse((await ask).response);
		expect(manager).toMatchObject({ modeId: 'space-manager', modelId: backup, profileModel: backup, permission: { '*': 'deny', space_delegate: 'allow' } });
		expect(manager.permission.read).toBeUndefined();
		expect(manager.instructions).not.toContain('NEW REVISION');
		const builder = JSON.parse(JSON.parse(manager.delegation.content.at(-1).text).response);
		expect(builder).toMatchObject({ modeId: 'space-builder', modelId: backup, profileModel: backup });
		expect(builder.instructions).not.toContain('NEW REVISION');
		expect(infos).toEqual([expect.stringContaining('manager: switching'), expect.stringContaining('builder: switching')]);
		expect((await attempts()).map(({ modelId }) => modelId)).toEqual([primary, backup, primary, backup]);
	}));

test('reports exhausted and blocked routes and never replays after reply text or a tool call', () =>
	fallbackWorkspace(async (_cwd, mas, attempts) => {
		const prompts = ['Fail every model', 'Reply then fail', 'Tool then fail', 'Delegate to builder: Fail every model', 'Follow-up'];
		const errors: string[] = [];
		const chunks: string[] = [];
		await mas.chat(undefined, null, null, undefined, {
			read: () => prompts.shift() ?? null, info() {}, error: (message) => errors.push(message),
			chunk: (text) => chunks.push(text), end() {},
		});
		expect(errors).toEqual([
			expect.stringMatching(/manager turn failed.*terra.*backup\/first.*backup\/last/),
			expect.stringMatching(/manager turn failed.*terra.*free usage limit/),
			expect.stringMatching(/manager turn failed.*terra.*free usage limit/),
			expect.stringMatching(/builder turn failed.*billing policy.*allowance is exhausted.*backup\/first/),
		]);
		const log = await attempts();
		for (const prompt of ['Reply then fail', 'Tool then fail', 'Follow-up']) {
			expect(log.filter((entry) => entry.prompt === prompt).map(({ modelId }) => modelId)).toEqual([primary]);
		}
		expect(log.filter((entry) => entry.prompt === 'Fail every model' && entry.modeId === 'space-manager').map(({ modelId }) => modelId)).toEqual([primary, backup, last]);
		expect(log.filter((entry) => entry.modeId === 'space-builder').map(({ modelId }) => modelId)).toEqual([primary, backup]);
		expect(chunks).toContain('Partial answer');
	}));

test('a hung turn times out without replay, chat recovers, and cancellation does not switch models', () =>
	fallbackWorkspace(async (_cwd, mas, attempts) => {
		process.env.MAS_TURN_TIMEOUT_MS = '550';
		const prompts = ['Wait without replying', 'Follow-up'];
		const errors: string[] = [];
		const chunks: string[] = [];
		await mas.chat(undefined, null, null, undefined, {
			read: () => prompts.shift() ?? null, info() {}, error: (message) => errors.push(message),
			chunk: (text) => chunks.push(text), end() {},
		});
		expect(errors).toEqual([expect.stringContaining('Turn timed out after 550 ms')]);
		expect(JSON.parse(chunks[0]!).prompt).toBe('Follow-up');
		process.env.MAS_TURN_TIMEOUT_MS = '3000';
		const stop = new AbortController();
		const cancel = mas.ask('Wait without replying', stop, null, null, undefined, { chunk() {}, end() {} });
		void cancel.catch(() => {});
		for (let i = 0; i < 200; i++) {
			if ((await attempts()).length === 3) break;
			await Bun.sleep(5);
		}
		stop.abort(new Error('Cancelled by test'));
		await expect(cancel).rejects.toThrow('Cancelled by test');
		expect((await attempts()).map(({ modelId }) => modelId)).toEqual([primary, primary, primary]);
	}));
