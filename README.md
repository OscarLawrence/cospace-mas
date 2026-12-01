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
`gemini`, `qwen`, `claude`, `codex`, and `kilo` when building. Claude and Codex include
their standalone CLIs and ACP adapters. Once configured, these optional agents
can be used with `bun run src/client.ts`.

```bash
EXTRA_HARNESSES="gemini codex kilo" docker compose build dev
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
The manager is the team's sole point of contact: it delegates operational
work, reviews the results, and reports back in the same chat.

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
`.space` teams currently require `OpenCode` or `Kilo`.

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

Ask the manager to coordinate a change, for example: “Create a release-notes
skill, an agent that uses it, and a `/release-notes` workflow.” The manager
works from the active team roster and can only call delegation tools. It keeps
the team coherent by routing work to specialists and reviewing their results.
The agent creator can use `space_update-agent`, and the tool creator can use
`space_assign-tool` or create and assign a tool together with
`space_create-tool`. These tools edit the `.space/` draft. Type
`/reload` to validate it and reconnect OpenCode to the same conversation with
the new revision. On validation failure, MAS reports the file and error; the
current manager and its delegates keep using their previous revision.

### Drafts, revisions, and write access

- `.space/` is the editable draft. On first use, MAS validates it and saves a
  snapshot under `.mas-space/`. After that, new ACP connections use the last
  published revision, even if the draft is broken. `/reload` validates a new
  snapshot before atomically replacing the last-known-good pointer. The Compose
  workspace bind mount preserves this store across container restarts. Keep the
  store if you need to recover from a broken draft; deleting it requires a valid
  draft on the next connection.
- A live connection, its assigned tools, and its delegates are pinned to
  the same snapshot. Other live chats keep their snapshots when one chat
  reloads. Reconnecting later uses the last published revision. MAS retains
  previous snapshots for live connections; there is no automatic pruning yet.
- Structured tools copy the draft, apply all changes for the call, validate the
  whole candidate, then atomically exchange the draft directories. A failed
  operation leaves the original draft untouched. This requires Linux/glibc and
  a filesystem that supports atomic directory exchange (as in the development
  container on supported mounts). Reload and structured tools share a lock;
  pause manual edits and other draft writers during those operations because
  external writers do not take that lock. Structured edits require a valid
  starting draft; repair a malformed file before using them.
- The revision boundary is enforced by MAS's paths and tool code: structured
  editors write the draft, and the stock `space_write-file` rejects the revision
  store, symlinks, and hard-linked files. OpenCode profiles deny unassigned tools
  by default. These controls are **not an OS sandbox**: an assigned
  `space_run-command` or custom module runs as the same user as MAS and can
  change `.mas-space/` directly. Module imports outside the revision are also
  live workspace code. Limit shell and module tools to trusted use; prompt
  instructions cannot enforce filesystem isolation.

### Define the team in `.space/`

| Path | Format |
| --- | --- |
| `space.yaml` | `version: 1` and the ID of the `manager` agent |
| `agents/<id>.md` | YAML frontmatter with `description`, optional `model`, `skills`, `tools`, and optional `taskRole`; Markdown instructions |
| `skills/<id>/SKILL.md` | YAML frontmatter with `name` matching the folder and `description`; Markdown instructions |
| `commands/<id>.md` | YAML frontmatter with `description` and suggested `agent`; Markdown prompt for the manager with optional `$ARGUMENTS` |
| `tools/<id>/tool.json` | Tool manifest with a `description`, `kind`, and inputs for custom tools |

The seed team explicitly selects models for the OpenAI OAuth connection:
`openai/gpt-5.6-terra` for the manager, builder, tool creator, and reviewers;
`openai/gpt-5.6-luna` for exploration, skill scouting, agent authoring, and model
inventory. Verify access with a short prompt using your own login: a model
listed by `opencode models` isn't necessarily available to that account. For a
different provider, set `model: provider/model` in each agent's frontmatter to
an available equivalent. If using `MAS_MODEL_POLICY`, approve the models used by
the manager and specialists in that policy too. Type `/reload` to activate changes
to agent definitions.

### Model policy and fallbacks

Set `MAS_MODEL_POLICY` to the absolute path of an operator-managed YAML file to
enable model routing for team chat and `space_delegate`. Put it outside the agent workspace.
With Compose, put it in the `dev-home` volume and set `MAS_MODEL_POLICY` to its
container path (e.g. `/home/dev/model-policy.yaml`) before starting `dev`.
Without this setting, MAS uses the agent or harness default and does not switch models.

Example policy (replace the provider and model IDs with ones available to your
OpenCode login):

```yaml
version: 1
auto: shadow                  # off (default), shadow, or on
allowMetered: false           # blocks metered and unknown billing by default
defaultRoute: fast            # used when the agent has no model in frontmatter
connections:
  chatgpt:
    provider: openai           # OpenCode provider ID, unique per connection
    billing: included          # included, free, metered, or unknown
    autoReservePercent: 15     # skip automatic selections below this headroom
    telemetry:
      kind: codex
      home: /home/dev/.codex    # the same ChatGPT account as the OpenCode login
  backup:
    provider: opencode
    billing: free              # verify billing for your specific account and model
routes:
  fast: { connection: chatgpt, model: openai/YOUR_FAST_MODEL }
  deep: { connection: chatgpt, model: openai/YOUR_DEEP_MODEL }
  backup: { connection: backup, model: opencode/YOUR_FREE_MODEL }
agents:
  manager: { fallbacks: [fast, backup] }
  builder: { fallbacks: [backup] }
  reviewer: { fast: fast, deep: deep, fallbacks: [backup] }
```

- **Default:** Omit `route`. With a policy configured, the agent's `model:`
  must match an approved route. If it has no `model:`, MAS uses `defaultRoute`.
  For the seed team, add routes for both configured model IDs before enabling the policy.
- **Override:** Pass `route: "deep"` (or another approved alias) alongside
  `agentId` and `task`. It applies to one delegation. If the route is blocked,
  the tool returns the reason.
- **Automatic:** Pass `route: "auto"` for an agent with tier mappings. Local
  rules classify clear routine or reasoning-heavy tasks before execution. If
  there is no match or the candidate is blocked, MAS tries the approved default.
  `shadow` keeps the default and returns the proposed selection in
  `routing.shadow`; `on` applies it. The tool result includes the selected
  model and a routing reason.
- **Fallback:** Set up to three ordered route aliases per agent in `fallbacks`.
  This works independently of `auto`. MAS skips models it already attempted and
  checks billing, known quota exhaustion, and `autoReservePercent` before each
  fallback. A blocked default, rejected model selection, or provider failure
  before any reply or tool call can trigger a switch. An explicitly requested
  override that fails its policy check is rejected. A refusal or cancellation is
  never retried. A switch applies to that turn only, using the same conversation
  for manager chat and the same validated team revision for the turn and its delegates.

The TUI shows switches and final turn failures. Specialist switches and failures
are shown when the delegation tool reports back. MAS does not replay a prompt
once the harness reports reply content or a tool call, or when a timeout leaves
the outcome uncertain. The OpenCode chat can accept a new message after a failed
turn; Esc still cancels the running turn and disconnects the TUI.

`MAS_TURN_TIMEOUT_MS` defaults to `120000` (120 seconds); set it on the MAS server
to an integer from `1` to `600000`. The budget covers model selection, harness
startup, and all attempts for a turn. REST `/ask` also has a 120-second request
limit. OpenCode 1.19.6 translates provider errors on the assistant message into
`session/prompt` JSON-RPC errors; MAS handles those directly. If OpenCode keeps
retrying internally or never answers ACP, the deadline ends the turn.

`model-curator` can call `space_model-access` to see aliases, declared billing,
and sanitized quota windows. Reload the space to make this tool available in
existing revisions. Policy file changes are read on subsequent tool calls and
do not require `/reload`.

**Quota sources:** `codex` queries the installed Codex App Server for the plan
and usage windows for the specified Codex home. The default bucket used for
routing is `codex`; set `quotaBucket` on the connection if appropriate. For
Claude Code, set `telemetry: { kind: claude-statusline, file: /absolute/quota.json }`
and use the following as (or within) your Claude Code status-line command:

```sh
bun /absolute/path/to/cospace-mas/src/space/subscriptions.ts /absolute/quota.json
```

The collector writes only quota percentages and reset times. Use a private
directory writable by the status-line process and readable by MAS. Each source
must describe the same account as its OpenCode connection; MAS does not verify
account equivalence or configure the provider login. For OpenCode Go or other
connections without live telemetry, omit `telemetry` and optionally declare
`plan`. Missing, stale (over 15 minutes old), and expired quota data is reported
as unknown; the route then relies on declared billing policy. Configure
subscription overage and hard spending limits with the provider. Routing checks
apply to team prompts and delegations; they do not cap provider-side spending.

**Next step:** model and quota awareness is the planned follow-up to this
section — a space that selects routes from measured availability and spend,
reports its remaining budget to the team, and declares a per-space share of a
shared subscription that is enforced below the plan's real limit. The design,
phases, and open decisions are in
[docs/resource-awareness.md](docs/resource-awareness.md). Nothing there is
implemented yet; the behaviour above is current.

### How space tools run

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

MAS validates references and the OpenCode/Kilo adapters register native profiles
and skills through a per-process config. ACP attaches a stdio MCP server
exposing the selected member's tools. OpenCode and Kilo are the current `.space` adapters.

### Optional space knowledge base

The CoSpace launcher sets `MAS_KB_URL` on each registered MAS runtime. An
operator running MAS separately can set it to the base URL of a trusted,
compatible CoSpace KB service. When it is set, OpenCode team agents get
`space_kb-home`, `space_kb-get`, and `space_kb-search`; these names take
precedence over same-named workspace tools. The tools read Markdown and return
the current database version. MAS does not provision a KB on its own, write
pages, pin reads to a revision, or record a Git review workflow there.

The sibling CoSpace Docker smoke test uses scripted ACP to call the real MCP
handlers and database. It does not establish that a live model will choose the
right tool or cite a page correctly.

### Durable tasks (optional)

Set `MAS_TASK_URL` to the trusted CoSpace task API base URL (including any path
prefix), and supply `MAS_TASK_TOKEN` to the MAS server process. Use HTTPS if the
API crosses an untrusted network. Do not put the token in the model provider,
TUI, `.env` files readable from the workspace, or agent workspace configuration.
MAS sends the token only as an HTTP Bearer credential to the configured task
API and does not follow redirects.
MAS strips task credentials from spawned ACP environments; the MCP entrypoint
also clears them before loading workspace tools. This is not a sandbox for
untrusted local code running under the same OS identity as MAS.

The `.space` manager gets `space_task-create`, `space_task-list`,
`space_task-get`, `space_task-checkpoint`, `space_task-propose`, and
`space_task-review`. Use the latest task `version` for mutations that require
`expectedVersion`. Review records a verdict and findings for a candidate; it
does not approve or integrate it. The task controller evaluates approval,
integration, capability activation and policy changes against private authority
state; it does not read authority from the workspace or candidate. These task
tool names are reserved by MAS.

A nonmanager agent may declare `taskRole`. `docs-builder` exposes one scoped
Markdown edit tool, and `candidate-reviewer` exposes exact candidate evidence
and advisory review. Both omit the KB write tool. A task controller may also
assign per-task pilot access to a `pilot-specialist`: the bridge then exposes
only the patch, review, approve or merge tools that the controller grants for
the selected task. The bridge sends the agent's team ID to the controller and
reports the controller's decision. This is task-operation authorization, not a
filesystem sandbox; do not give workspace or shell tools to untrusted agents.

The manager creates typed tasks for new work that needs tracking and reports
the task UUID. Creation does not switch the conversation to the new task:
enter `/resume <task UUID>` in manager chat before asking the manager to
delegate work on it. MAS reports the selected task and includes a bounded
snapshot in the first turn of a fresh ACP conversation. Selection scopes
`space_task-knowledge-status`, `space_task-knowledge-search`,
`space_task-knowledge-get`, and `space_task-knowledge-put` for the manager and
delegated specialists; none takes a task ID. Use `/new` to start without a task.
Reconnecting with the same ACP session ID restores task selection while the
same MAS server instance is running; after a server restart, use `/resume` again.

**Host contract:** `GET /tasks` returns `{tasks}`. `GET /tasks/:id` returns
`{task}` with the matching UUID in `task.id` and the current `version` (an
unwrapped task is also accepted). Creation and task mutations send JSON to
`POST /tasks`, `POST /tasks/:id/checkpoint`, `POST /tasks/:id/propose`, and
`POST /tasks/:id/review`. Review sends `expectedVersion`, `candidateId`,
`verdict` (a host-validated string), and `findings` (a string array).
Page reads/writes use `GET`/`PUT /tasks/:id/pages/:slug`. Search uses
`GET /tasks/:id/search?q=...`. Before a write (including page creation), use
`task-knowledge-status` (`GET /tasks/:id/branch`) and pass its opaque string
`revision` unchanged as `expectedRevision`. PUT requires a nonblank title of
at most 200 characters and a nonblank body of at most 32,000 characters. On a
409, re-read branch status and the existing page before retrying.

Pilot bridges add `GET /tasks/:id/pilot-access` and
`POST /tasks/:id/patch`. An authorized pilot operator also uses
`POST /tasks/:id/approve` and `POST /tasks/:id/merge`; these are the same exact
candidate endpoints as the human operator CLI. Delegated requests carry
`X-CoSpace-Actor` and an agent credential supplied by the MAS host. The
controller returns only the tools the selected task's enrollment grants.

For task delegation the host must provision the task branch and report
`task.worktree` as an absolute directory path **inside the MAS container**;
mount both the checkout and its Git metadata so they are usable there. MAS
re-fetches this path before delegation and refuses to fall back to the main
workspace if the path is missing or unavailable. It starts the specialist and
its module tools there while retaining the manager's pinned team definitions.
The default builder can edit with its assigned `write-file` tool and commit
with `run-command` in that checkout. `write-file` checks paths against its
working directory; `run-command` starts there but runs trusted shell commands
with the local user's permissions. Working-directory routing is not a shell
or filesystem sandbox.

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
