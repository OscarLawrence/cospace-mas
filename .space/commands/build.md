---
description: Ask the builder to implement and verify a source change in this workspace.
agent: builder
---

Implement this task in cospace-mas and verify it: $ARGUMENTS

Read the relevant code first, make the smallest coherent change with `write-file`, then run the narrowest relevant check plus `bun check` and `bun test` with `run-command`. Report files changed, commands with exit codes, and anything still open. Do not hand-write `.space` definitions; hand those back to the manager.
