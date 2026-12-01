import type { ActiveSession, SessionId } from '@agentclientprotocol/sdk';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { installedAgentPresets, type AgentPreset } from './acp/agents';
import { agentEnvironment, untilAborted, withAgentSession } from './acp/session';
import { prepareOpenCode } from './harness/opencode';
import { prepareKilo } from './harness/kilo';
import { prepareAgy } from './harness/agy';
import { isDelegationTool, requireDefinition, toolsForAgent, type SpaceAgent } from './space/loader';
import { fallbackRoutes, loadModelPolicy, routeDelegation, UnavailableModel, type Decision } from './space/model-routing';
import { currentRevision, reloadRevision, type SpaceRevision } from './space/revisions';
import { workflowPrompt } from './space/workflow';
import { openTaskBridge } from './space/task-bridge';
import { taskApi, taskId, taskPrompt, type TaskSnapshot } from './space/tasks';
import { canFallback, failureMessage, sendPrompt, turnDeadline, type TurnOutput } from './turn';

type AuthStop = AbortController | AbortSignal;
type AuthAgent = AgentPreset | string | null;

function isAuthStop(value: unknown): value is AuthStop {
	return value instanceof AbortController || value instanceof AbortSignal;
}

export type ChatIO = TurnOutput & {
	read(sessionId: SessionId): string | null | Promise<string | null>;
	info(message: string): void;
	error(message: string): void;
};

const terminal: ChatIO = {
	read: () => prompt('You: '),
	info: console.log,
	error: console.error,
	chunk(text, first) {
		if (first) process.stdout.write('Agent: ');
		process.stdout.write(text);
	},
	end(response, stopReason) {
		if (response && !response.endsWith('\n')) process.stdout.write('\n');
		if (stopReason !== 'end_turn') console.error(`Turn stopped: ${stopReason}`);
	},
};

export class MAS {
	availableAcps: AgentPreset[];
	private readonly activeTasks = new Map<SessionId, { id: string; pending?: string }>();

	constructor(public cwd: string = process.cwd(), private readonly pinnedSpace?: SpaceRevision) {
		this.availableAcps = installedAgentPresets();
	}

	private static spaceCapableHarnesses = new Set(['OpenCode', 'Kilo', 'Antigravity']);

	private static prepareForHarness(harness: AgentPreset, space: SpaceRevision, agent: SpaceAgent, model: string, bridge?: ReturnType<typeof openTaskBridge>, workdir?: string) {
		switch (harness.name) {
			case 'OpenCode':
				return prepareOpenCode(space, agent, model, bridge?.config, workdir);
			case 'Kilo':
				return prepareKilo(space, agent, model, bridge?.config, workdir);
			case 'Antigravity':
				return prepareAgy(space, agent, model, bridge?.config, workdir);
			default:
				throw new Error(`No .space adapter for ${harness.name}`);
		}
	}

	private resolveAgent(acp: AgentPreset | string | null): AgentPreset {
		if (acp !== null && typeof acp !== 'string') return acp;

		const agent =
			acp === null
				? this.availableAcps[0]
				: this.availableAcps.find(({ name }) => name === acp);
		if (!agent) {
			throw new Error(
				acp === null ? 'No ACP agents available' : `Unknown ACP agent: ${acp}`,
			);
		}
		return agent;
	}

	private resolveAuthAgent(acp: AuthAgent): AgentPreset {
		if (acp !== null && typeof acp !== 'string') return acp;

		const agent =
			acp === null
				? this.availableAcps.find(({ authCmd }) => authCmd)
				: this.availableAcps.find(({ name }) => name === acp);
		if (!agent) {
			throw new Error(
				acp === null
					? 'No installed ACP agents have an auth command (authCmd)'
					: `Unknown ACP agent: ${acp}`,
			);
		}
		return agent;
	}

	private prepare(
		acp: AgentPreset | string | null,
		space: SpaceRevision | null,
		agentId?: string,
	) {
		if (!space) {
			if (agentId)
				throw new Error('Selecting a team agent requires a .space workspace');
			return {
				harness: this.resolveAgent(acp),
				options: undefined,
				agent: undefined,
			};
		}
		const agent = requireDefinition(
			space.agents,
			agentId ?? space.manager,
			'agent',
		);
		const harness =
			acp === null
				? this.availableAcps.find(({ name }) => MAS.spaceCapableHarnesses.has(name))
				: this.resolveAgent(acp);
		if (!harness) throw new Error('Install OpenCode, Kilo, or Antigravity to run this .space team');
		if (!MAS.spaceCapableHarnesses.has(harness.name))
			throw new Error(`No .space adapter for ${harness.name}`);
		return { harness, options: undefined, agent };
	}

	private async runTurn(
		space: SpaceRevision | null, agent: SpaceAgent | undefined, harness: AgentPreset,
		prompt: string, parent: AbortSignal, sessionId: SessionId | undefined, output: TurnOutput, route?: string,
		selectedTask?: string, taskContext?: string, workdir?: string,
	) {
		const { signal, close } = turnDeadline(parent);
		const problems: string[] = [];
		const attempted = new Set<string | undefined>();
		let previous: string | undefined;
		const label = agent?.id ?? harness.name;
		let bridge: ReturnType<typeof openTaskBridge> | undefined;
		try {
			if (space && agent) {
				const manager = agent.id === space.manager;
				const api = manager || selectedTask ? taskApi() : undefined;
				if (selectedTask && !api) throw new Error('Active task requires the configured task API');
				const capabilities = manager ? await api?.capabilities(signal) : undefined;
				const access = !manager && selectedTask ? await api?.pilotAccess(selectedTask, agent.id, signal) : undefined;
				if (api) bridge = openTaskBridge(api, manager, selectedTask, signal,
					selectedTask && manager && toolsForAgent(space, agent).some(isDelegationTool) ? async ({ agentId, task, route }, stop) => {
					const info: string[] = [];
					try {
						const snapshot = await api.snapshot(selectedTask, stop);
						const worker = new MAS(space.cwd, space);
						worker.availableAcps = this.availableAcps;
						const result = await worker.delegate(agentId, task, route, stop,
								{ chunk() {}, end() {}, info: message => info.push(message) }, snapshot);
							return { result, info };
						} catch (error) { return { error: failureMessage(error), info }; }
					} : undefined, capabilities, agent.taskRole, access && { agent: agent.id, access });
			}
			const policy = agent ? await untilAborted(signal, () => loadModelPolicy()) : undefined;
			const candidates = [
				{ check: () => routeDelegation(policy, { agentId: label, model: agent?.model, task: prompt, route }, signal) },
				...fallbackRoutes(policy, label, signal),
			];
			for (const candidate of candidates) {
				signal.throwIfAborted();
				if ('model' in candidate && attempted.has(candidate.model)) continue;
				let routing: Decision;
				try {
					routing = await untilAborted(signal, candidate.check);
				} catch (error) {
					signal.throwIfAborted();
					if (!(error instanceof UnavailableModel)) throw error;
					problems.push(error.message);
					continue;
				}
				signal.throwIfAborted();
				attempted.add(routing.model);
				const model = routing.model ?? 'harness default';
				if (problems.length) output.info?.(`${label}: switching ${previous ? `from ${previous} ` : ''}to ${model} (${problems.join('; ')})`);
				previous = model;
				let started = false;
				try {
					const options = space && agent ? { ...MAS.prepareForHarness(harness, space, agent, model, bridge, workdir), harness } : undefined;
					return await withAgentSession(harness.command, signal, async (session) => ({
						...await sendPrompt(session, taskContext ? taskPrompt(taskContext, prompt) : prompt, output, signal, () => { started = true; }),
						sessionId: session.sessionId, routing,
					}), workdir ?? this.cwd, sessionId, options);
				} catch (error) {
					signal.throwIfAborted();
					problems.push(`${model}: ${failureMessage(error)}`);
					if (started) {
						problems.push('Not retried because the turn already produced a reply or started a tool call');
						break;
					}
					if (!canFallback(error)) break;
				}
			}
			throw new Error(problems.join('; '));
		} catch (error) {
			parent.throwIfAborted();
			throw new Error(`${label} turn failed${signal.aborted && previous ? ` on ${previous}` : ''}: ${failureMessage(error)}`, { cause: error });
		} finally {
			await bridge?.close();
			close();
		}
	}

	public async delegate(agentId: string, task: string, route: string | undefined, signal: AbortSignal, output?: TurnOutput, selected?: TaskSnapshot) {
		const space = this.pinnedSpace;
		if (!space || agentId === space.manager) throw new Error('Delegate to a specialist, not the manager');
		const { agent, harness } = this.prepare(null, space, agentId);
		let workdir: string | undefined;
		if (selected) {
			const path = selected.worktree;
			if (!path || !isAbsolute(path) || path.includes('\0')) throw new Error('Host did not report an absolute task worktree path');
			workdir = await realpath(path).catch(() => undefined);
			if (!workdir || !(await stat(workdir).catch(() => undefined))?.isDirectory() || workdir === await realpath(space.cwd)) {
				throw new Error('Task worktree is not available as a separate directory in the MAS container');
			}
		}
		const { response, stopReason, routing } = await this.runTurn(space, agent, harness, task, signal, undefined, output ?? { chunk() {}, end() {} }, route, selected?.id, selected?.context, workdir);
		return { agentId, response, stopReason, routing };
	}

	/**
	 * Run an agent's interactive auth CLI, forwarding terminal I/O and aborting
	 * the child when `stop` is cancelled. Accepts (stop, acp) or (acp, stop).
	 */
	public async auth(
		first: AuthStop | AuthAgent = null,
		second: AuthStop | AuthAgent = null,
	): Promise<void> {
		const stop = isAuthStop(first) ? first : isAuthStop(second) ? second : null;
		const acp = first && !isAuthStop(first)
			? first
			: isAuthStop(second) ? null : second;
		const signal =
			stop instanceof AbortController
				? stop.signal
				: (stop ?? new AbortController().signal);
		signal.throwIfAborted();

		const agent = this.resolveAuthAgent(acp);
		const authCmd = agent.authCmd;
		if (!authCmd)
			throw new Error(`${agent.name} has no auth command (authCmd)`);
		const [executable, ...args] = authCmd;
		const binary = Bun.which(executable);
		if (!binary) throw new Error(`Executable not found: ${executable}`);

		const child = Bun.spawn([binary, ...args], {
			cwd: resolve(this.cwd),
			env: agentEnvironment(),
			stdin: 'inherit',
			stdout: 'inherit',
			stderr: 'inherit',
			signal,
		});
		const exitCode = await child.exited;
		if (!signal.aborted && exitCode !== 0)
			throw new Error(`${agent.name} auth exited with code ${exitCode}`);
	}

	public async ask(
		question: string,
		stop: AbortController | AbortSignal = new AbortController(),
		session: ActiveSession | SessionId | null = null,
		acp: AgentPreset | string | null = null,
		agentId?: string,
		output: TurnOutput = terminal,
	): Promise<{
		response: string;
		session: ActiveSession | null;
		sessionId: SessionId;
	}> {
		const signal = stop instanceof AbortController ? stop.signal : stop;
		signal.throwIfAborted();
		if (session !== null && typeof session !== 'string') {
			const deadline = turnDeadline(signal);
			try {
				const { response } = await sendPrompt(session, question, output, deadline.signal);
				return { response, session, sessionId: session.sessionId };
			} finally { deadline.close(); }
		}

		const space = this.pinnedSpace ?? await currentRevision(this.cwd);
		const { harness, agent } = this.prepare(acp, space, agentId);
		const selected = session ? this.activeTasks.get(session) : undefined;
		if (selected && (!space || agent?.id !== space.manager || !taskApi())) throw new Error('Task sessions require the configured space manager');
		const result = await this.runTurn(space, agent, harness, workflowPrompt(question, space, agent), signal, session ?? undefined, output, undefined, selected?.id, selected?.pending);
		if (selected) delete selected.pending;
		return { response: result.response, session: null, sessionId: result.sessionId };
	}

	public async chat(
		stop: AbortController = new AbortController(),
		acp: AgentPreset | string | null = null,
		sessionId: SessionId | null = null,
		agentId?: string,
		io: ChatIO = terminal,
	): Promise<{ sessionId: SessionId | null }> {
		if (stop.signal.aborted) return { sessionId: null };

		const prepare = (space: SpaceRevision | null) => ({ space, ...this.prepare(acp, space, agentId) });
		let current = prepare(this.pinnedSpace ?? await currentRevision(this.cwd));
		const { harness } = current;
		let selected = sessionId ? this.activeTasks.get(sessionId) : undefined;
		const canResume = () => current.space && current.agent?.id === current.space.manager;
		if (selected && (!canResume() || !taskApi())) throw new Error('Task sessions require the configured space manager');
		io.info(`Connected to ${current.agent ? `${current.agent.id} via ` : ''}${harness.name}. ${current.space ? 'Type /reload to apply changes or /exit to quit.' : 'Type /exit to quit.'}`);
		if (canResume() && taskApi()) io.info('Use /resume <task UUID> to start a fresh chat for a task.');
		if (current.space && current.agent?.id === current.space.manager && current.space.commands.size)
			io.info(`Manager workflows: ${[...current.space.commands.keys()].map((id) => `/${id}`).join(', ')}`);

		try {
			if (!MAS.spaceCapableHarnesses.has(harness.name)) {
				// Other ACP agents may not support resuming between turns.
				const lifetime = new AbortController();
				await withAgentSession(harness.command, AbortSignal.any([stop.signal, lifetime.signal]), async (session) => {
					sessionId = session.sessionId;
					while (!stop.signal.aborted) {
						const input = await io.read(session.sessionId);
						if (stop.signal.aborted || input === null || input.trim() === '/exit') break;
						const deadline = turnDeadline(stop.signal);
						try { await sendPrompt(session, input, io, deadline.signal); }
						catch (error) {
							if (stop.signal.aborted) break;
							io.error(`Turn failed: ${failureMessage(error)}`);
							if (deadline.signal.aborted) { lifetime.abort(); break; }
						} finally { deadline.close(); }
					}
				}, this.cwd, sessionId ?? undefined).catch((error) => {
					if (!lifetime.signal.aborted) throw error;
				});
				return { sessionId };
			}

			// Create or validate the conversation before advertising readiness, but
			// choose and validate the model only when a turn is actually submitted.
			const openSession = async (id?: SessionId) => {
				const setup = turnDeadline(stop.signal);
				const { options } = current;
				const sessionOptions = options ? { ...options as Record<string, unknown>, modelId: undefined, harness } : undefined;
				try {
					return await withAgentSession(harness.command, setup.signal, async (session) => session.sessionId,
						this.cwd, id, sessionOptions);
				} finally { setup.close(); }
			};
			sessionId = await openSession(sessionId ?? undefined);
			if (selected) io.info(`Active task ${selected.id}.`);
			while (!stop.signal.aborted) {
				const input = await io.read(sessionId);
				if (stop.signal.aborted || input === null || input.trim() === '/exit') break;
				const { space, agent } = current;
				const [command, argument, ...extra] = input.trim().split(/\s+/);
				if (command === '/resume' || command === '/new') {
					try {
						if (command === '/new') {
							if (argument) throw new Error('Usage: /new');
							sessionId = await openSession();
							selected = undefined;
							io.info('Started a new conversation.');
						} else {
							const id = taskId.safeParse(argument);
							if (!id.success || extra.length) throw new Error('Usage: /resume <task UUID>');
							const api = canResume() ? taskApi() : undefined;
							if (!api) throw new Error('/resume requires a space manager with task integration configured');
							const snapshot = await api.snapshot(id.data, stop.signal);
							sessionId = await openSession();
							selected = { id: snapshot.id, pending: snapshot.context };
							this.activeTasks.set(sessionId, selected);
							io.info(`Resumed task ${snapshot.label} in a fresh conversation.`);
						}
					} catch (error) { if (!stop.signal.aborted) io.error(failureMessage(error)); }
					continue;
				}
				if (space && input.trim() === '/reload') {
					try {
						current = await reloadRevision(this.cwd, revision => {
							const next = prepare(revision);
							if (selected && next.agent?.id !== next.space?.manager) throw new Error('Active task chat requires the space manager');
							return next;
						});
						io.info(`Reloaded session ${sessionId}.`);
					} catch (error) { io.error(`Could not reload .space: ${failureMessage(error)}`); }
					continue;
				}
				try {
					await this.runTurn(space, agent, harness, workflowPrompt(input, space, agent), stop.signal, sessionId, io, undefined, selected?.id, selected?.pending);
					if (selected) delete selected.pending;
				} catch (error) {
					if (!stop.signal.aborted) io.error(failureMessage(error));
				}
			}
		} catch (error) {
			if (!stop.signal.aborted) throw error;
		}
		return { sessionId };
	}
}
