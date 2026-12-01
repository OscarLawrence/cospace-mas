export type AgentCommand = [executable: string, ...args: string[]];

export type AgentPreset = {
	name: string;
	command: AgentCommand;
	authCmd?: AgentCommand;
};

// Add an entry here to show another known agent in the CLI's PATH-based menu.
const presets: AgentPreset[] = [
	{
		name: 'OpenCode',
		command: ['opencode', 'acp'],
		authCmd: ['opencode', 'auth', 'login'],
	},
	{
		name: 'Kilo',
		command: ['kilo', 'acp'],
		authCmd: ['kilo', 'auth', 'login'],
	},
	{
		name: 'Antigravity',
		command: ['agy', 'acp'],
		authCmd: ['agy', 'acp', '--login'],
	},
	{ name: 'Gemini CLI', command: ['gemini', '--experimental-acp'] },
	{ name: 'Qwen Code', command: ['qwen', '--experimental-acp'] },
	{ name: 'Claude Agent', command: ['claude-agent-acp'] },
	{ name: 'Codex', command: ['codex-acp'] },
];

export function installedAgentPresets(): AgentPreset[] {
	return presets.filter(({ command: [executable] }) => Bun.which(executable));
}
