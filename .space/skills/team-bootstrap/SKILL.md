---
name: team-bootstrap
description: Use when designing, inspecting, or creating CoSpace agents, tools, skills, and commands.
---

# Bootstrap the team

1. Inspect the existing team before adding to it. Reuse existing capabilities where possible.
2. Use lowercase hyphenated IDs. Create skills and tools before agents that reference them; create commands after their target agents exist.
3. Agents need a role, a concrete outcome, and the IDs of any assigned tools and skills. Set `model` to a `provider/model` ID if the user selects one. Skills should explain when to apply them and give a reusable procedure.
4. Commands are workflow prompt templates for the manager, with an agent ID suggesting who should do the work. Use `$ARGUMENTS` for the user's input. The manager decides whether to delegate.
5. Use `space_create-tool`. Select `template` for text with `{{input-name}}` placeholders or `module` for TypeScript source that exports a default function accepting `(inputs, { cwd })`. Pass raw source without Markdown fences. Return a string or JSON-serializable result; stdout carries MCP messages. Pass arguments as `inputsJson`, a JSON object such as `{"title":{"description":"Raw title"}}`. Set `assignTo` if the user wants to add the new tool to an existing agent.
6. Use `space_update-agent` for changes to an existing agent and `space_assign-tool` to add an existing tool without replacing other assignments. These tools edit the draft; `space_inspect` describes the active revision.
7. Return changed files, assignments, and verification to the manager. The manager reports back to the user and asks them to type `/reload`.
