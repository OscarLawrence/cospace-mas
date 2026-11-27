---
description: Report installed harnesses and available OpenCode providers/models to inform model selection.
agent: model-curator
---

Have the model-curator use `environment-info` to inspect this workspace and report:

1. Which ACP harnesses are installed (executable paths and auth commands), and which one `.space` teams can actually use.
2. Which providers and model IDs OpenCode exposes, grouped by provider, with model counts.
3. Any gaps or errors (for example, `opencode models` failing or no auth configured).
4. A short recommendation of which model IDs would suit the current team's agents, and whether each recommendation requires creating a new agent or editing an existing `.space/agents/<id>.md` file.

Never print credentials or secret values. Keep the report compact and factual.

$ARGUMENTS
