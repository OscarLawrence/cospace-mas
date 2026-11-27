import { expect, test } from 'bun:test';
import { chmod, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSpace } from './loader';

test('the genesis MCP server creates a complete workflow and scopes tools to the selected member', async () => {
	const cwd = await mkdtemp(join(tmpdir(), 'cospace-test-'));
	async function withMcp(agent: string, check: (request: (method: string, params?: object) => Promise<any>) => Promise<void>) {
		const child = Bun.spawn([process.execPath, join(import.meta.dir, 'mcp.ts'), cwd, agent], {
			stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
			env: { ...process.env, PATH: `${cwd}:${process.env.PATH}` },
		});
		const output = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
		let buffer = '';
		let id = 0;
		const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
		async function request(method: string, params?: object) {
			send({ id: ++id, method, params });
			while (!buffer.includes('\n')) {
				const chunk = await output.read();
				if (chunk.done) throw new Error('MCP server exited before replying');
				buffer += chunk.value;
			}
			const end = buffer.indexOf('\n');
			const reply = JSON.parse(buffer.slice(0, end));
			buffer = buffer.slice(end + 1);
			expect(reply.id).toBe(id);
			expect(reply.error).toBeUndefined();
			return reply.result;
		}
		try {
			await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
			send({ method: 'notifications/initialized' });
			await check(request);
		} finally {
			child.kill();
			await child.exited;
		}
	}
	try {
		await cp(join(import.meta.dir, '../../.space'), join(cwd, '.space'), { recursive: true });
		const stub = join(cwd, 'opencode');
		await Bun.write(stub, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir, '../test-fixtures/opencode.ts'))}\n`);
		await chmod(stub, 0o755);
		await withMcp('manager', async (request) => {
			expect((await request('tools/list')).tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(['create', 'create-tool', 'delegate', 'inspect']));
			const delegate = (agentId: string) => request('tools/call', { name: 'delegate', arguments: { agentId, task: 'Look at the test workflow.' } });
			expect((await delegate('manager')).isError).toBe(true);
			expect((await delegate('missing-agent')).isError).toBe(true);
			const result = JSON.parse((await delegate('reviewer')).content[0].text);
			expect(result).toMatchObject({ agentId: 'reviewer', stopReason: 'end_turn' });
			expect(JSON.parse(result.response)).toMatchObject({ modeId: 'space-reviewer', prompt: 'Look at the test workflow.' });
			const create = (input: object) => request('tools/call', { name: 'create', arguments: { description: 'Test definition', ...input } });
			const skill = { kind: 'skill', id: 'release-notes', body: 'Summarize noteworthy changes.' };
			expect((await create(skill)).isError).not.toBe(true);
			expect((await create(skill)).isError).toBe(true);
			expect((await create({ kind: 'agent', id: 'releaser', description: 'Release notes: test', body: 'Write release notes.', model: 'test/model', skills: ['release-notes'] })).isError).not.toBe(true);
			const createTool = (input: object) => request('tools/call', { name: 'create-tool', arguments: { description: 'Normalize release titles', id: 'normalize-title', implementation: 'module', assignTo: 'releaser', ...input } });
			expect((await createTool({ body: 'const x = 1;', inputsJson: '{}' })).isError).toBe(true);
			const tool = await createTool({ body: 'export default ({ title }) => title.toUpperCase();', inputsJson: '{"title":{"description":"Raw title"}}' });
			expect(tool.isError).not.toBe(true);
			expect(JSON.parse(tool.content[0].text).assignedTo).toBe('releaser');
			expect((await create({ kind: 'command', id: 'release', body: 'Draft notes for $ARGUMENTS.', agent: 'releaser' })).isError).not.toBe(true);
		});
		const space = await loadSpace(cwd);
		expect(space?.commands.get('release')?.agent).toBe('releaser');
		expect(space?.agents.get('releaser')?.skills).toEqual(['release-notes']);
		expect(space?.agents.get('releaser')?.model).toBe('test/model');
		expect(await Bun.file(join(cwd, '.space/agents/releaser.md')).text()).toContain('\nskills:\n  - release-notes\ntools:\n  - normalize-title\n');
		await withMcp('releaser', async (request) => {
			expect((await request('tools/list')).tools.map((tool: { name: string }) => tool.name)).toEqual(['normalize-title']);
			const result = await request('tools/call', { name: 'normalize-title', arguments: { title: 'release' } });
			expect(result.content).toEqual([{ type: 'text', text: 'RELEASE' }]);
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
