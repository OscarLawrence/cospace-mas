import { cp, link, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { withDraftLock } from './draft-fs';
import { expectPath, loadSpace, type Space } from './loader';

export const revisionDirectory = '.mas-space';
export type SpaceRevision = Space & { revision: string };
const statePath = (cwd: string) => join(resolve(cwd), revisionDirectory);
const revisionPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export async function readRevision(cwd: string, revision: string): Promise<SpaceRevision> {
	if (!revisionPattern.test(revision)) throw new Error(`Invalid .space revision ID: ${revision}`);
	const space = await loadSpace(cwd, join(statePath(cwd), revision));
	if (!space) throw new Error(`Missing .space revision ${revision} in ${cwd}`);
	return { ...space, revision };
}

async function lastGood(cwd: string) {
	const state = statePath(cwd);
	if (!await expectPath(state, 'directory', true)) return null;
	const pointer = join(state, 'current');
	return await expectPath(pointer, 'file', true) ? (await Bun.file(pointer).text()).trim() : null;
}

// Never follow draft symlinks or share its inodes with a revision.
export async function copyRegularTree(source: string, destination: string) {
	await cp(source, destination, {
		recursive: true,
		filter: async (path) => {
			const stat = await lstat(path);
			if (!stat.isFile() && !stat.isDirectory()) throw new Error(`Expected a regular file or directory: ${path}`);
			return true;
		},
	});
}

export async function withDraftStage<T>(cwd: string, action: (stage: string) => Promise<T>) {
	const state = statePath(cwd);
	await mkdir(state, { recursive: true });
	await expectPath(state, 'directory');
	const stage = await mkdtemp(join(state, 'stage-'));
	try {
		return await action(stage);
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}

export async function validateDraft(cwd: string, root: string) {
	try {
		const space = await loadSpace(cwd, root);
		if (!space) throw new Error(`Missing draft directory ${root}`);
		return space;
	} catch (cause) {
		const message = cause instanceof Error ? cause.message : String(cause);
		throw new Error(message.replaceAll(root, join(resolve(cwd), '.space')), { cause });
	}
}

async function publish<T>(cwd: string, prepare: (space: SpaceRevision) => T, initial: boolean): Promise<T | null> {
	const draft = join(resolve(cwd), '.space');
	if (!await expectPath(draft, 'directory', initial)) return null;
	return withDraftStage(cwd, (stage) => withDraftLock(statePath(cwd), async () => {
		const revision = crypto.randomUUID();
		const candidate = join(stage, revision);
		const destination = join(statePath(cwd), revision);
		await mkdir(candidate);
		for (const name of ['space.yaml', 'agents', 'commands', 'skills', 'tools']) {
			const source = join(draft, name);
			if (name !== 'space.yaml' && !await expectPath(source, 'directory', true)) continue;
			await copyRegularTree(source, join(candidate, name));
		}
		const space = await validateDraft(cwd, candidate);
		// Translate filesystem paths to their permanent location before preparing ACP.
		const tools = new Map([...space.tools].map(([id, tool]) => [id, { ...tool, directory: join(destination, 'tools', id) }]));
		const result = prepare({ ...space, root: destination, tools, revision });
		const pointer = join(stage, 'current');
		const current = join(statePath(cwd), 'current');
		await writeFile(pointer, `${revision}\n`);
		await rename(candidate, destination);
		try {
			if (initial) await link(pointer, current); // Don't overwrite a concurrent first publication.
			else await rename(pointer, current);
		} catch (error) {
			await rm(destination, { recursive: true, force: true });
			if (initial && (error as NodeJS.ErrnoException).code === 'EEXIST') {
				return prepare(await readRevision(cwd, (await lastGood(cwd))!));
			}
			throw error;
		}
		return result;
	}));
}

export async function currentRevision(cwd: string) {
	const revision = await lastGood(cwd);
	return revision === null ? publish(cwd, (space) => space, true) : readRevision(cwd, revision);
}

export async function reloadRevision<T>(cwd: string, prepare: (space: SpaceRevision) => T) {
	const result = await publish(cwd, prepare, false);
	if (result === null) throw new Error('No .space draft to reload');
	return result;
}
