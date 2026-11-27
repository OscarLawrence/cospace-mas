---
name: dogfood-loop
description: "Use when doing real work on cospace-mas through this MAS team: plan, implement, verify and report using the workspace tools."
---

# Skill: dogfood-loop

## When to apply
Use when asked to make a change, add a capability, or investigate something in this repository *through the team*, rather than answering in the abstract.

## Procedure
1. Orient first. Read `README.md`, `CLAUDE.md`, `src/` and `.space/` as needed. Ask the manager's `inspect` tool for the current team before proposing new capabilities, and reuse what exists.
2. Classify the work:
   - **Source change** — edit files under `src/` or root config; use `write-file`, then `run-command`.
   - **Team change** — add a `.space` definition; use the manager's `create` tool. Order matters: skills and tools first, then agents, then commands referencing them.
   - **Investigation** — read-only; use `glob`, `grep`, `read` and report file:line evidence. Do not write files.
3. Read before writing. Make the smallest coherent change, not a rewrite. Never hand-write `.space` files with `write-file`; use `create` so references and IDs are validated and existing definitions are not overwritten.
4. Verify with `run-command`: `bun check`, `bun test`, and a targeted reproduction if one exists. Include exit codes in the report. If a check fails, fix it or say plainly that it fails.
5. Remember profile changes only take effect when a MAS session starts or reconnects. Tell the user to restart/reconnect after adding agents, skills, commands or tool assignments.
6. Finish with three things: what changed, what you verified, what remains open.
