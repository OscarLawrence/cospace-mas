import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

export default async function writeFile(
	inputs: { path: string; content: string },
	{ cwd }: { cwd: string },
) {
	const requested = inputs.path?.trim();
	if (!requested) throw new Error('path is required');

	const root = resolve(cwd);
	const file = isAbsolute(requested) ? resolve(requested) : resolve(root, requested);
	if (file !== root && !file.startsWith(root + sep)) {
		throw new Error(`Refusing to write outside the workspace: ${requested}`);
	}

	await mkdir(dirname(file), { recursive: true });
	const content = inputs.content ?? '';
	await Bun.write(file, content);
	return { path: requested, bytes: new TextEncoder().encode(content).length };
}
