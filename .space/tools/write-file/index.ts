import { lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';

export default async function writeFile(
	inputs: { path: string; content: string },
	{ cwd }: { cwd: string },
) {
	const requested = inputs.path?.trim();
	if (!requested) throw new Error('path is required');

	const workspace = resolve(cwd);
	const file = resolve(workspace, requested);
	if (!file.startsWith(workspace + sep)) {
		throw new Error(`Refusing to write outside the workspace: ${requested}`);
	}
	const parts = relative(workspace, file).split(sep);
	if (parts[0] === '.mas-space') throw new Error('Refusing to write into the MAS revision store');
	let path = await realpath(workspace);
	for (const part of parts) {
		path = resolve(path, part);
		const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') return null;
			throw error;
		});
		if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1)) {
			throw new Error(`Refusing to write through a symlink or hard-linked file: ${requested}`);
		}
	}

	await mkdir(dirname(path), { recursive: true });
	const content = inputs.content ?? '';
	await Bun.write(path, content);
	return { path: requested, bytes: new TextEncoder().encode(content).length };
}
