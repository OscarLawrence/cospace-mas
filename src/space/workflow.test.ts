import { expect, test } from 'bun:test';
import { join } from 'node:path';
import type { AgentPreset } from '../acp/agents';
import { MAS } from '../main';

test('workflow shortcuts and follow-ups run in the same manager chat', async () => {
	const mas = new MAS(join(import.meta.dir, '../..'));
	const harness: AgentPreset = { name: 'OpenCode', command: [process.execPath, join(import.meta.dir, '../test-fixtures/opencode.ts')] };
	const responses: Array<{ modeId: string; prompt: string }> = [];
	const turns = ['/review-team focus on $&', 'What would you do next?'];
	const sessions = new Set<string>();
	const output = { chunk() {}, end(response: string) { responses.push(JSON.parse(response)); } };
	await mas.chat(undefined, harness, null, undefined, {
		...output,
		read(sessionId) { sessions.add(sessionId); return turns.shift() ?? null; },
		info() {},
		error(message) { throw new Error(message); },
	});
	expect(sessions.size).toBe(1);
	expect(responses.map(({ modeId }) => modeId)).toEqual(['space-manager', 'space-manager']);
	expect(responses[0]?.prompt).toContain('Suggested specialist: reviewer.');
	expect(responses[0]?.prompt).toContain('focus on $&');
	expect(responses[1]?.prompt).toBe('What would you do next?');

	const result = await mas.ask('/review-team risks', undefined, null, harness, undefined, output);
	expect(JSON.parse(result.response)).toMatchObject({ modeId: 'space-manager', prompt: expect.stringContaining('Suggested specialist: reviewer.') });
});
