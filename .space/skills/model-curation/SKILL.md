---
name: model-curation
description: "Use when assigning, reviewing or refreshing per-agent models in this CoSpace team: inventory models, snapshot changes, choose provider/model IDs by role, and update agent definitions safely."
---

# Skill: model-curation

## When to apply
Use when the user asks to pick or change models, when a new model appears in OpenCode, or for a periodic proactive refresh of the team's model assignments.

## Procedure
1. Inventory: call `environment-info`. Confirm `openCode.modelsExitCode === 0`; record providers, counts and exact model IDs. If it fails, stop and report the error.
2. Snapshot: call `model-catalog` with `action: "sync"` and the `environment-info` result (or its `openCode.providers`) serialized as the `models-json` string. Note `added`, `removed` and `baseline` in the response. Use `action: "read"` to inspect the last snapshot without writing.
3. Inspect assignments: call `inspect` for the active team and read current model values in the draft under `.space/agents/`. Agents with no model use the harness default.
4. Choose per role. If `model-access` is assigned, use it to check approved routes and quota snapshots. With a configured policy, only recommend models on approved routes and report their aliases to the manager when relevant. Treat unknown quota as unknown, not as unlimited, and don't infer billing from the model catalog.
   - Architecture, review and model-curation work: strongest general-purpose model available.
   - High-volume mechanical work (scouting, repetitive creation): a fast or free model with adequate quality.
   - Tool-only or short orchestration: mid-tier model; avoid paying for top-tier unless reasoning is required.
   - Prefer IDs already proven in this team. Never use `-healthcare` variants outside a healthcare task. Treat `-free` as acceptable only when the user tolerates variability.
   - Use exact `provider/model` IDs. If there is no better choice, omit `model:` rather than inventing an ID.
5. Apply one agent at a time with `update-agent`, supplying only `agentId` and `model`. Use `null` to clear a model. Leave other fields untouched.
6. Verify by rereading the updated draft definitions. The active revision keeps its previous assignments until `/reload`.
7. Report a compact table: agent | old model | new model | reason. Separately list newly observed models, removed models, and agents intentionally left on the default.

## Boundaries
- Only edit the `model:` line in `.space/agents/*.md`. Never edit `space.yaml`, tools, skills, commands, or agent bodies.
- Do not use `create` to modify an existing agent; it refuses existing IDs and would risk replacing content.
- Never print credentials or secret values; only model IDs appear in reports.
- Have the manager confirm with the user before changing the manager's model or selecting a paid model when cost is unclear.
- Do not claim a proactive refresh without a `model-catalog` sync and a fresh `environment-info` result.
