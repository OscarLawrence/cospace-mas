import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

type Preset = {
	name: string;
	command: [string, ...string[]];
	authCmd?: [string, ...string[]];
};

type Harness = {
	name: string;
	command: string;
	authCommand: string | null;
	executablePath: string | null;
};

export default async function environmentInfo(
	_inputs: Record<string, never>,
	{ cwd }: { cwd: string },
) {
	const root = resolve(cwd);
	let harnesses: Harness[] = [];
	let presetError: string | null = null;

	try {
		const { installedAgentPresets } = (await import(
			pathToFileURL(resolve(root, 'src/acp/agents.ts')).href
		)) as { installedAgentPresets: () => Preset[] };
		harnesses = installedAgentPresets().map((preset) => ({
			name: preset.name,
			command: preset.command.join(' '),
			authCommand: preset.authCmd ? preset.authCmd.join(' ') : null,
			executablePath: Bun.which(preset.command[0]) ?? null,
		}));
	} catch (cause) {
		presetError = cause instanceof Error ? cause.message : String(cause);
	}

	const openCodePath = Bun.which('opencode') ?? null;
	let modelsExitCode: number | null = null;
	let stdout = '';
	let stderr = '';
	if (openCodePath) {
		const result = Bun.spawnSync([openCodePath, 'models'], {
			cwd: root,
			stdout: 'pipe',
			stderr: 'pipe',
		});
		modelsExitCode = result.exitCode;
		stdout = result.stdout.toString('utf8');
		stderr = result.stderr.toString('utf8');
	}

	const models = stdout
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => /^[^\s/]+\/[^\s]+$/.test(line))
		.sort();
	const grouped = new Map<string, string[]>();
	for (const model of models) {
		const provider = model.slice(0, model.indexOf('/'));
		const list = grouped.get(provider) ?? [];
		list.push(model);
		grouped.set(provider, list);
	}
	const providers = [...grouped.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, list]) => ({ name, count: list.length, models: list }));

	return {
		cwd: root,
		harnesses,
		presetError,
		spaceTeamHarness: harnesses.find((item) => item.name === 'OpenCode')?.name ?? null,
		openCode: {
			installed: openCodePath !== null,
			executablePath: openCodePath,
			modelsExitCode,
			modelsStderr: stderr.slice(0, 2000),
			providers,
			modelCount: models.length,
		},
		notes: [
			'.space agents choose a model with `model: provider/model` in .space/agents/<id>.md; omit it to let OpenCode choose.',
			'Agent definitions set default models; configured delegations can override them. Run model-access (if assigned) for policy and subscription information.',
			'Only model IDs are reported here; provider credentials are never read or printed.',
		],
	};
}
