---
name: review-checklist
description: Use when reviewing source changes, .space definitions, prompts or tool designs in cospace-mas.
---

# Skill: review-checklist

## When to apply
Use for any review request in this workspace, including `/review-code` and reviews of team designs. Keep the working tree read-only.

## Checks
1. Scope: does the change do the stated job with the smallest reasonable diff? Flag unrelated edits.
2. Toolchain: Bun-only commands and APIs (see `bun-conventions`). Flag reintroduced Node/npm-era dependencies.
3. `.space` integrity: lowercase-hyphenated IDs; frontmatter references resolve; skills/tools created before agents that use them; commands target an existing agent; module tools export a default `(inputs, { cwd })` function and never write to stdout, which carries MCP messages.
4. Permission hygiene: agents get only the tools needed. `write-file` and `run-command` execute with the local user's permissions — flag any agent that holds them without a clear reason.
5. Evidence: `bun check` and `bun test` were actually run; report concrete output and exit codes, never "looks fine".
6. Docs and tests: `README.md`/`CLAUDE.md` updated when behavior changes; a regression test added where it matters.
7. Failure modes: paths escaping the workspace, unbounded shell commands, silent swallowed errors, claims of verification without a check.

## Output format
List findings as `[severity] file:line — issue — suggested fix`, ordered by severity, then give a verdict: **ready**, **needs changes**, or **blocked**. If there are no findings, say so explicitly.
