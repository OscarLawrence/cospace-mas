import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { id, modelId } from './loader';
import { readSubscription, subscriptionSource, type Subscription } from './subscriptions';

const policySchema = z.strictObject({
	version: z.literal(1),
	auto: z.enum(['off', 'shadow', 'on']).default('off'),
	allowMetered: z.boolean().default(false),
	defaultRoute: id.optional(),
	connections: z.record(id, z.strictObject({
		provider: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
		billing: z.enum(['included', 'free', 'metered', 'unknown']),
		plan: z.string().regex(/^[a-zA-Z0-9 _.-]{1,60}$/).optional(),
		telemetry: subscriptionSource.optional(),
		quotaBucket: z.string().regex(/^[a-zA-Z0-9_.-]{1,80}$/).optional(),
		autoReservePercent: z.number().min(0).max(100).default(0),
	})),
	routes: z.record(id, z.strictObject({ connection: id, model: modelId })),
	agents: z.record(id, z.strictObject({
		fast: id.optional(), deep: id.optional(), fallbacks: z.array(id).max(3).default([]),
	})).default({}),
});

type Policy = z.infer<typeof policySchema>;
type Route = Policy['routes'][string];
const own = <T>(record: Record<string, T>, key: string) => Object.hasOwn(record, key) ? record[key] : undefined;

export function parseModelPolicy(input: unknown): Policy {
	const policy = policySchema.parse(input);
	const providers = Object.values(policy.connections).map(({ provider }) => provider);
	if (new Set(providers).size !== providers.length) throw new Error('Each connection must have a distinct OpenCode provider ID');
	for (const [alias, route] of Object.entries(policy.routes)) {
		if (alias === 'auto') throw new Error('Route alias auto is reserved');
		if (own(policy.connections, route.connection)?.provider !== route.model.split('/')[0]) {
			throw new Error(`Route ${alias} must use its connection's OpenCode provider ID`);
		}
	}
	for (const alias of [policy.defaultRoute, ...Object.values(policy.agents).flatMap(({ fast, deep, fallbacks }) => [fast, deep, ...fallbacks])]) {
		if (alias !== undefined && !own(policy.routes, alias)) throw new Error(`Unknown model route: ${alias}`);
	}
	return policy;
}

export async function loadModelPolicy(path = process.env.MAS_MODEL_POLICY) {
	if (!path) return undefined;
	if (!isAbsolute(path)) throw new Error('MAS_MODEL_POLICY must be an absolute path');
	try {
		return parseModelPolicy(Bun.YAML.parse(await Bun.file(path).text()));
	} catch (cause) {
		throw new Error('Invalid MAS_MODEL_POLICY; check the operator configuration', { cause });
	}
}

function subscribe(policy: Policy, connectionId: string, signal?: AbortSignal) {
	const connection = policy.connections[connectionId]!;
	return readSubscription(connection.telemetry, connection.plan, signal);
}

export async function modelAccess(policy: Policy | undefined, signal?: AbortSignal) {
	if (!policy) return { configured: false, connections: [], routes: [] };
	return {
		configured: true,
		allowMetered: policy.allowMetered,
		auto: policy.auto,
		connections: await Promise.all(Object.entries(policy.connections).map(async ([id, { provider, billing }]) => ({
			id, provider, billing, ...await subscribe(policy, id, signal),
		}))),
		routes: Object.entries(policy.routes).map(([alias, route]) => ({ alias, ...route })),
	};
}

// Only classify clear cases. A vague task gets the role's usual model.
export function classifyTask(task: string): 'fast' | 'deep' | undefined {
	if (task.length > 1800 || /\b(architect(?:ure)?|trade-?offs?|root cause|race condition|design review|complex migration)\b/i.test(task)) return 'deep';
	if (task.length <= 350 && /^\s*(?:summari[sz]e|list|format|rename|extract|sort|count)\b/i.test(task)) return 'fast';
}

export type Decision = {
	model?: string;
	route?: string;
	connection?: string;
	reason: string;
	shadow?: { route: string; model: string; tier: 'fast' | 'deep' };
};

export class UnavailableModel extends Error {}

function routeAvailability(policy: Policy, signal?: AbortSignal) {
	const reads = new Map<string, Promise<Subscription>>();
	return async (route: Route, automatic = false) => {
		signal?.throwIfAborted();
		const connection = policy.connections[route.connection]!;
		if (!policy.allowMetered && (connection.billing === 'metered' || connection.billing === 'unknown')) return 'billing policy blocks this connection';
		if (!connection.telemetry) return;
		const read = reads.get(route.connection) ?? subscribe(policy, route.connection, signal);
		reads.set(route.connection, read);
		const { quota } = await read;
		signal?.throwIfAborted();
		if (quota === 'unknown') return;
		const windows = quota.filter(({ bucket }) => connection.telemetry?.kind === 'claude-statusline' || bucket === (connection.quotaBucket ?? 'codex'));
		if (windows.some(({ usedPercent }) => usedPercent >= 100)) return 'reported subscription allowance is exhausted';
		if (automatic && windows.some(({ usedPercent }) => 100 - usedPercent < connection.autoReservePercent)) return 'reported allowance is below the automatic routing reserve';
	};
}

export function fallbackRoutes(policy: Policy | undefined, agentId: string, signal: AbortSignal) {
	if (!policy) return [];
	return (own(policy.agents, agentId)?.fallbacks ?? []).map((alias) => {
		const route = policy.routes[alias]!;
		return {
			model: route.model,
			async check(): Promise<Decision> {
				const problem = await routeAvailability(policy, signal)(route, true);
				if (problem) throw new UnavailableModel(`Fallback route ${alias}: ${problem}`);
				return { model: route.model, route: alias, connection: route.connection, reason: 'configured fallback' };
			},
		};
	});
}

export async function routeDelegation(
	policy: Policy | undefined,
	input: { agentId: string; model?: string; route?: string; task: string },
	signal?: AbortSignal,
): Promise<Decision> {
	if (!policy) {
		if (input.route) throw new Error('Model overrides require MAS_MODEL_POLICY');
		return { model: input.model, reason: input.model ? 'agent default' : 'harness default' };
	}
	const unavailable = routeAvailability(policy, signal);
	const decision = (alias: string, route: Route, reason: string) => ({ model: route.model, route: alias, connection: route.connection, reason });
	if (input.route && input.route !== 'auto') {
		const route = own(policy.routes, input.route);
		if (!route) throw new Error(`Unknown model route: ${input.route}`);
		const problem = await unavailable(route);
		if (problem) throw new Error(`Model route ${input.route}: ${problem}`);
		return decision(input.route, route, 'explicit delegation override');
	}
	const defaultAlias = input.model
		? Object.entries(policy.routes).find(([, { model }]) => model === input.model)?.[0]
		: policy.defaultRoute;
	let reason = input.model ? 'agent default' : 'space default';
	let shadow: Decision['shadow'];
	if (input.route === 'auto') {
		if (policy.auto === 'off') throw new Error('Automatic model routing is disabled');
		const tier = classifyTask(input.task);
		const alias = tier && own(policy.agents, input.agentId)?.[tier];
		if (tier && alias) {
			const route = policy.routes[alias]!;
			const problem = await unavailable(route, true);
			if (problem) reason += ` (auto ${tier} unavailable: ${problem})`;
			else if (policy.auto === 'on') return decision(alias, route, `local rules: ${tier}`);
			else shadow = { route: alias, model: route.model, tier };
		} else {
			reason += ' (no automatic match)';
		}
	}
	if (!defaultAlias) throw new Error('No approved default model route for this agent');
	const route = policy.routes[defaultAlias]!;
	const problem = await unavailable(route);
	if (problem) throw new UnavailableModel(`Default model route ${defaultAlias}: ${problem}`);
	return { ...decision(defaultAlias, route, reason), ...(shadow && { shadow }) };
}
