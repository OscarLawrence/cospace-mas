export default async function runCommand(
	inputs: { command: string },
	{ cwd }: { cwd: string },
) {
	const command = inputs.command?.trim();
	if (!command) throw new Error('command is required');

	const result = Bun.spawnSync(['bash', '-lc', command], {
		cwd,
		stdout: 'pipe',
		stderr: 'pipe',
	});

	return {
		command,
		cwd,
		exitCode: result.exitCode,
		stdout: result.stdout.toString('utf8'),
		stderr: result.stderr.toString('utf8'),
	};
}
