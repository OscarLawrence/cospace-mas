import { dlopen, ptr } from 'bun:ffi';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

function openLibc() {
	return dlopen('libc.so.6', {
		flock: { args: ['int', 'int'], returns: 'int' },
		renameat2: { args: ['int', 'ptr', 'int', 'ptr', 'u32'], returns: 'int' },
	});
}
let libc: ReturnType<typeof openLibc> | undefined;
const linux = () => (libc ??= openLibc()).symbols;

export async function withDraftLock<T>(state: string, action: () => Promise<T>) {
	if (process.platform !== 'linux') return action(); // Structured writes require Linux.
	const { flock } = linux();
	const lock = await open(join(state, 'draft.lock'), 'a', 0o600);
	try {
		const deadline = performance.now() + 5_000;
		while (flock(lock.fd, 2 | 4) !== 0) { // LOCK_EX | LOCK_NB; release on close or process exit.
			if (performance.now() >= deadline) throw new Error('Could not acquire the .space draft lock');
			await Bun.sleep(20);
		}
		return await action();
	} finally {
		await lock.close();
	}
}

export function exchangeDraft(draft: string, candidate: string) {
	if (process.platform !== 'linux') throw new Error('Structured .space writes require Linux with atomic directory exchange support');
	const from = Buffer.from(`${candidate}\0`);
	const to = Buffer.from(`${draft}\0`);
	// AT_FDCWD, RENAME_EXCHANGE. Never fall back to two renames or individual file writes.
	if (linux().renameat2(-100, ptr(from), -100, ptr(to), 2) !== 0) {
		throw new Error(`Could not atomically replace ${draft}; the workspace filesystem must support directory exchange`);
	}
}
