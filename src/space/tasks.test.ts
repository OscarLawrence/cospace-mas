import { expect, test } from 'bun:test';
import { chmod, cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAS, type ChatIO } from '../main';
import { callTaskBridge, openTaskBridge } from './task-bridge';
import { taskApi } from './tasks';

const id = '1cbd19df-e810-43ce-8c1f-6fe687131acd';
const other = '8e3dc81a-dc6b-4140-a24b-2246b640d39b';
const token = 'host-only-test-token';
const revision = 'branch:39a00f';
const candidate = { id: 'candidate-1', gitBase: 'abc123', git: '000abc', kbBase: 'branch:003', kb: revision, summary: 'Ready' };
const activationId = 'a'.repeat(64);

test('capability invocations keep task and activation scope in the bridge and revalidate with the controller', async () => {
	const requests: unknown[] = [];
	let advertised: unknown = { authoring: true, copackInspect: activationId, internal: token };
	let draftStatus = 200;
	const metadata = { name: 'Active CoPack', manifest: { format: 1 } };
	const host = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
		const path = new URL(req.url).pathname;
		requests.push([req.method, path, req.headers.get('authorization'), req.body ? await req.json() : null]);
		if (path === '/capabilities') return Response.json(advertised);
		if (path === '/capabilities/copack-inspect') return Response.json(metadata);
		if (path === `/tasks/${id}/capability-draft`) return Response.json({ task: { id, version: 4, worktree: '/private' }, commit: 'abc123' }, { status: draftStatus });
		return new Response(null, { status: 404 });
	} });
	const api = taskApi({ MAS_TASK_URL: host.url.href, MAS_TASK_TOKEN: token })!;
	const signal = new AbortController().signal;
	const bridges: ReturnType<typeof openTaskBridge>[] = [];
	try {
		const snapshot = await api.capabilities(signal);
		expect(snapshot).toEqual({ authoring: true, copackInspect: activationId });
		const connect = (manager: boolean, selected?: string) => {
			const bridge = openTaskBridge(api, manager, selected, signal, undefined, snapshot);
			bridges.push(bridge);
			expect(JSON.stringify(bridge.config)).not.toContain(activationId);
			return (tool: string, args: unknown) => callTaskBridge(bridge.config, tool, args, signal);
		};
		const run = connect(true, id);
		const manager = connect(true);
		const worker = connect(false, id);
		const draft = { expectedVersion: 3, rationale: 'Explicitly requested by the user' };
		await expect(manager('task-capability-draft', draft)).rejects.toThrow('unavailable');
		await expect(worker('task-capability-draft', draft)).rejects.toThrow('unavailable');
		await expect(worker('copack-inspect', {})).rejects.toThrow('unavailable');
		for (const invalid of [{ ...draft, taskId: other }, { ...draft, rationale: ' \n ' }, { ...draft, rationale: 'x'.repeat(401) }, { ...draft, expectedVersion: -1 }]) {
			await expect(run('task-capability-draft', invalid)).rejects.toThrow('Invalid');
		}
		for (const invalid of [{ activationId }, { path: '/private' }]) {
			await expect(run('copack-inspect', invalid)).rejects.toThrow('Invalid');
		}
		await expect(run('task-capability-draft', draft)).resolves.toEqual({ task: { id, version: 4 }, commit: 'abc123' });
		draftStatus = 409;
		await expect(run('task-capability-draft', draft)).rejects.toThrow('409; reload current state');
		await expect(manager('copack-inspect', {})).resolves.toEqual(metadata);
		for (const next of [null, 'b'.repeat(64)]) {
			advertised = { authoring: true, copackInspect: next };
			await expect(run('copack-inspect', {})).rejects.toThrow('retry in a new turn');
		}
		advertised = { authoring: false, copackInspect: activationId };
		await expect(run('task-capability-draft', draft)).rejects.toThrow('authoring unavailable');
		advertised = { authoring: true, copackInspect: activationId.toUpperCase() };
		await expect(api.capabilities(signal)).resolves.toBeUndefined();
		const discover = ['GET', '/capabilities', null];
		expect(requests).toEqual([
			discover, discover, ['POST', `/tasks/${id}/capability-draft`, draft],
			discover, ['POST', `/tasks/${id}/capability-draft`, draft],
			discover, ['POST', '/capabilities/copack-inspect', { activationId }],
			discover, discover, discover, discover,
		].map(([method, path, body]) => [method, path, `Bearer ${token}`, body]));
	} finally {
		await Promise.all([...bridges.map(bridge => bridge.close()), host.stop(true)]);
	}
});

test('task bridge authorizes only scoped tools and forwards typed host requests', async () => {
	const requests: unknown[] = [];
	const host = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
		const { pathname: path, search } = new URL(req.url);
		requests.push([req.method, path + search, req.headers.get('authorization'), req.body ? await req.json() : null]);
		if (path.endsWith('/propose')) return new Response('private failure details', { status: 409 });
		if (path.endsWith('/branch') || req.method === 'PUT') return Response.json({ revision, private: token });
		if (path.endsWith('/search')) return Response.json({ matches: [{ slug: 'notes', title: 'Notes', private: token }], revision, scanLimited: false });
		if (path.endsWith('/pages/notes')) return Response.json({ page: { slug: 'notes', title: 'Notes', body: 'Body' }, revision });
		if (path === `/api/tasks/${id}`) return Response.json({ task: { id, version: 3, candidate: { ...candidate, internal: token } } });
		return Response.json(path === '/api/tasks' && req.method === 'GET' ? { tasks: [{ id }] } : { task: { id, version: 3 } });
	} });
	const api = taskApi({ MAS_TASK_URL: `${host.url}api/`, MAS_TASK_TOKEN: token })!;
	const signal = new AbortController().signal;
	const manager = openTaskBridge(api, true, undefined, signal);
	const worker = openTaskBridge(api, false, id, signal);
	try {
		const run = (tool: string, args: unknown) => callTaskBridge(manager.config, tool, args, signal);
		const work = (tool: string, args: unknown) => callTaskBridge(worker.config, tool, args, signal);
		await expect(work('task-list', {})).rejects.toThrow('unavailable');
		await expect(run('task-knowledge-get', { slug: 'notes' })).rejects.toThrow('unavailable');
		await expect(run('task-knowledge-status', {})).rejects.toThrow('unavailable');
		await expect(work('task-knowledge-status', { taskId: other })).rejects.toThrow('Invalid');
		await expect(work('task-knowledge-search', { query: 'notes', taskId: other })).rejects.toThrow('Invalid');
		await expect(work('task-knowledge-get', { slug: 'notes', taskId: other })).rejects.toThrow('Invalid');
		await expect(work('task-knowledge-get', { slug: '../notes' })).rejects.toThrow('Invalid');
		await expect(run('task-approve', { taskId: id })).rejects.toThrow('unavailable');
		await expect(callTaskBridge({ ...manager.config, key: 'wrong' }, 'task-list', {}, signal)).rejects.toThrow('unavailable');
		await expect(run('task-list', {})).resolves.toEqual({ tasks: [{ id }] });
		const create = { requestKey: 'key-1', title: 'Title', goal: 'Goal', acceptanceCriteria: ['Criterion'] };
		const checkpoint = { expectedVersion: 3, summary: 'Notes', nextAction: 'Next', evidence: ['Test'] };
		const review = { expectedVersion: 4, candidateId: 'candidate-1', verdict: 'pass', findings: ['Finding'] };
		const page = { title: 'n'.repeat(200), body: ' \n' + 'b'.repeat(31998), expectedRevision: revision };
		await run('task-create', create);
		await expect(run('task-get', { taskId: id })).resolves.toEqual({ task: { id, version: 3, candidate } });
		await run('task-checkpoint', { taskId: id, ...checkpoint });
		await expect(run('task-propose', { taskId: id, expectedVersion: 3, summary: 'Ready' })).rejects.toThrow('409; reload current state');
		await run('task-review', { taskId: id, ...review });
		await expect(work('task-knowledge-status', {})).resolves.toEqual({ revision });
		await expect(work('task-knowledge-search', { query: 'notes & decisions' })).resolves.toEqual({ matches: [{ slug: 'notes', title: 'Notes' }], revision, scanLimited: false });
		await expect(work('task-knowledge-get', { slug: 'notes' })).resolves.toEqual({ page: { slug: 'notes', title: 'Notes', body: 'Body' }, revision });
		for (const invalid of [{ expectedRevision: 0 }, { expectedRevision: '' }, { body: '' }, { body: '  \n' }, { body: 'b'.repeat(32001) }, { title: 'n'.repeat(201) }]) {
			await expect(work('task-knowledge-put', { slug: 'notes', ...page, ...invalid })).rejects.toThrow('Invalid');
		}
		await expect(work('task-knowledge-put', { slug: 'new-page', ...page })).resolves.toEqual({ revision });
		expect(requests).toEqual([
			['GET', '/api/tasks', null], ['POST', '/api/tasks', create], ['GET', `/api/tasks/${id}`, null],
			['POST', `/api/tasks/${id}/checkpoint`, checkpoint], ['POST', `/api/tasks/${id}/propose`, { expectedVersion: 3, summary: 'Ready' }],
			['POST', `/api/tasks/${id}/review`, review], ['GET', `/api/tasks/${id}/branch`, null], ['GET', `/api/tasks/${id}/search?q=notes+%26+decisions`, null],
			['GET', `/api/tasks/${id}/pages/notes`, null], ['PUT', `/api/tasks/${id}/pages/new-page`, page],
		].map(([method, path, body]) => [method, path, `Bearer ${token}`, body]));
	} finally {
		await Promise.all([manager.close(), worker.close(), host.stop(true)]);
	}
});

test('documentation and candidate review use separate selected-task bridges', async () => {
	const requests: unknown[] = [];
	const evidence = { version: 3, candidate, gitPatch: 'exact patch', kbChanges: [{ slug: 'notes', after: { body: 'exact text' } }] };
	const host = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
		const path = new URL(req.url).pathname;
		requests.push([req.method, path, await req.json()]);
		return Response.json(path.endsWith('/candidate-evidence') ? evidence : { commit: 'abc123' });
	} });
	const api = taskApi({ MAS_TASK_URL: host.url.href, MAS_TASK_TOKEN: token })!;
	const signal = new AbortController().signal;
	const builder = openTaskBridge(api, false, id, signal, undefined, undefined, 'docs-builder');
	const reviewer = openTaskBridge(api, false, id, signal, undefined, undefined, 'candidate-reviewer');
	const unselected = openTaskBridge(api, false, undefined, signal, undefined, undefined, 'docs-builder');
	const manager = openTaskBridge(api, true, id, signal, undefined, undefined, 'docs-builder');
	try {
		const edit = { path: 'README.md', before: 'Old', after: 'New' };
		for (const bridge of [reviewer, manager, unselected]) {
			await expect(callTaskBridge(bridge.config, 'task-docs-edit', edit, signal)).rejects.toThrow('unavailable');
		}
		for (const name of ['task-knowledge-put', 'task-candidate-review', 'run-command', 'write-file']) {
			await expect(callTaskBridge(builder.config, name, {}, signal)).rejects.toThrow('unavailable');
		}
		await expect(callTaskBridge(builder.config, 'task-docs-edit', { ...edit, taskId: other }, signal)).rejects.toThrow('Invalid');
		await expect(callTaskBridge(builder.config, 'task-docs-edit', { ...edit, path: '../README.md' }, signal)).rejects.toThrow('Invalid');
		await expect(callTaskBridge(builder.config, 'task-docs-edit', edit, signal)).resolves.toEqual({ commit: 'abc123' });
		const selection = { candidateId: candidate.id };
		await expect(callTaskBridge(reviewer.config, 'task-candidate-evidence', { ...selection, taskId: other }, signal)).rejects.toThrow('Invalid');
		await expect(callTaskBridge(reviewer.config, 'task-candidate-evidence', selection, signal)).resolves.toEqual(evidence);
		const findings = { ...selection, expectedVersion: 3, verdict: 'pass', findings: ['Both diffs checked'] };
		await callTaskBridge(reviewer.config, 'task-candidate-review', findings, signal);
		expect(requests).toEqual([
			['POST', `/tasks/${id}/docs-edit`, edit],
			['POST', `/tasks/${id}/candidate-evidence`, selection],
			['POST', `/tasks/${id}/review`, findings],
		]);
	} finally {
		await Promise.all([host.stop(true), ...[builder, reviewer, unselected, manager].map(bridge => bridge.close())]);
	}
});

test('/resume preserves scope across reconnect and trusted builder tools edit and commit in the task worktree', async () => {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), 'cospace-tasks-')));
	const worktree = join(cwd, 'task checkout');
	const stub = join(cwd, 'opencode');
	const paths: string[] = [];
	let discoveries = 0;
	let capabilities: { authoring: true; copackInspect: string | null } | undefined;
	const git = (root: string, ...args: string[]) => {
		const result = Bun.spawnSync(['git', ...args], { cwd: root });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};
	let reportedWorktree = worktree;
	const host = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
		const path = new URL(req.url).pathname;
		if (path === '/capabilities') {
			discoveries++;
			return capabilities ? Response.json(capabilities) : new Response(null, { status: 404 });
		}
		paths.push(path);
		if (path === `/tasks/${id}`) return Response.json({ task: {
			id, title: 'Important task\x1b', version: 7, worktree: reportedWorktree, internal: token,
			goal: 'Continue the work', acceptanceCriteria: ['😀'.repeat(1000), ...Array(11).fill('😀'.repeat(1000))],
		}, candidate, checkpoint: { summary: 'Saved progress', nextAction: 'Run tests', evidence: Array(12).fill('測'.repeat(400)) } });
		if (path === `/tasks/${id}/pages/notes`) return Response.json({ page: { slug: 'notes', title: 'Notes', body: 'Task memory' }, revision });
		return Response.json({ error: token }, { status: 404 });
	} });
	const env = { MAS_TASK_URL: host.url.href, MAS_TASK_TOKEN: token, MAS_FIXTURE_TASKS: '1' };
	const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
	Object.assign(process.env, env);
	try {
		await cp(join(import.meta.dir, '../../.space'), join(cwd, '.space'), { recursive: true });
		git(cwd, 'init', '-b', 'main');
		git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'Base');
		const base = git(cwd, 'rev-parse', 'HEAD');
		git(cwd, 'worktree', 'add', '-b', 'task', worktree);
		await Bun.write(stub, `#!${process.execPath}\nimport ${JSON.stringify(join(import.meta.dir, '../test-fixtures/opencode.ts'))};\n`);
		await chmod(stub, 0o755);
		const mas = new MAS(cwd);
		mas.availableAcps = [{ name: 'OpenCode', command: [stub, 'acp'] }];
		const results: any[] = [];
		const info: string[] = [];
		const errors: string[] = [];
		const io = (read: ChatIO['read']): ChatIO => ({ read, chunk() {}, end: response => results.push(JSON.parse(response)), info: message => info.push(message), error: message => errors.push(message) });
		let original: string | undefined;
		const resumed = await mas.chat(undefined, null, null, undefined, io(session => {
			if (original === undefined) { original = session; return `/resume ${id}`; }
			expect(session).not.toBe(original);
			expect(paths).toEqual([`/tasks/${id}`]);
			expect(discoveries).toBe(0);
			expect(results).toHaveLength(0);
			return null;
		}));
		expect(info.join('\n')).toContain(`Resumed task ${id}: Important task`);
		expect(info.join('\n')).not.toContain('\x1b');
		const turns = ['Delegate to builder: Read task page', 'Delegate to builder: Edit and commit task', `/resume ${other}`, 'Read task page', '/new', 'Unscoped'];
		await mas.chat(undefined, null, resumed.sessionId, undefined, io(() => {
			const next = turns.shift();
			if (next === 'Delegate to builder: Edit and commit task') capabilities = { authoring: true, copackInspect: activationId };
			if (next === 'Read task page') capabilities = { authoring: true, copackInspect: null };
			if (next === 'Unscoped') capabilities = { authoring: true, copackInspect: activationId };
			return next ?? null;
		}));
		expect(errors).toEqual(['Task API returned HTTP 404']);
		const [manager, edit, followup, fresh] = results;
		const json = manager.prompt.split('\n')[1];
		expect(Buffer.byteLength(json)).toBeLessThanOrEqual(12_000);
		expect(JSON.parse(json)).toMatchObject({ id, version: 7, candidate, checkpoint: { nextAction: 'Run tests' }, truncated: true });
		expect(manager.prompt).not.toContain(token);
		expect(manager.prompt).not.toContain(worktree);
		expect(manager.leakedCredentials).toBe(false);
		expect(manager.taskTools.tools.map(({ name }: { name: string }) => name)).toContain('task-review');
		const names = (result: typeof manager) => result.taskTools.tools.map(({ name }: { name: string }) => name);
		expect(names(manager)).not.toContain('task-capability-draft');
		expect(names(manager)).not.toContain('copack-inspect');
		expect(names(edit)).toEqual(expect.arrayContaining(['task-capability-draft', 'copack-inspect']));
		expect(edit.permission).toMatchObject({ 'space_task-capability-draft': 'allow', 'space_copack-inspect': 'allow' });
		expect(edit.instructions).toContain('explicitly requested by the user');
		expect(edit.instructions).toContain('space_task-propose to request review');
		expect(edit.instructions).toContain('Do not activate the capability or run its code');
		expect(names(followup)).toContain('task-capability-draft');
		expect(names(followup)).not.toContain('copack-inspect');
		expect(followup.permission['space_copack-inspect']).toBeUndefined();
		expect(names(fresh)).toContain('copack-inspect');
		expect(names(fresh)).not.toContain('task-capability-draft');
		expect(fresh.permission['space_task-capability-draft']).toBeUndefined();
		expect(discoveries).toBe(4);
		const builder = JSON.parse(JSON.parse(manager.delegation.content.at(-1).text).response);
		expect(builder.cwd).toBe(worktree);
		expect(builder.leakedCredentials).toBe(false);
		expect(builder.taskTools.tools.map(({ name }: { name: string }) => name).filter((name: string) => name.startsWith('task-'))).toEqual(['task-knowledge-status', 'task-knowledge-search', 'task-knowledge-get', 'task-knowledge-put']);
		expect(JSON.parse(builder.page.content[0].text)).toEqual({ page: { slug: 'notes', title: 'Notes', body: 'Task memory' }, revision });
		const editBuilder = JSON.parse(JSON.parse(edit.delegation.content.at(-1).text).response);
		expect(names(editBuilder)).not.toContain('task-capability-draft');
		expect(names(editBuilder)).not.toContain('copack-inspect');
		const { taskEdit, permission } = editBuilder;
		expect(permission).toMatchObject({ '*': 'deny', 'space_write-file': 'allow', 'space_run-command': 'allow' });
		expect(taskEdit.outside).toMatchObject({ isError: true, content: [expect.objectContaining({ text: expect.stringContaining('outside the workspace') })] });
		expect(JSON.parse(taskEdit.write.content[0].text)).toEqual({ path: 'task.txt', bytes: 12 });
		expect(JSON.parse(taskEdit.commit.content[0].text)).toMatchObject({ cwd: worktree, exitCode: 0 });
		expect(git(worktree, 'show', 'HEAD:task.txt')).toBe('task change');
		expect(git(worktree, 'rev-parse', 'HEAD^')).toBe(base);
		expect(git(cwd, 'rev-parse', 'HEAD')).toBe(base);
		expect(await Bun.file(join(cwd, 'task.txt')).exists()).toBe(false);
		expect(await Bun.file(join(cwd, 'outside-task.txt')).exists()).toBe(false);
		expect(followup.prompt).toBe('Read task page');
		expect(JSON.parse(followup.page.content[0].text).page.body).toBe('Task memory');
		expect(fresh.taskTools.tools.map(({ name }: { name: string }) => name)).not.toContain('task-knowledge-get');
		expect(fresh.instructions).toContain('create a durable task with space_task-create');
		expect(fresh.instructions).toContain('/resume <task UUID>');
		expect(paths).toEqual([`/tasks/${id}`, `/tasks/${id}`, `/tasks/${id}/pages/notes`, `/tasks/${id}`, `/tasks/${other}`, `/tasks/${id}/pages/notes`]);

		reportedWorktree = join(cwd, 'missing');
		const failed = await mas.ask('Delegate to builder: Read task page', undefined, resumed.sessionId, null, undefined, { chunk() {}, end() {} });
		expect(JSON.parse(failed.response).delegation).toMatchObject({ isError: true, content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('Task worktree is not available') })]) });
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await host.stop(true);
		await rm(cwd, { recursive: true, force: true });
	}
}, 15_000);
