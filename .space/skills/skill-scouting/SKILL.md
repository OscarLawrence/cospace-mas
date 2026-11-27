---
name: skill-scouting
description: "Use when scouting the workspace or team for reusable knowledge and workflows, and when authoring focused CoSpace skills to capture them."
---

# Skill: skill-scouting

## When to apply
Use when the user asks for a new skill, asks what knowledge the team is missing, or requests a gap scan of the current team.

## Procedure
1. Inspect the team with `inspect` and list existing skill IDs so you do not duplicate them.
2. Scout evidence: read `.space/agents/*.md`, `.space/commands/*.md`, `.space/skills/*/SKILL.md`, workspace docs such as `CLAUDE.md`, and the user's stated focus. Look for repeated multi-step procedures, conventions that must be remembered, and criteria used in reviews.
3. Rank candidates by reuse value: used by 2+ agents/commands, required for correctness, or requested repeatedly. Drop vague advice and one-off facts.
4. For each candidate, draft a skill with frontmatter `name` and a `description` that says when to apply, then a body with `## When to apply`, a numbered `## Procedure`, and `## Boundaries`. Keep one reusable concern per skill and make steps executable.
5. Create with `create` (kind `skill`). Do not hand-write `.space/skills/**`.
6. Recommend which agents should receive each new skill; report recommendations to the manager rather than editing agent files yourself.
7. Verify the created draft files and return their paths and assignment recommendations to the manager.

## Boundaries
- No duplicate or vague skills; no overlapping scope with `team-bootstrap`, `bun-conventions`, `dogfood-loop`, `review-checklist`, or the creator skills.
- Read-only scouting unless the user asks to create; never modify source code as part of a scout.
