---
description: Refresh the model catalog and review or update per-agent model assignments.
agent: model-curator
---

Refresh model coverage for this team. Use `environment-info` to inventory current models, sync the diff with `model-catalog`, read the current `model:` lines in `.space/agents/*.md`, and review each agent's assignment against its role.

Report:
1. Newly observed and removed model IDs since the last snapshot.
2. A table of agent | old model | new model | reason.
3. Any agents left on the harness default and why.

Only change the `model:` frontmatter line; ask before changing the manager's model or selecting a paid model when cost is unclear. Never print credentials.

$ARGUMENTS
