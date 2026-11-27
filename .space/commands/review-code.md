---
description: Ask the code-reviewer for a read-only, evidence-backed review of a change or area.
agent: code-reviewer
---

Review this change or area of cospace-mas: $ARGUMENTS

Keep the tree read-only. Run the relevant checks with `run-command` and report their exit codes. Return findings as `[severity] file:line — issue — suggested fix`, ordered by severity, then a verdict of ready, needs changes, or blocked.
