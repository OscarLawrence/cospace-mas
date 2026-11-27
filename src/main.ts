import type { ActiveSession, SessionId } from '@agentclientprotocol/sdk';
import { resolve } from 'node:path';
import { installedAgentPresets, type AgentPreset } from './acp/agents';
import { runPrompt, withAgentSession, type AgentSession } from './acp/session';
import { prepareOpenCode } from './harness/opencode';
import { loadSpace, requireDefinition, type Space } from './space/loader';
import { workflowPrompt } from './space/workflow';

type AuthStop = AbortController | AbortSignal;
type AuthAgent = AgentPreset | string | null;

function isAuthStop(value: unknown): value is AuthStop {
	return value instanceof AbortController || value instanceof AbortSignal;
}

type TurnOutput = {
	chunk(text: string, first: boolean): void;
	end(response: string, stopReason: string): void;
};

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

async function sendPrompt(
	session: AgentSession,
	prompt: string,
	output: TurnOutput,
): Promise<string> {
	if (!prompt.trim()) return '';

	let response = '';
	const stopReason = await runPrompt(session, prompt, (update) => {
		if (
			update.sessionUpdate !== 'agent_message_chunk' ||
			update.content.type !== 'text'
		) {
			return;
		}
		const { text } = update.content;
		if (!text) return;

		output.chunk(text, !response);
		response += text;
	});

	output.end(response, stopReason);
	return response;
}

export class MAS {
	availableAcps: AgentPreset[];

	constructor(public cwd: string = process.cwd()) {
		this.availableAcps = installedAgentPresets();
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
		space: Space | null,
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
				? this.availableAcps.find(({ name }) => name === 'OpenCode')
				: this.resolveAgent(acp);
		if (!harness) throw new Error('Install OpenCode to run this .space team');
		if (harness.name !== 'OpenCode')
			throw new Error(`No .space adapter for ${harness.name}`);
		return { harness, options: prepareOpenCode(space, agent), agent };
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
			return {
				response: await sendPrompt(session, question, output),
				session,
				sessionId: session.sessionId,
			};
		}

		const space = await loadSpace(this.cwd);
		const { harness, options, agent } = this.prepare(acp, space, agentId);
		return withAgentSession(
			harness.command,
			signal,
			async (activeSession) => ({
				response: await sendPrompt(activeSession, workflowPrompt(question, space, agent), output),
				session: null,
				sessionId: activeSession.sessionId,
			}),
			this.cwd,
			session ?? undefined,
			options,
		);
	}

	public async chat(
		stop: AbortController = new AbortController(),
		acp: AgentPreset | string | null = null,
		sessionId: SessionId | null = null,
		agentId?: string,
		io: ChatIO = terminal,
	): Promise<{ sessionId: SessionId | null }> {
		if (stop.signal.aborted) return { sessionId: null };

		const prepare = async (id?: string) => {
			const space = await loadSpace(this.cwd);
			return { space, ...this.prepare(acp, space, id) };
		};
		type Prepared = Awaited<ReturnType<typeof prepare>>;
		let reloading = false;
		const run = ({ space, harness, options, agent }: Prepared) =>
			withAgentSession(
				harness.command,
				stop.signal,
				async (session) => {
					reloading = false;
					const label = agent
						? `${agent.id} via ${harness.name}`
						: harness.name;
					io.info(
						`Connected to ${label}${agent?.model ? ` (${agent.model})` : ''}. ${space ? 'Type /reload to apply changes or /exit to quit.' : 'Type /exit to quit.'}`,
					);
					if (space && agent?.id === space.manager && space.commands.size)
						io.info(
							`Manager workflows: ${[...space.commands.keys()].map((id) => `/${id}`).join(', ')}`,
						);
					while (!stop.signal.aborted) {
						const input = await io.read(session.sessionId);
						if (stop.signal.aborted || input === null || input.trim() === '/exit') break;
						if (space && input.trim() === '/reload') {
							try {
								return {
									sessionId: session.sessionId,
									next: await prepare(agentId),
								};
							} catch (error) {
								io.error(
									`Could not reload .space: ${error instanceof Error ? error.message : error}`,
								);
								continue;
							}
						}
						await sendPrompt(session, workflowPrompt(input, space, agent), io);
					}
					return { sessionId: session.sessionId };
				},
				this.cwd,
				sessionId ?? undefined,
				options,
			);

		let current = await prepare(agentId);
		while (!stop.signal.aborted) {
			try {
				const result = await run(current);
				sessionId = result.sessionId;
				if (!result.next) return { sessionId };
				current = result.next;
				reloading = true;
				io.info(`Reloading session ${sessionId}…`);
			} catch (cause) {
				if (stop.signal.aborted) return { sessionId };
				if (!reloading) throw cause;
				throw new Error(
					`Session ${sessionId} could not continue after reload: ${cause instanceof Error ? cause.message : cause}`,
					{ cause },
				);
			}
		}
		return { sessionId };
	}
}
