import { expect, test } from 'bun:test';
import { chmod, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentPreset } from '../acp/agents';
import { MAS } from '../main';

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
