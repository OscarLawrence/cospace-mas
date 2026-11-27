---
name: agent-authoring
description: "Use when designing or creating a CoSpace agent definition, including its role, tools, skills, model and companion command."
---

# Skill: agent-authoring

## When to apply
Use when the user asks for a new agent, an agent redesign, or help splitting work across specialists.

## Procedure
1. Inspect the team with `inspect` and load `team-bootstrap`. State the gap the new agent fills in one sentence.
2. Pick a lowercase hyphenated ID that does not exist. Reuse existing agents/skills/tools where possible; do not create a near-duplicate.
3. Write the design before creating it:
   - `description`: one line for `inspect`.
   - Role and concrete outcome (an artifact or verified result, not advice).
   - Procedure with numbered steps.
   - Exact `tools` and `skills` IDs; verify each exists in `inspect`, creating missing dependencies first (skills via `create`, tools via `create-tool`).
   - Optional `model: provider/model`. If the user has not chosen one, omit it and ask the model-curator to assign it afterwards.
   - Boundaries: what the agent must not do.
4. Create the agent with `create` (kind `agent`), passing full frontmatter plus body. Never hand-write `.space/agents/*.md`.
5. If the workflow should be requestable by name, create a `command` after the agent exists: frontmatter `description` and `agent: <id>`, body prompt with `$ARGUMENTS`.
6. Verify with `inspect` and by reading the created file. Report the created paths and tell the user to `/reload`.

## Boundaries
- One clear role per agent; no vague "helper" agents.
- No invented tool or skill IDs; no overwrite of existing definitions.
- Manager owns user-facing conversation; a created agent is a specialist that returns a result to the manager.
