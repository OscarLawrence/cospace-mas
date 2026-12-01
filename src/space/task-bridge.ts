import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { id, text } from './loader';
import { knowledgeTaskTools, managerTaskTools, taskRoles } from './task-contract';
import { boundedJson, pilotAccessSchema, type PilotAccess, type TaskApi, type TaskCapabilities, type TaskTool } from './tasks';

export const delegationInput = z.strictObject({ agentId: id, task: text,
	route: id.optional().describe('Approved one-run model route alias, or auto if enabled. Omit to use the agent default.'),
});
type Delegate = (input: z.infer<typeof delegationInput>, signal: AbortSignal) => Promise<unknown>;
export const taskBridgeSchema = z.strictObject({
	url: z.url(), key: z.string(), selected: z.boolean(), delegation: z.boolean(),
	authoring: z.boolean().optional(), copackInspect: z.boolean().optional(),
	taskRole: z.enum(taskRoles).optional(),
	pilot: pilotAccessSchema.optional(),
});
export type TaskBridge = z.infer<typeof taskBridgeSchema>;
export function availableTaskTools(manager: boolean, { selected, authoring, copackInspect, taskRole, pilot }: Omit<TaskBridge, 'url' | 'key' | 'delegation'>): TaskTool[] {
	const tools: TaskTool[] = [...(manager ? managerTaskTools : []), ...(selected ? knowledgeTaskTools : [])];
	if (!manager && selected && (taskRole || pilot)) {
		tools.splice(tools.indexOf('task-knowledge-put'), 1);
		if (pilot) {
			if (pilot.patch) tools.push('task-patch');
			if (pilot.review || pilot.approve || pilot.merge) tools.push('task-candidate-evidence');
			if (pilot.review) tools.push('task-candidate-review');
			if (pilot.approve) tools.push('task-approve');
			if (pilot.merge) tools.push('task-merge');
		} else {
			if (taskRole === 'docs-builder') tools.push('task-docs-edit');
			if (taskRole === 'candidate-reviewer') tools.push('task-candidate-evidence', 'task-candidate-review');
		}
	}
	if (manager && selected && authoring) tools.push('task-capability-draft');
	if (manager && copackInspect) tools.push('copack-inspect');
	return tools;
}

/** Keep host credentials in MAS. The stdio child receives only a turn-local,
 * loopback capability whose tool allowlist and task selection are fixed here. */
export function openTaskBridge(api: TaskApi, manager: boolean, selected: string | undefined, signal: AbortSignal, delegate?: Delegate,
	capabilities?: TaskCapabilities, taskRole?: TaskBridge['taskRole'], assignment?: { agent: string; access: PilotAccess }) {
	// Leave room for JSON escaping a full 32,000-character Markdown body.
	const bodyLimit = 256 * 1024;
	const key = randomBytes(32).toString('hex');
	const secret = Buffer.from(`Bearer ${key}`);
	const advertised = manager && capabilities ? { ...capabilities } : undefined;
	const flags = { selected: selected !== undefined, authoring: advertised?.authoring === true, copackInspect: !!advertised?.copackInspect,
		taskRole: !manager && selected ? taskRole : undefined, pilot: !manager && selected ? assignment?.access : undefined };
	const allowed = new Set<string>(availableTaskTools(manager, flags));
	const lifetime = new AbortController();
	const server = Bun.serve({
		hostname: '127.0.0.1', port: 0, maxRequestBodySize: bodyLimit, idleTimeout: 0,
		async fetch(req) {
			const auth = Buffer.from(req.headers.get('authorization') ?? '');
			if (req.method !== 'POST' || auth.length !== secret.length || !timingSafeEqual(auth, secret)) return new Response(null, { status: 404 });
			const tool = new URL(req.url).pathname.slice(1);
			if (!allowed.has(tool) && !(delegate && tool === 'delegate')) return new Response(null, { status: 404 });
			const stop = AbortSignal.any([signal, req.signal, lifetime.signal]);
			try {
				stop.throwIfAborted();
				const input = await boundedJson(req, bodyLimit);
				const value = delegate && tool === 'delegate'
					? await delegate(delegationInput.parse(input), stop)
					: await api.execute(tool as TaskTool, input, selected, stop, advertised, flags.pilot ? assignment?.agent : undefined);
				return Response.json({ value });
			} catch (error) {
				return Response.json({ error: stop.aborted ? 'Task tool cancelled' : error instanceof z.ZodError ? 'Invalid task tool input' : error instanceof Error ? error.message : 'Task tool failed' });
			}
		},
	});
	return {
		config: { url: server.url.href, key, ...flags, delegation: !!delegate },
		close: () => { lifetime.abort(); return server.stop(true); },
	};
}

export async function callTaskBridge(bridge: TaskBridge, tool: string, input: unknown, signal: AbortSignal) {
	const response = await fetch(new URL(tool, bridge.url), {
		method: 'POST', redirect: 'error', signal,
		headers: { authorization: `Bearer ${bridge.key}`, 'content-type': 'application/json' }, body: JSON.stringify(input),
	}).catch(() => { signal.throwIfAborted(); throw new Error('Task tool connection closed'); });
	if (!response.ok) throw new Error('Task tool unavailable');
	const result = await response.json() as { value?: unknown; error?: string };
	if (result.error) throw new Error(result.error);
	return result.value;
}
