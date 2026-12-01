# Model and quota awareness

**Status: immediate next step. Design only — none of this is implemented.**
Nothing described here exists in the codebase yet; the current behaviour is
described in [Model policy and fallbacks](../README.md#model-policy-and-fallbacks).
§1 describes the working tree at the time of writing; `src/harness/common.ts`
and this file have since been committed, so re-check the table against the
current HEAD.

The goal is a space that selects models autonomously from what is actually
available and efficient, and plans its own work around the resources it has. An
operator must also be able to point a space at a subscription and cap that
space *below* the plan's real limit, so several spaces can share one
subscription without any one of them consuming the account.

---

## 1. What exists today

Reading the code, model selection is a lookup, and quota is a gate:

| Concern | Current behaviour | Location |
| --- | --- | --- |
| Selection | Static table: agent `model:` → route alias, `route: auto` → `fast`/`deep` from two regex rules | `src/space/model-routing.ts` (`routeDelegation`, `classifyTask`) |
| Availability | Read once per call, then discarded | `routeAvailability`'s per-call `reads` map |
| Quota meaning | Allow/deny only. `usedPercent >= 100` blocks; `>= 100 - autoReservePercent` blocks *automatic* picks | same |
| Unknown quota | Treated as neutral: `quota === 'unknown'` returns "available" | same |
| Accounting | None. `runTurn`'s `problems` survive only in switch `info` lines and the final error, so a successful turn records nothing | `src/main.ts` |
| Team visibility | None. The manager never learns what is left | `src/harness/common.ts` (`buildSpaceContext`); `workflow.ts` only rewrites slash commands |
| Attribution | Provider reports whole-account percentages only; ACP exposes no token counts | `src/space/subscriptions.ts` |

Two consequences worth stating plainly, because they drive the design:

1. **Every delegation re-reads quota, and every read is a subprocess.** Two
   multipliers stack. `routeAvailability` builds its cache inside one call and
   `fallbackRoutes` builds a *new* one per alias, so a single delegate walking
   three fallbacks can spawn three `codex app-server` processes (2.5 s timeout
   each). Worse, `space_delegate` is served by `src/space/mcp.ts`, which runs as
   a stdio subprocess per ACP session and calls `new MAS(...).delegate(...)`
   inside it: N parallel delegates are N processes, so a per-process cache
   cannot deduplicate a fan-out at all. The `model-access` tool re-reads every
   connection per call too.
2. **The space cannot be economical on purpose.** It can be told "this is
   exhausted", never "this is 12% of the window and the work is 40% done". No
   plan, no reservation, so it cannot choose *not* to spend.

## 2. Principles

1. **The model plans; the router enforces.** Quota must be enforced in code.
   An instruction that says "be frugal" holds only while the model cooperates,
   and it is the first thing dropped under context pressure.
2. **Plan, share, and consumption are three different numbers.** See §3. They
   live in three places and are never derived from each other silently.
3. **Unknown is a risk, not permission.** Missing or stale telemetry should
   make a route *less* attractive, not free to use. This applies to automatic
   selection only: explicit and default routes keep the documented v1 rule
   ("the route then relies on declared billing policy"), or Phase 0 stops being
   behaviour-neutral.
4. **Degrade before blocking.** Being below a share should change the model and
   the decomposition, not fail the turn.
5. **One ledger, one writer.** Accounting must be append-only and shared across
   processes, or the caps are decorative. It is also best-effort: an accounting
   failure must never fail a turn.

## 3. Usage settings: authenticate a space, cap the space

The wanted arrangement is: one subscription credential, several spaces, each
space limited to a slice of it. That needs three separate concepts, today
mostly collapsed into `connections`:

| Concept | Meaning | Owner | Source |
| --- | --- | --- | --- |
| **Plan** | What the provider actually allows for the account | Provider | `codex` / `claude-statusline` telemetry, else declared |
| **Share** | How much of the plan this space may use in a window | Operator, per space | New usage settings |
| **Consumption** | What this space has actually spent | MAS | Ledger: units, characters, observed deltas |

A space *authenticates against an account* (one credential home, one telemetry
source) and *declares a share of it*. The share is a cap, never a guarantee: an
unused share does not accrue and does not transfer.

Each share belongs to a **stable space key** — the key under `spaces:` below —
and every ledger record carries it. Without one, two installations that both
call a space `genesis` would each claim 25% of the same 40% budget. Record the
policy path and a hash alongside each key so a same-key/different-policy
collision is reported instead of silently over-committed.

### 3.1 Proposed configuration

Extends `MAS_MODEL_POLICY` to `version: 2`. Accounts are shared; usage settings
are per space. Sketch:

```yaml
version: 2
auto: on
allowMetered: false

accounts:
  chatgpt-main:                       # one provider login, shared by spaces
    provider: openai
    billing: included
    telemetry: { kind: codex, home: /home/dev/.codex }
    quotaBucket: codex
    ledger: /home/dev/state/accounts/chatgpt-main
    reservePercent: 10                # held back for interactive human use
    maxInFlight: 2

spaces:
  genesis:
    account: chatgpt-main
    windows:                          # percent points of the plan, per window
      "codex/300": 25                 # bucket/minutes, as telemetry identifies it
      "codex/10080": 40
    onExhausted: degrade              # degrade | block | ask
  scratchpad:
    account: chatgpt-main
    windows:
      "codex/300": 10
      "codex/10080": 20
    onExhausted: block

routes:
  fast:  { account: chatgpt-main, model: openai/YOUR_FAST_MODEL, class: { tier: fast, weight: 1, quality: 0.7 } }
  deep:  { account: chatgpt-main, model: openai/YOUR_DEEP_MODEL, class: { tier: deep, weight: 4, quality: 1.0 } }
  backup: { account: opencode-free, model: opencode/YOUR_FREE_MODEL, class: { tier: fast, weight: 1, quality: 0.5 } }

agents:
  reviewer: { fast: fast, deep: deep, fallbacks: [backup] }
```

Notes on the shape:

- `connections` becomes `accounts` because the thing being shared is the
  account, not the route. `provider` stays the OpenCode provider ID, so the
  existing provider-match validation is unchanged. Accept its consequence: the
  parser also rejects two accounts with the same provider ID, so a personal and
  a team ChatGPT login cannot coexist. Keep that rule deliberately or relax it
  to a per-account label; do not leave it unstated.
- `ledger` must be **outside every space workspace** and shared by every space
  bound to that account — the `dev-home`/`COSPACE_HOME` volume is the right
  place. Two spaces on different machines cannot share a cap; that is a
  deliberate limitation, not a bug to fix later with a daemon.
- `windows` keys are `bucket/minutes`, because that is how a window arrives:
  Claude is normalized to 300/10080 minutes, but Codex forwards
  `windowDurationMins` from the provider and that field is optional, so some
  Codex windows have no duration to match. A share for such a window is a load
  warning and is treated as unmatchable at runtime — never as free.
- Shares and reserve are in the same unit. `reservePercent` is account capacity
  kept out of every share: validate `sum(shares) + reservePercent <= 100` and
  enforce shares against the post-reserve budget. Today `autoReservePercent`
  gates only automatic picks, so state that v2's reserve applies to all picks,
  or explicit routes are restricted twice.
- `version: 2` must not orphan deployed files. `version` is currently
  `z.literal(1)`, strict, and the gateway writes these files: accept both and
  map v1 `connections` to `accounts` with no shares.
- `class.quality` (0–1, relative adequacy) and `class.weight` (relative cost)
  are the only inputs the scorer has. Without a declared quality field, §4's
  "fitness" has no source in the codebase.

### 3.2 Validation at load time

Reject at load:

- `sum(shares for a window) + reservePercent > 100`;
- a space bound to an account whose provider does not exist;
- two `spaces:` keys resolving to the same space identity, or one key declared
  in two policy files that share a ledger;
- two accounts resolving to the same `ledger` path.

Warn only, since a declared plan may still be adequate:

- a `bucket/minutes` window that no telemetry source for that account reports;
- a window whose duration the provider may omit, which enforcement cannot
  match at runtime.

The oversubscription check is the whole point of the feature: it turns "we
split the plan" from a convention into a startup error.

### 3.3 How a share is measured

Provider telemetry reports *whole-account* percentages, so it cannot say who
spent what. Accounting therefore needs a local currency with provider data as
reconciliation:

- **Primary currency: weighted turn units.** One unit ≈ one short single-model
  turn; a deep route costs more (the route `class.weight` above). Units are
  recorded per turn, per space key, per agent, per route.
- **A free secondary signal: characters.** `sendPrompt` already has the prompt
  and reply text, so record `promptChars`/`responseChars` with every turn at no
  calibration cost. It is the only signal that sees the dominant cost — a
  manager's large orchestration prompt — which per-turn weights cannot see.
- **Calibration, with limits.** Around each turn, read `usedPercent` before and
  after and store the delta next to the units spent. The rolling ratio gives
  points-per-unit, which converts shares into units so the router can decide
  before spending. It is only attributable when one turn was in flight on the
  account: calibrate under `maxInFlight: 1`, or only when a single turn covered
  the observation window. Discard zero, negative, and reset-crossing deltas, and
  samples where telemetry did not advance. `readSubscription` also accepts
  telemetry up to 900 s old, and `claude-statusline` files are written by the
  Claude Code status line, never by MAS turns — so Claude accounts cannot
  calibrate at all and fall back to static `class.weight`. Integer percentages
  quantize short turns to zero; keep percent points authoritative while the
  sample count is low.
- **Reservations are leases.** `reserve` returns a token that `record` commits
  or that expires, so a crashed delegate cannot hold share forever. Both take
  the space key explicitly.
- **Cross-process:** each space takes an advisory lock on the account ledger
  for read-reserve-write, so parallel spaces see each other's reservations
  rather than each computing headroom from the same stale read. Bun has no
  portable `flock`: specify the mechanism (`O_EXCL` lock file with a stale
  timeout is enough) and keep each append one line under 4 KiB.
- **Leakage is expected.** A human running `codex` by hand, or another tool on
  the same login, moves the provider percentage without a ledger entry. Treat
  measured plan headroom as authoritative for "is the account nearly done",
  and ledger sums as authoritative for "is this space over its share". When
  they disagree, the smaller number wins.
- **Caps stop cooperation, not code.** The ledger is a file the same OS user
  writes, and a specialist may hold `run-command` or a module tool. Enforcement
  defeats model drift and casual overuse; it is not a sandbox. See
  [non-goals](#6-non-goals).

## 4. Rollout

Each phase is independently shippable and useful. Order matters: every later
phase reads the ledger that Phase 0 introduces.

| Phase | Scope | Files | Done when |
| --- | --- | --- | --- |
| **0 — Observe** | One subscription cache per account per TTL, file-backed in the account state and coalesced by its lock; `quotaState`; decision + outcome ledger keyed by space. No routing change. | new `src/space/resources.ts`; `model-routing.ts`; `main.ts`; `space/mcp.ts`; `harness/common.ts` | A delegate fan-out causes at most one `codex app-server` spawn per account per TTL, and each turn appends at most one ledger record |
| **1 — Usage settings** | `version: 2` (v1 still loads) accounts/spaces/windows, space key, oversubscription and reserve validation, shared account ledger with locking and reservation leases, `onExhausted`. | `model-routing.ts`; `resources.ts`; README | Two spaces on one account stop at their own shares; combined sum stops before the post-reserve budget |
| **2 — Selection** | `estimateWorkload` replaces `classifyTask`; score `quality × trust × availability ÷ cost` from the declared `class` fields; tier escalation on failure, inside the existing no-retry-after-content rule; `unknown` penalized for automatic picks only. | `model-routing.ts` | `route: auto` picks the cheaper adequate route and records why |
| **3 — Planning** | Resource brief in the prompt; `urgency`/`budgetUnits` on delegation; `space_resources` registered like the `kb-*` tools; manager guidance. | `harness/common.ts`; `space/mcp.ts`; `space/task-bridge.ts`; `space/loader.ts` | The manager can split a job to fit the remaining budget without being told the numbers by the user |
| **4 — Feedback** | Persist `runTurn`'s successful outcomes as well as its `problems`, keyed by `(agent, route, tier)`; feed trust and demotion; surface in `/report`. | `main.ts`; `resources.ts`; `workflow.ts` | A model that keeps failing loses automatic selection without operator edits |

Phase 2's `trust` starts at a neutral prior and is only informed by Phase 4, so
scoring can ship before it has history.

### Phase 0 detail

`resources.ts` is the seam that makes the rest possible:

```ts
type QuotaState = 'fresh' | 'stale' | 'expired' | 'missing' | 'error' | 'unconfigured';

// One reader per turn. File-backed in the account state, TTL-bounded, and
// coalesced by the account lock so sibling delegate processes reuse one
// observation instead of each spawning their own app-server.
function accountReader(policy: Policy, account: string): AccountReader
type AccountReader = {
  quota(): Promise<{ state: QuotaState; windows: QuotaWindow[] }>;
  reserve(request: { space: string; units: number }): Promise<Lease | 'over-share' | 'over-plan'>;
};
function record(outcome: {
  space: string; account: string; agent: string; route: string;
  units: number; promptChars: number; responseChars: number; ok: boolean;
}): Promise<void>
```

`routeAvailability` takes the reader instead of building one, keeps its
`allow`/`deny` contract, and `runTurn` passes the same reader into both
`routeDelegation` and `fallbackRoutes` — otherwise a fallback chain still reads
once per alias. Because the delegate runs in the MCP child, the cache itself
must live beside the ledger rather than in module state, and the child needs the
state root in `buildSpaceContext`'s env list. `record` is best-effort and never
throws into the turn. No policy change, no user-visible behaviour change, so
Phase 0 can land on its own.

## 5. What the team should see

Injected in `buildSpaceContext` (which already returns the composed prompt),
not in `workflowPrompt` (manager slash commands only):

```text
Resources — account chatgpt-main (plan: pro; your share: 5h ≤25 pts, 7d ≤40 pts)
  5h  window: plan 62% used; your share 14 of 25 points used; resets 2h10m
  7d  window: plan 31% used; your share 9 of 40 points used; resets 3d
  routes: fast ok, deep ok, backup ok; automatic routing: on
Guidance: reserve `deep` for design and root-cause work. Two delegates can run
now; a third waits. At 80% of your 5h share, prefer `fast` and split the job.
```

Every number is in plan points; never put a share percentage beside a plan
percentage, because the denominators differ and the model will conflate them.
Kept short deliberately: it is prompt budget spent on every attempt, and
`composePrompt` is rebuilt inside `runTurn` for each candidate. A specialist
gets the same block, scoped to the space share it spends from — delegations are
billed to the space, not to a per-task budget; a per-task cap would belong in
the task contract, not the policy — plus a `space_resources` tool for a fresh
read when a turn drags on.

## 6. Non-goals

- **Anthropic/OpenAI billing integration.** Percent points of a plan, not
  dollars. No price list, no invoices, no credit accounting.
- **Capping provider-side spending.** Shares govern what *this space asks for*;
  provider overage limits remain the operator's job (unchanged from README).
- **A cross-host quota daemon.** Sharing is per host, per ledger directory.
- **Token-accurate accounting.** ACP has no usage reporting; units, character
  counts, and calibrated deltas are the honest ceiling.
- **Defending caps from the code they cap.** The ledger is a file the same OS
  user writes, and an assigned `run-command` or module tool can edit it, as with
  the revision store. Code enforcement defeats model drift and casual overuse,
  not a deliberate workspace.
- **Enforcing anything through prompts.** See principle 1.

## 7. Decisions needed before Phase 1

1. **Where do usage settings live?** `MAS_MODEL_POLICY` is one operator file per
   MAS process, and the gateway already chooses the path each space receives, so
   several spaces can share one file with no code change. Keep shares there, or
   in one gateway-owned file, and keep the ledger append-only *usage*. The
   earlier proposal — shares inside the account ledger, each MAS declaring only
   its own entry — put operator intent into runtime state and contradicts
   decision 5; drop it.
2. **What is a space's identity in the ledger?** Every share, reservation, and
   record needs it, so this blocks Phase 1. The `spaces:` key is cheapest, but
   two installations can both use `genesis`; decide whether that is a documented
   operator error or whether the key is machine-derived. The same answer
   determines how a duplicate-key collision is detected.
3. **Are shares percent points or units?** Percent points are operator-legible
   and plan-stable; units are precise but need calibration first. Starting with
   percent points and converting internally keeps both.
4. **What happens on `onExhausted: ask`?** Requires a manager-visible prompt
   path that does not exist for delegated specialists. Recommend shipping
   `degrade` and `block` first, and define the `degrade` ladder — which route is
   next when `fast` is also over share.
5. **Should a space's share be adjustable at runtime?** Reading the policy per
   call already works; writing it back from inside a space does not, and
   probably should not.

## 8. Verification

Phase 0 and 1 are testable without a provider: `subscriptions.ts` accepts a
status-line JSON file, so tests can drive quota windows directly, as
`model-routing.test.ts` already does for exhaustion and reserve. Required cases:

- one account read per TTL, reused across routes, candidates, and a fallback
  chain, including when the delegate runs in a separate child process;
- `stale` telemetry demotes `auto` picks but leaves explicit and default routes
  on their documented v1 path;
- two spaces over one ledger never exceed the account total, and a reservation
  held by one process is visible to the other before it commits;
- an expired lease returns its share rather than leaking it;
- calibration discards zero, negative, and reset-crossing deltas, and yields no
  points-per-unit at all for `claude-statusline`;
- one space at its share stops while the other still routes;
- oversubscribed shares fail policy load with a message naming both spaces;
- a `version: 1` policy still loads once the v2 parser ships.

A live check is still needed on the calibration in §3.3: whether real
`usedPercent` deltas under `maxInFlight: 1` are stable enough to convert shares
into units. If they are not, shares stay purely in provider percent and units
remain a fairness allocation only.
