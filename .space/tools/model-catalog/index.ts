import { resolve } from 'node:path';

type Snapshot = {
	updatedAt: string;
	count: number;
	models: string[];
};

function extractModels(value: unknown): string[] {
	const found = new Set<string>();

	const add = (candidate: unknown) => {
		if (typeof candidate !== 'string') return;
		const id = candidate.trim();
		if (/^[^\s/]+\/[^\s]+$/.test(id)) found.add(id);
	};

	const visit = (node: unknown) => {
		if (!node || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const item of node) {
				if (typeof item === 'string') add(item);
				else visit(item);
			}
			return;
		}
		const record = node as Record<string, unknown>;
		if (typeof record.model === 'string') add(record.model);
		if (typeof record.name === 'string') add(record.name);
		if (Array.isArray(record.models)) for (const item of record.models) add(item);
		if (record.openCode && typeof record.openCode === 'object') visit(record.openCode);
		if (Array.isArray(record.providers)) visit(record.providers);
	};

	visit(value);
	return [...found].sort();
}

export default async function modelCatalog(
	inputs: { 'models-json'?: string; action?: string },
	{ cwd }: { cwd: string },
) {
	const action = (inputs.action ?? 'sync').trim().toLowerCase();
	if (action !== 'sync' && action !== 'read') {
		throw new Error(`Unsupported action "${action}". Use "sync" or "read".`);
	}

	const root = resolve(cwd);
	const relativePath = '.space/state/model-catalog.json';
	const file = resolve(root, relativePath);
	const snapshotFile = Bun.file(file);

	let previous: Snapshot | null = null;
	if (await snapshotFile.exists()) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(await snapshotFile.text());
		} catch {
			throw new Error(`Model catalog snapshot is not valid JSON: ${relativePath}`);
		}
		if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as Snapshot).models)) {
			throw new Error(`Model catalog snapshot has no models array: ${relativePath}`);
		}
		const stored = parsed as Snapshot;
		previous = {
			updatedAt: String(stored.updatedAt ?? ''),
			count: stored.models.length,
			models: [...new Set(stored.models.filter((m) => typeof m === 'string'))].sort(),
		};
	}

	let current: string[] = previous?.models ?? [];
	let updatedAt: string | null = previous?.updatedAt ?? null;

	if (action === 'sync') {
		const raw = inputs['models-json'];
		if (typeof raw !== 'string' || !raw.trim()) {
			throw new Error('models-json is required when action is "sync".');
		}
		let supplied: unknown;
		try {
			supplied = JSON.parse(raw);
		} catch {
			throw new Error('models-json must be valid JSON.');
		}
		current = extractModels(supplied);
		if (current.length === 0) {
			throw new Error('No provider/model IDs found in models-json.');
		}
		updatedAt = new Date().toISOString();
		const snapshot: Snapshot = { updatedAt, count: current.length, models: current };
		await Bun.write(file, `${JSON.stringify(snapshot, null, 2)}\n`);
	}

	const before = new Set(previous?.models ?? []);
	const after = new Set(current);
	const added = [...after].filter((model) => !before.has(model)).sort();
	const removed = [...before].filter((model) => !after.has(model)).sort();

	return {
		action,
		path: relativePath,
		baseline: action === 'sync' && previous === null,
		previousCount: before.size,
		count: current.length,
		addedCount: added.length,
		removedCount: removed.length,
		added,
		removed,
		updatedAt,
	};
}
