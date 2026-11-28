import { z } from 'zod';

export const kbTools = ['kb-home', 'kb-get', 'kb-search'] as const;
export function kbUrl() { return process.env.MAS_KB_URL; }

export const kbSlug = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export async function readKb(path: string, signal: AbortSignal) {
	const base = kbUrl();
	if (!base) throw new Error('Space knowledge base is not configured');
	try {
		const response = await fetch(new URL(path, base), { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]) });
		if (response.status === 404) return { error: 'Page not found' };
		if (response.ok) return await response.json();
	} catch { /* Report a useful tool result without leaking internal topology. */ }
	return { error: 'Space knowledge base is unavailable' };
}
