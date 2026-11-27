---
name: bun-conventions
description: "Use when reading, writing or reviewing code in cospace-mas: enforce the Bun-only toolchain and APIs from the repo's CLAUDE.md."
---

# Skill: bun-conventions

## When to apply
Use whenever you read, write, review or run code in the `cospace-mas` workspace. The root `CLAUDE.md` is authoritative; this skill makes its rules actionable.

## Procedure
1. Run commands with Bun only: `bun <file>`, `bun run <script>`, `bun test`, `bun check`, `bun fmt`, `bun install`, `bunx <pkg> <cmd>`. Never substitute node, npm, yarn, pnpm, ts-node, jest, vitest or webpack.
2. Prefer Bun APIs: `Bun.serve()` (not express), `bun:sqlite` (not better-sqlite3), `Bun.redis` (not ioredis), `Bun.sql` (not pg), built-in `WebSocket` (not ws), `Bun.file` (not node:fs readFile/writeFile), `Bun.$` (not execa).
3. Frontend changes use HTML imports with `Bun.serve()`: `<script type="module" src="./frontend.tsx">` and `<link>` stylesheets. No Vite.
4. Do not add dotenv — Bun loads `.env` automatically.
5. Verify before reporting done: `bun check` for types and `bun test` for behavior. Run the smallest command that covers the change first, then the full checks.
6. Report the exact commands you ran and their exit codes. Never claim verification you did not perform.
