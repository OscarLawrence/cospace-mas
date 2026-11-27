# cospace-mas

To install dependencies:

```bash
bun install
```

## Docker development environment

The Ubuntu 24.04 image includes OpenCode, Bun, Node.js, Python, Git, a C/C++
toolchain, and terminal tools such as `rg`, `fd`, and `jq`.

From the repository root:

```bash
docker compose up --build -d dev
docker compose exec dev opencode auth login
```

Compose installs the locked dependencies and starts the MAS API at
`http://127.0.0.1:3000`. Set `MAS_PORT` to change the published host port.
Use `docker compose logs -f dev` to follow startup and request errors, or
`docker compose exec dev bash` to open a shell in `/workspace`, a read/write
mount of this checkout. The `dev-home` volume keeps your provider credentials,
settings, and sessions across restarts and rebuilds. `docker compose down -v`
removes that volume and its saved login. Dependencies live in a separate volume.

To add other harnesses, set `EXTRA_HARNESSES` to a space-separated list of
`gemini`, `qwen`, `claude`, and `codex` when building. Claude and Codex include
their standalone CLIs and ACP adapters. Once configured, these optional agents
can be used with `bun run src/client.ts`.

```bash
EXTRA_HARNESSES="gemini codex" docker compose build dev
docker compose run --rm dev codex
```

The container runs as a non-root user with UID/GID `1000:1000` by default. On
Linux, if your IDs differ, build with `DEV_UID=$(id -u) DEV_GID=$(id -g)` before
the first run so generated files are owned by your host user. You can also put
these values and `EXTRA_HARNESSES` in a local `.env` file for future builds.

## MAS terminal client (OpenTUI)

Start the MAS service as above, then open the client in a terminal:

```bash
docker compose exec dev bun run tui
```

If `dev` was already running when you updated the checkout, run
`docker compose exec dev bun install --frozen-lockfile` first.

The client streams replies from the MAS WebSocket API. The container runs the
agents using its workspace and provider login. To launch the TUI from the host
instead, run `bun install` and `bun run tui` from this checkout. It connects to
`http://127.0.0.1:3000` by default, using `MAS_PORT` if set. Override the address
with `MAS_URL` or `--url`.

For the local Compose service, type `/auth` in the TUI to open the OpenCode
provider picker. Complete the login in the prompt that opens. On success, the
TUI reconnects to MAS. If you cancel, use `/reconnect` to return to chat.
Credentials are stored in the container’s `dev-home` volume. This command is
available with the default harness or `--acp OpenCode` at `127.0.0.1` on the
configured `MAS_PORT`.

Enter sends a message. Shift+Enter or Alt+Enter adds a line break in supported
terminals. Scroll the transcript with the mouse or Page Up/Page Down. Esc
cancels an active turn by closing the connection; `/reconnect` resumes from the
last known session ID without resending the interrupted prompt. Use `/new` for
a fresh chat and `/help` for client commands. Talk to the manager in plain
language, or use a workflow shortcut such as `/team` or `/review-team`.
The manager decides whether to delegate and reports back in the same chat.

Ctrl+C or `/exit` closes the client and prints the session ID. Use `--session`
to resume the conversation (the on-screen transcript starts empty). Use the
same `--agent` and `--acp` options when resuming if you used them to start it.

```bash
bun run tui --session "$SESSION_ID"
```

## MAS API

This is a local development API. OpenCode login configures the provider used by
MAS; clients of the API share that provider account and workspace. Keep the
published port on loopback and use it only with trusted local clients.

`GET /health` checks whether the server is up. It does not check provider login.

### REST: ask

```bash
curl http://127.0.0.1:3000/ask \
  -H 'Content-Type: application/json' \
  -d '{"question":"What can this team do?"}'
```

`POST /ask` returns `{ "response": "…", "sessionId": "…" }`. Add `sessionId`
to resume a session. The manager handles ordinary questions and workflow
shortcuts in a `.space` workspace. `agentId` is an explicit override for testing
a team member directly. `acp` optionally selects an installed harness by name;
`.space` teams currently require `OpenCode`.

### WebSocket: chat

Connect to `ws://127.0.0.1:3000/chat`. The same optional `sessionId`, `agentId`,
and `acp` values can be passed as query parameters. Each socket runs one chat
session. Send a text frame containing JSON such as
`{"question":"What can this team do?"}` after each `ready` event.

| Server event `type` | Fields | Meaning |
| --- | --- | --- |
| `ready` | `sessionId` | Ready to receive the next question. |
| `chunk` | `text` | A piece of the agent's response. |
| `done` | `stopReason` | The current agent turn ended. Wait for `ready` before sending again. |
| `info`, `error` | `message` | Chat status or an error. |
| `closed` | `sessionId` | The chat ended normally and the server is closing the socket. |

Manager workflow shortcuts, `/reload`, and `/exit` also work as chat questions.
Closing the socket stops its active ACP process. To resume later, save the
session ID from `ready` and use it on the next connection.

## Chat with the team manager in a terminal

Install OpenCode and configure a model (`opencode auth login` for providers that
require it). From this repository, run:

```bash
bun run src/index.ts
```

This starts `new MAS().chat()` with the manager from `.space/space.yaml`.
Try `/team` to see the team or `/review-team <focus>` to request a review. The
manager can use `space_delegate` to ask a specialist in a separate session, then
use the result to answer in the manager conversation. `/exit` prints the
manager's session ID. To reconnect, run `bun run src/index.ts <session-id>`
from the same directory.

Ask the manager to create a capability, for example: “Create a release-notes
skill, an agent that uses it, and a `/release-notes` workflow.”
The manager uses `space_create-tool` to create tools and can assign a new tool
to an existing agent in the same call. Type `/reload` after editing or creating
agents, skills, commands, or tools. MAS validates the updated team, restarts
OpenCode, and reconnects to the same session ID.

### Define the team in `.space/`

| Path | Format |
| --- | --- |
| `space.yaml` | `version: 1` and the ID of the `manager` agent |
| `agents/<id>.md` | YAML frontmatter with `description`, optional `model`, `skills`, and `tools`; Markdown instructions |
| `skills/<id>/SKILL.md` | YAML frontmatter with `name` matching the folder and `description`; Markdown instructions |
| `commands/<id>.md` | YAML frontmatter with `description` and suggested `agent`; Markdown prompt for the manager with optional `$ARGUMENTS` |
| `tools/<id>/tool.json` | Tool manifest with a `description`, `kind`, and inputs for custom tools |

Set `model: provider/model` in an agent's frontmatter to select its model. Use
`opencode models` to list available IDs. Omit `model` to let OpenCode choose.

Tool inputs are an object keyed by argument name, with `{ "description": "...", "required": false }`
as each value (`required` defaults to `true`). A `template` tool interpolates
`{{input-name}}` from those inputs. A `module` tool calls the default export of
its sibling `index.ts` with `(inputs, { cwd })`; return text or a JSON-serializable
value and keep stdout free for the MCP protocol. Assigned modules run with the
local user's permissions when called. The seed team's `builtin` tools are
implemented by MAS. A tool with handler `delegate` can only be assigned to the
manager. It takes `agentId` and `task`, and returns the specialist's response
using that specialist's own model, skills, and tools. The manager's instructions
and assigned tools define how it coordinates the team.

MAS validates references and the OpenCode adapter registers native profiles
and skills through a per-process config. ACP attaches a stdio MCP server
exposing the selected member's tools. OpenCode is the current `.space` adapter.

## Chat with a raw ACP agent

```bash
bun run src/client.ts
```

Pick a known agent found on your `PATH`, or choose **Custom command** for any
local agent that supports ACP over standard input and output. You can also
skip the menu by passing the agent's executable and arguments directly:

```bash
bun run src/client.ts -- opencode acp
bun run src/client.ts -- gemini --experimental-acp
```

Install and sign in to your agent as needed before launching the client. The
chat uses one session in your current directory, streams each reply, and
cancels tool permission requests. Type `/exit` or press Ctrl+C to quit.

### Reconnect to a session with `MAS`

Both `ask()` and `chat()` return a `sessionId`. Save it with the agent name
and working directory, then pass it back in a later call:

```ts
import { MAS } from './src/main.ts';

const cwd = process.cwd();
const agent = 'OpenCode';
const { sessionId } = await new MAS(cwd).ask('What can this team do?', undefined, null, agent);

// Later, with the same agent and working directory:
const mas = new MAS(cwd);
await mas.ask('What capability should we add first?', undefined, sessionId, agent);
await mas.chat(undefined, agent, sessionId);
```

The agent must still have the session and support ACP `session/resume` or
`session/load`. If it rejects the ID, the call fails instead of starting a new
conversation. For a non-manager session, pass the same team agent ID as the
final argument to `ask()` or `chat()`.

### How the client is organized

- [`src/client.ts`](src/client.ts) owns the terminal: agent selection, prompt
  input, reply formatting, and Ctrl+C. Extend `renderTurn` to display additional
  ACP updates, such as plans or tool progress.
- [`src/acp/agents.ts`](src/acp/agents.ts) lists known launch commands and checks
  whether their executables are on `PATH`. Add a preset here to extend the menu.
- [`src/acp/session.ts`](src/acp/session.ts) owns the subprocess, ACP handshake,
  and session lifecycle. Add client-side handlers and their advertised
  capabilities in `withAcpSession`. To support another transport, supply an ACP
  stream to that helper instead of using the subprocess pipes.

To type check:

```bash
bun check
```

Run `bun fmt` to format the code.

This project was created using `bun init` in bun v1.4.4. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.
