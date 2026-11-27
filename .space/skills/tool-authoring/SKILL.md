---
name: tool-authoring
description: "Use when designing or creating a CoSpace tool: choose template vs module, define safe inputs, implement with Bun APIs, and verify the result."
---

# Skill: tool-authoring

## When to apply
Use when the user asks for a new team tool, or when a repeatable operation needs parameters and a deterministic result.

## Procedure
1. Inspect the team and load `team-bootstrap` and `bun-conventions`. Confirm no existing tool already does the job.
2. Choose the kind:
   - `template`: plain text with `{{input-name}}` placeholders, for prompts or documents.
   - `module`: TypeScript for logic, filesystem access, parsing or orchestration.
3. Define inputs as lowercase hyphenated IDs with a description and explicit `required`. Keep inputs small and typed as strings.
4. For a module, write TypeScript that exports `default async function (inputs, { cwd })`, returns a string or JSON-serializable value, and:
   - resolves every path under `cwd` and refuses escapes;
   - uses Bun APIs (`Bun.file`, `Bun.write`, `Bun.spawnSync`, `Bun.$`) per `bun-conventions`;
   - never prints credentials or puts MCP protocol messages on stdout;
   - throws clear errors for invalid input.
5. Create with `create-tool`, passing raw source with no Markdown fences, `inputsJson`, and `assignTo` when adding the tool to an existing agent. For a brand-new agent, leave `assignTo` unset and list the tool ID in that agent's `tools`.
6. Verify: `inspect` shows the tool and assignments; read the created `tool.json` and `index.ts`/template. If a scoped `bun check` or `bun test` applies, run it and report the exact command and exit code.
7. Report created paths and one example invocation.

## Boundaries
- No secrets, no destructive shell commands, no writes outside `cwd`, no unbounded network calls.
- Do not hand-write `.space/tools/**`; use `create-tool` so validation runs.
- Prefer a skill for reusable instructions; use a tool only for a predictable operation with parameters.
