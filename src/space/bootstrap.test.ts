import { expect, test } from 'bun:test';
import { chmod, cp, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareOpenCode } from '../harness/opencode';
import { prepareKilo } from '../harness/kilo';
import { loadSpace, requireDefinition } from './loader';
import { currentRevision, reloadRevision } from './revisions';
import { capabilityTools } from './task-contract';

test.skipIf(process.platform !== 'linux')('the genesis MCP server stages and validates a complete workflow and scopes tools to the selected member', async () => {
	const cwd = await mkdtemp(join(tmpdir(), 'cospace-test-'));
	async function withMcp(agent: string, check: (request: (method: string, params?: object) => Promise<any>) => Promise<void>, policy = '') {
		const child = Bun.spawn([process.execPath, join(import.meta.dir, 'mcp.ts'), cwd, agent], {
			stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
			env: { ...process.env, PATH: `${cwd}:${process.env.PATH}`, MAS_MODEL_POLICY: policy },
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
			if (reply.error) throw new Error(reply.error.message);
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
		// An older persisted revision can still list authoring and shell tools on the manager.
		const managerPath = join(cwd, '.space/agents/manager.md');
		const managerDraft = await Bun.file(managerPath).text();
		await Bun.write(managerPath, managerDraft.replace('  - delegate\n', '  - delegate\n  - create\n  - run-command\n'));
		const legacy = (await currentRevision(cwd))!;
		await Bun.write(managerPath, managerDraft);
		const manager = requireDefinition(legacy.agents, legacy.manager, 'manager');
		expect(manager.tools).toContain('create');
		const config = JSON.parse(prepareOpenCode(legacy, manager).env!.OPENCODE_CONFIG_CONTENT!);
		expect(config.agent['space-manager'].permission).toEqual({ '*': 'deny', space_delegate: 'allow' });
		expect(config.agent['space-manager'].prompt).toContain('- agent-creator:');
		const stub = join(cwd, 'opencode');
		await Bun.write(stub, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir, '../test-fixtures/opencode.ts'))}\n`);
		await chmod(stub, 0o755);
		await withMcp('manager', async (request) => {
			expect((await request('tools/list')).tools.map((tool: { name: string }) => tool.name)).toEqual(['delegate']);
			await expect(request('tools/call', { name: 'create', arguments: { kind: 'agent', id: 'unauthorized', description: 'Should fail', body: 'Should not publish.' } })).rejects.toThrow('Tool create not found');
			expect(await Bun.file(join(cwd, '.space/agents/unauthorized.md')).exists()).toBe(false);
			const delegate = (agentId: string) => request('tools/call', { name: 'delegate', arguments: { agentId, task: 'Look at the test workflow.' } });
			expect((await delegate('manager')).isError).toBe(true);
			expect((await delegate('missing-agent')).isError).toBe(true);
			const result = JSON.parse((await delegate('reviewer')).content[0].text);
			expect(result).toMatchObject({ agentId: 'reviewer', stopReason: 'end_turn' });
			expect(JSON.parse(result.response)).toMatchObject({ modeId: 'space-reviewer', prompt: 'Look at the test workflow.' });
		});
		const policy = join(cwd, 'model-policy.yaml');
		await Bun.write(policy, `version: 1
auto: on
defaultRoute: standard
connections:
  dev: { provider: test, billing: included }
  openai: { provider: openai, billing: included }
routes:
  standard: { connection: dev, model: test/standard }
  deep: { connection: dev, model: test/deep }
  reviewer-default: { connection: openai, model: openai/gpt-5.6-terra }
agents:
  reviewer: { deep: deep }
`);
		await withMcp('manager', async (request) => {
			const delegate = async (route?: string) => request('tools/call', { name: 'delegate', arguments: { agentId: 'reviewer', task: 'Review the architecture.', route } });
			for (const [route, model] of [[undefined, 'openai/gpt-5.6-terra'], ['deep', 'test/deep'], ['auto', 'test/deep']] as const) {
				const result = JSON.parse((await delegate(route)).content[0].text);
				expect(result.routing.model).toBe(model);
				expect(JSON.parse(result.response)).toMatchObject({ modelId: model, profileModel: model });
			}
			expect((await delegate('missing')).isError).toBe(true);
		}, policy);
		await withMcp('model-curator', async (request) => {
			const access = JSON.parse((await request('tools/call', { name: 'model-access', arguments: {} })).content[0].text);
			expect(access.connections).toEqual([
				{ id: 'dev', provider: 'test', billing: 'included', source: 'declared', quota: 'unknown' },
				{ id: 'openai', provider: 'openai', billing: 'included', source: 'declared', quota: 'unknown' },
			]);
		}, policy);
		await withMcp('skill-scout', async (request) => {
			const create = (input: object) => request('tools/call', { name: 'create', arguments: { description: 'Test definition', ...input } });
			const skill = { kind: 'skill', id: 'release-notes', body: 'Summarize noteworthy changes.' };
			expect((await create(skill)).isError).not.toBe(true);
			expect((await create(skill)).isError).toBe(true);
		});
		await withMcp('agent-creator', async (request) => {
			const create = (input: object) => request('tools/call', { name: 'create', arguments: { description: 'Test definition', ...input } });
			expect((await create({ kind: 'agent', id: 'releaser', description: 'Release notes: test', body: 'Write release notes.', model: 'test/model', skills: ['release-notes'] })).isError).not.toBe(true);
			expect((await create({ kind: 'command', id: 'release', body: 'Draft notes for $ARGUMENTS.', agent: 'releaser' })).isError).not.toBe(true);
			const update = (args: object) => request('tools/call', { name: 'update-agent', arguments: { agentId: 'releaser', ...args } });
			const agentPath = join(cwd, '.space/agents/releaser.md');
			const before = await Bun.file(agentPath).text();
			expect((await update({ skills: ['missing'], description: 'Must not publish' })).isError).toBe(true);
			expect(await Bun.file(agentPath).text()).toBe(before);
			expect((await update({ agentId: 'manager', tools: ['delegate', 'create'] })).isError).toBe(true);
			expect((await update({ description: 'Updated: release notes', model: null })).isError).not.toBe(true);
			const active = JSON.parse((await request('tools/call', { name: 'inspect', arguments: {} })).content[0].text);
			expect(active.agents.some(({ id }: { id: string }) => id === 'releaser')).toBe(false);
		});
		await withMcp('tool-creator', async (request) => {
			const createTool = (input: object) => request('tools/call', { name: 'create-tool', arguments: { description: 'Normalize release titles', id: 'normalize-title', implementation: 'module', assignTo: 'releaser', ...input } });
			for (const id of capabilityTools) {
				const reserved = await createTool({ id, body: 'export default () => "unused";' });
				expect(reserved.isError).toBe(true);
				expect(reserved.content[0].text).toContain(`${id} is reserved by MAS`);
			}
			expect((await createTool({ body: 'const x = 1;', inputsJson: '{}' })).isError).toBe(true);
			expect((await createTool({ body: 'export default () => "unused";', assignTo: 'manager' })).isError).toBe(true);
			expect((await loadSpace(cwd))?.tools.has('normalize-title')).toBe(false);
			expect((await loadSpace(cwd))?.agents.get('releaser')?.tools).toEqual([]);
			const tool = await createTool({ body: 'export default ({ title }) => title.toUpperCase();', inputsJson: '{"title":{"description":"Raw title"}}' });
			expect(tool.isError).not.toBe(true);
			expect(JSON.parse(tool.content[0].text).assignedTo).toBe('releaser');
			const assign = (toolId: string, agentId = 'releaser') => request('tools/call', { name: 'assign-tool', arguments: { agentId, toolId } });
			const agentPath = join(cwd, '.space/agents/releaser.md');
			const before = await Bun.file(agentPath).text();
			expect((await assign('delegate')).isError).toBe(true);
			expect((await assign('inspect', 'manager')).isError).toBe(true);
			expect(await Bun.file(agentPath).text()).toBe(before);
			expect((await assign('normalize-title')).isError).not.toBe(true);
			expect((await assign('inspect')).isError).not.toBe(true);
		});
		const space = await loadSpace(cwd);
		expect(space?.commands.get('release')?.agent).toBe('releaser');
		expect(space?.agents.get('releaser')?.skills).toEqual(['release-notes']);
		expect(space?.agents.get('releaser')).toMatchObject({ description: 'Updated: release notes', body: 'Write release notes.', tools: ['normalize-title', 'inspect'] });
		expect(space?.agents.get('releaser')?.model).toBeUndefined();
		expect(await Bun.file(join(cwd, '.space/agents/releaser.md')).text()).toContain('\nskills:\n  - release-notes\ntools:\n  - normalize-title\n');
		const published = await reloadRevision(cwd, (space) => space);
		await withMcp('releaser', async (request) => {
			expect((await request('tools/list')).tools.map((tool: { name: string }) => tool.name)).toEqual(['normalize-title', 'inspect']);
			const result = await request('tools/call', { name: 'normalize-title', arguments: { title: 'release' } });
			expect(result.content).toEqual([{ type: 'text', text: 'RELEASE' }]);
		});
		await withMcp('builder', async (request) => {
			const agent = join(published.root, 'agents/builder.md');
			const alias = join(cwd, 'alias');
			await symlink(published.root, alias);
			const before = await Bun.file(agent).text();
			const write = (path: string) => request('tools/call', { name: 'write-file', arguments: { path, content: 'new text' } });
			expect((await write(agent)).isError).toBe(true);
			expect((await write(join(alias, 'agents/builder.md'))).isError).toBe(true);
			expect(await Bun.file(agent).text()).toBe(before);
			expect((await write('project/output.txt')).isError).not.toBe(true);
			expect(await Bun.file(join(cwd, 'project/output.txt')).text()).toBe('new text');
		});
		for (const id of capabilityTools) {
			const target = join(cwd, '.space/tools', id);
			await cp(join(cwd, '.space/tools/normalize-title'), target, { recursive: true });
			await expect(loadSpace(cwd)).rejects.toThrow(`${id} is reserved by MAS`);
			await rm(target, { recursive: true });
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test('prepareKilo emits KILO_CONFIG_CONTENT with correct schema and baked model/mode', async () => {
	const cwd = await mkdtemp(join(tmpdir(), 'cospace-kilo-test-'));
	try {
		await cp(join(import.meta.dir, '../../.space'), join(cwd, '.space'), { recursive: true });
		const space = (await currentRevision(cwd))!;
		const manager = requireDefinition(space.agents, space.manager, 'manager');
		const reviewer = requireDefinition(space.agents, 'reviewer', 'reviewer');
		const model = 'openai/test-model';

		const options = prepareKilo(space, reviewer, model);
		const config = JSON.parse(options.env!.KILO_CONFIG_CONTENT!);

		expect(config.$schema).toBe('https://kilocode.ai/config.json');
		expect(config.default_agent).toBe('space-reviewer');
		expect(config.agent['space-reviewer'].model).toBe(model);
		expect(config.agent['space-manager'].model).toBe(manager.model);
		expect(config.agent['space-reviewer'].permission['space_delegate']).toBeUndefined();
		expect(config.agent['space-reviewer'].permission['space_kb-home']).toBeUndefined();
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test('prepareKilo includes MCP server when tools or KB are available', async () => {
	const cwd = await mkdtemp(join(tmpdir(), 'cospace-kilo-mcp-test-'));
	try {
		await cp(join(import.meta.dir, '../../.space'), join(cwd, '.space'), { recursive: true });
		const space = (await currentRevision(cwd))!;
		const manager = requireDefinition(space.agents, space.manager, 'manager');

		const options = prepareKilo(space, manager);
		expect(options.mcpServers).toBeDefined();
		const mcpServers = options.mcpServers!;
		expect(mcpServers.length).toBeGreaterThan(0);
		expect(mcpServers[0]?.name).toBe('space');
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
