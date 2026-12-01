export const managerTaskTools = ['task-create', 'task-list', 'task-get', 'task-checkpoint', 'task-propose', 'task-review'] as const;
export const knowledgeTaskTools = ['task-knowledge-status', 'task-knowledge-search', 'task-knowledge-get', 'task-knowledge-put'] as const;
export const capabilityTools = ['task-capability-draft', 'copack-inspect'] as const;
export const isTaskTool = (name: string) => [...managerTaskTools, ...knowledgeTaskTools, ...capabilityTools].some(tool => tool === name);
export const reservedCommands = ['exit', 'reload', 'resume', 'new'];
