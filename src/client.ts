import { createInterface } from 'node:readline';
import { installedAgentPresets, type AgentCommand } from './acp/agents.ts';
import { runPrompt, withAgentSession, type AgentSession } from './acp/session.ts';

type ReadLine = (label: string) => Promise<string | undefined>;

// Accept arguments as an array so spaces and quotes don't need shell parsing.
function parseArguments(input: string): string[] | undefined {
	if (!input.trim()) return [];
	try {
		const args: unknown = JSON.parse(input);
		if (Array.isArray(args) && args.every((arg) => typeof arg === 'string')) {
			return args;
		}
	} catch {
		return undefined;
	}
}

async function selectAgent(
	readLine: ReadLine,
): Promise<AgentCommand | undefined> {
	const installed = installedAgentPresets();
	console.log(
		installed.length
			? 'Available ACP agents:'
			: 'No known ACP agents found on PATH.',
	);
	installed.forEach(({ name }, index) =>
		console.log(`  ${index + 1}. ${name}`),
	);
	console.log('  c. Custom command\n  q. Quit');

	while (true) {
		const selection = (await readLine('Select agent: '))?.trim().toLowerCase();
		if (selection === undefined || selection === 'q') return;
		if (selection === 'c') {
			const executable = (await readLine('Executable name or path: '))?.trim();
			if (executable === undefined) return;
			if (!Bun.which(executable)) {
				console.error(`Executable not found: ${executable || '(empty)'}`);
				continue;
			}
			const input = await readLine(
				'Arguments as JSON (e.g. ["--acp"], or Enter for none): ',
			);
			if (input === undefined) return;
			const args = parseArguments(input);
			if (args) return [executable, ...args];
			console.error('Arguments must be a JSON array of strings.');
		} else if (/^[1-9]\d*$/.test(selection)) {
			const preset = installed[Number(selection) - 1];
			if (preset) return preset.command;
			console.error('Choose an agent from the list.');
		} else {
			console.error('Choose an agent, c for custom, or q to quit.');
		}
	}
}

async function renderTurn(
	session: AgentSession,
	prompt: string,
): Promise<void> {
	let lastChunk = '';
	const stopReason = await runPrompt(session, prompt, (update) => {
		// The CLI renders reply text today. Handle plans and tool updates here if needed.
		if (
			update.sessionUpdate !== 'agent_message_chunk' ||
			update.content.type !== 'text'
		)
			return;
		const { text } = update.content;
		if (!text) return;

		if (!lastChunk) process.stdout.write('Agent: ');
		process.stdout.write(text);
		lastChunk = text;
	});

	if (lastChunk && !lastChunk.endsWith('\n')) process.stdout.write('\n');
	if (stopReason !== 'end_turn') console.error(`Turn stopped: ${stopReason}`);
}

async function runConversation(
	session: AgentSession,
	readLine: ReadLine,
	signal: AbortSignal,
) {
	while (!signal.aborted) {
		const prompt = await readLine('\nYou: ');
		if (prompt === undefined || signal.aborted) return;

		const trimmed = prompt.trim();
		if (trimmed === '/exit') return;
		if (trimmed) await renderTurn(session, prompt);
	}
}

async function main() {
	const args = Bun.argv.slice(2);
	if (args[0] === '--help' || args[0] === '-h') {
		console.log('Usage: bun run src/client.ts [-- <agent-command> [args...]]');
		return;
	}
	const [executable, ...agentArgs] = args[0] === '--' ? args.slice(1) : args;

	const input = createInterface({
		input: process.stdin,
		output: process.stdout,
		crlfDelay: Infinity,
	});
	const lines = input[Symbol.asyncIterator]();
	const readLine: ReadLine = async (label) => {
		process.stdout.write(label);
		const { value, done } = await lines.next();
		return done ? undefined : value;
	};

	const stop = new AbortController();
	const interrupt = () => {
		stop.abort();
		input.close();
		process.exitCode = 130;
	};
	input.on('SIGINT', interrupt);
	process.on('SIGINT', interrupt);

	try {
		const command: AgentCommand | undefined = executable
			? [executable, ...agentArgs]
			: await selectAgent(readLine);
		if (!command || stop.signal.aborted) return;

		// Open the session outside the prompt loop so the agent keeps conversation context.
		await withAgentSession(command, stop.signal, async (session) => {
			console.log(`Connected to ${command[0]}. Type /exit to quit.`);
			await runConversation(session, readLine, stop.signal);
		});
	} catch (error) {
		if (stop.signal.aborted) return;
		console.error(
			`ACP chat failed: ${error instanceof Error ? error.message : error}`,
		);
		process.exitCode = 1;
	} finally {
		input.close();
		process.off('SIGINT', interrupt);
	}
}

if (import.meta.main) await main();
