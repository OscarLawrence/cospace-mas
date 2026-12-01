import { RequestError } from '@agentclientprotocol/sdk';
import { ModelSelectionError, runPrompt, untilAborted, type AgentSession } from './acp/session';

export type TurnOutput = {
	chunk(text: string, first: boolean): void;
	end(response: string, stopReason: string): void;
	info?(message: string): void;
	error?(message: string): void;
};

export function turnDeadline(parent: AbortSignal) {
	const ms = Number(process.env.MAS_TURN_TIMEOUT_MS || 120_000);
	if (!Number.isInteger(ms) || ms < 1 || ms > 600_000) throw new Error('MAS_TURN_TIMEOUT_MS must be an integer between 1 and 600000');
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(new Error(`Turn timed out after ${ms} ms`)), ms);
	return { signal: AbortSignal.any([parent, timeout.signal]), close: () => clearTimeout(timer) };
}

export class EmptyReply extends Error {}
class ProviderPromptError extends Error {}
export const delegationStatusPrefix = 'MAS delegation status: ';

function promptFailure(error: unknown) {
	if (!(error instanceof RequestError)) return undefined;
	// OpenCode maps AssistantMessage.error to an ACP RPC error. Do not expose
	// arbitrary provider response bodies, which can contain sensitive data.
	if (/free\s*usage\s*(?:limit|exceeded)/i.test(error.message)) return 'Provider free usage limit reached';
	if (/authenticat|api key/i.test(error.message)) return 'Provider authentication required';
	if (/rate.?limit|usage limit|quota|too many requests/i.test(error.message)) return 'Provider rate limit or quota reached';
	if (error.code === -32603 && error.data && typeof error.data === 'object' &&
		'service' in error.data && error.data.service === 'session' && 'errorName' in error.data) {
		return 'OpenCode reported a provider or model failure';
	}
}

export function failureMessage(error: unknown) {
	return error instanceof RequestError ? promptFailure(error) ?? `ACP request failed (${error.code})`
		: error instanceof Error ? error.message : String(error);
}

export function canFallback(error: unknown) {
	return error instanceof ModelSelectionError || error instanceof EmptyReply || error instanceof ProviderPromptError;
}

function reportDelegationStatus(text: string, output: TurnOutput) {
	const line = text.split('\n', 1)[0]!;
	const start = line.indexOf(delegationStatusPrefix);
	if (start < 0) return false;
	let events;
	try { events = JSON.parse(line.slice(start + delegationStatusPrefix.length)); } catch { return false; }
	if (!Array.isArray(events)) return false;
	let reportedError = false;
	for (const event of events) {
		if (typeof event?.message !== 'string') continue;
		if (event.type === 'error') {
			output.error?.(event.message);
			reportedError = true;
		}
		if (event.type === 'info') output.info?.(event.message);
	}
	return reportedError;
}

export async function sendPrompt(
	session: AgentSession,
	prompt: string,
	output: TurnOutput,
	signal: AbortSignal,
	started: () => void = () => {},
) {
	if (!prompt.trim()) return { response: '', stopReason: 'end_turn' };
	let response = '';
	let activity = false;
	const delegates = new Set<string>();
	const stopReason = await untilAborted(signal, () => runPrompt(session, prompt, (update) => {
		if (signal.aborted) return;
		if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
			activity = true;
			started();
			if (update.title === 'space_delegate') delegates.add(update.toolCallId);
			if (update.sessionUpdate === 'tool_call_update' && (update.status === 'completed' || update.status === 'failed') && delegates.delete(update.toolCallId)) {
				let reportedError = false;
				for (const item of update.content ?? []) {
					if (item.type === 'content' && item.content.type === 'text' && reportDelegationStatus(item.content.text, output)) reportedError = true;
				}
				if (update.status === 'failed' && !reportedError) output.error?.('Specialist delegation failed in OpenCode');
			}
		}
		if (update.sessionUpdate !== 'agent_message_chunk') return;
		if (update.content.type === 'text' && !update.content.text) return;
		activity = true;
		started();
		if (update.content.type !== 'text') return;
		output.chunk(update.content.text, !response);
		response += update.content.text;
	})).catch((error) => {
		const message = promptFailure(error);
		throw message ? new ProviderPromptError(message, { cause: error }) : error;
	});
	if (stopReason === 'end_turn' && !activity && prompt.trim() && !prompt.trimStart().startsWith('/')) {
		throw new EmptyReply('Harness ended the turn without a reply or tool activity');
	}
	output.end(response, stopReason);
	return { response, stopReason };
}
