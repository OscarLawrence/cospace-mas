export const managerTaskTools = ['task-create', 'task-list', 'task-get', 'task-checkpoint', 'task-propose', 'task-review'] as const;
export const knowledgeTaskTools = ['task-knowledge-status', 'task-knowledge-search', 'task-knowledge-get', 'task-knowledge-put'] as const;
export const capabilityTools = ['task-capability-draft', 'copack-inspect'] as const;
export const taskRoles = ['docs-builder', 'candidate-reviewer', 'pilot-specialist'] as const;
export const specialistTaskTools = ['task-docs-edit', 'task-patch', 'task-candidate-evidence', 'task-candidate-review',
	'task-approve', 'task-merge'] as const;
export const isTaskTool = (name: string) => [...managerTaskTools, ...knowledgeTaskTools, ...capabilityTools, ...specialistTaskTools].some(tool => tool === name);
export const reservedCommands = ['exit', 'reload', 'resume', 'new'];
