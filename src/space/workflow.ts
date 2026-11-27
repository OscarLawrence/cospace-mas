import type { Space, SpaceAgent } from './loader';

/** Slash commands are workflow shortcuts in the manager's existing conversation. */
export function workflowPrompt(input: string, space: Space | null, agent?: SpaceAgent): string {
	if (!space || agent?.id !== space.manager) return input;
	const slash = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(input.trim());
	const workflow = slash && space.commands.get(slash[1]!);
	if (!workflow) return input;
	const task = workflow.body.replaceAll('$ARGUMENTS', () => slash[2] ?? '');
	const specialist = workflow.agent === space.manager ? '' : ` Suggested specialist: ${workflow.agent}.`;
	return `The user requested the /${workflow.id} workflow.${specialist} As manager, decide how to carry it out and respond to the user.\n\n${task}`;
}
