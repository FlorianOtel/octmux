---
title: "octmux orchestra consumer contract (v2): cost path, badge over the API, subagent rows, fragility analysis"
created_at: 2026-06-03--16-50
created_by: Claude Code (Claude Opus 4.7 1M context)
updated_by: Claude Code (Claude Haiku 5.5)
updated_at: 2026-12-23--01-04
context: >
  Consumer-side reference for the cost display and the orchestra badge in octmux, on the OpenCode v2 backend. Mirrors
  oconona's docs/oconona--provider-contract-details.md (the provider spec) from the other end. Originally written for
  Stage 8 (filesystem discovery, v1); rewritten to the v2 reality in Stage 15.7 (2026-12-01): the badge state is read
  over the API from metadata.orchestra (Stage 15.4), subagent rows come from the v2 event translator, and the v1
  sections are marked as history. Verified live on OpenCode 2.4.3 with oconona's anthropic profile. The open
  subagent-row issue on 2.4.3 is in docs/TODO.md. Companion to docs/Stage8.md (history) and docs/Stage15.md.
---

# Stage 8 — octmux consumer-side contract: cost path, badge mechanics, fragility analysis

## Status and scope

This document is the **authoritative consumer-side reference** for octmux's integration with the oconona orchestra. It is the symmetric counterpart to `oconona/docs/oconona--provider-contract-details.md` (the provider spec): same contract, opposite end. Where oconona documents what it *writes*, this doc documents what octmux *reads*, *renders*, and *infers*. The contract surface is identical; the two docs must stay in sync.

The cost display (`Σ$`) and orchestra badge (now `♪ orchestra full/light - <title>`; pre-v8.1.5: `♪ orchestra -> …`; v8.1.6: title embedded in inflight file content, rendered passthrough as `♪ ${orchestraBadge.title}`) shipped in stages 8.0, 8.1, 8.2, and 8.2.1. See `docs/Stage8.md` for the implementation changelog.

The following are **out of scope** for this document:
- `/brain` / `/duo` skill internals — owned by oconona.
- OC daemon behaviour (HTTP API, SQLite schema) — upstream OpenCode.
- Cost attribution mechanics, hybrid attribution, segment-delta computation — owned by oconona's telemetry-summarize.py.

---

## Cost source — `refreshTokenUsage()`

### What octmux reads

| Endpoint | Purpose |
|---|---|
| `client.session.messages({ path: { id } })` | Sum `info.cost` for every `info.role === "assistant"` message in the parent session |
| `client.session.children({ path: { id } })` | Enumerate immediate child sessions (one level deep) |
| For each child: `client.session.messages({ path: { id: child.id } })` | Sum child assistant costs |
| `getContextWindow(client, providerID, modelID)` | Per-message context-window lookup for the bar fill |

**No `telemetry.json` files are read for cost.** The live SSE path is the authoritative source for the in-status-bar `Σ$X.XX`. `telemetry.json` is read only for completed-segment diagnostics (parser warnings).

### When it fires

- On every `session-idle` SSE event (after each model response completes).
- On every `message.part.updated` SSE event for `text|reasoning` parts (Stage 4.5.7: per-message refresh).
- On session switch (cost resets to 0 first, then refreshes).
- On manual operator resync (Stage 4.5.3 reconciler).

### File:line reference

`src/app.tsx:411–482` — `refreshTokenUsage(sid)` callback.

### Properties

- **Cumulative within OC session.** Does not reset between `/brain` / `/duo` invocations in the same octmux session. Resets on octmux restart (fresh process) and on session switch.
- **One level deep.** Subagents of subagents (grandchildren) are not counted. Multi-level orchestrations under-report.
- **NaN/negative guard.** `cost && !isNaN(cost) && cost >= 0` — defensive against malformed values from OC.
- **Silent on failure.** Network errors / missing endpoint → cost stays at last known value.

---

## v2 status (OC 2.4.3, Stage 15.7)

octmux is v2-only (Stage 15.5). The orchestra badge and the subagent rows are read and rendered through the Backend
seam and the v2 event translator. The filesystem discovery described in the older sections below (`.oc-session-id`,
`*-inflight` markers, `fs.watch`, `state.env`, `opencode.json` labels, `telemetry.json`) was removed in Stage 15.4 and
is kept only as history where a section says so.

Stage 15.7 verified the consumer side live on OpenCode 2.4.3 with the anthropic profile (oconona `active_profile:
anthropic`, Bedrock EU models `amazon-bedrock-eu/eu.anthropic.claude-*-5-5`): badge appears and clears, QuestionModal
forms, the edit guard (a plugin denial, shown as a tool error), `/brain` and `/duo` end to end, and the worktree flow.
The subagent row under the badge is **not** rendered on 2.4.3 in the one long run that was checked. That gap is the
open item in `docs/TODO.md` ("Subagent rows not rendered under orchestra badge on OC 2.4.3").

Consumer-irrelevant oconona features (no octmux change): the anthropic model profile itself, the worktree tools
(`orchestra_enter_worktree`, `orchestra_exit_worktree`), and the edit guard in the oconona plugin. octmux uses only the
`question` form path (QuestionModal) and the shared metadata contract below.

---

## Badge source — `Backend.getOrchestraState` (`metadata.orchestra`)

### Contract

oconona publishes the run state on the harness session's `metadata.orchestra` (contract in
`src/backend/v2-orchestra.ts`): `version`, `mode` (`brain` | `duo`), `title`, `active`, `updatedAt` (epoch ms), optional
`parserWarnings` and `outcome` (on the final write).

- `active` must be `true` for a badge. The final `active: false` write ends it.
- `updatedAt` older than 24 h is ignored (stale-after-crash guard). A non-boolean `active`, or a malformed `mode` or
  `title`, is ignored.
- A child session carries a copy of its parent's metadata, so `V2Backend.getOrchestraState` never reads a session with a
  `parentID`.

### Read path

1. `OrchestraWatcher` (`src/orchestra-watch.ts`) calls `Backend.getOrchestraState(sessionID)` every 5 s (`start()`
   poll) and on `setOcSessionID` / `refresh()`. There is no file watch.
2. `V2Backend.getOrchestraState` (`src/backend/v2.ts`, `GET /api/session/{id}`) parses the entry with
   `parseOrchestraMetadata` (`src/backend/v2-orchestra.ts`). Absent, stale, malformed or unreadable gives `null`.
3. `toBadge(state)` builds the badge only while `state.active`. `_updateBadge` emits `changed`, which `app.tsx` stores.
4. `trackRunEnd` emits `run-ended` (mode, `parserWarnings`, `outcome`) on the active → inactive transition of the
   REPL's own session. `app.tsx` commits it as a one-line notice.
5. No row is drawn for the harness session, so its model is not read and no provider-name lookup runs (`listProviders()`
   was used only for the removed parent label, Stage 15.17). The `opencode.json` read is gone.

### Parser warnings

`parserWarnings` come from the metadata entry, not from `telemetry.json`. octmux no longer reads `telemetry.json`. The
` !` indicator and the `run-ended` notice use the `parserWarnings` array.

### Known limits

- A run that stops without a final `active: false` write keeps its badge until the entry is more than 24 h old.
- The badge and rows update on the 5 s poll (badge) or on the event stream (rows), not on each oconona write.

---

## Worker rows — `metadata.orchestra.workers` (Stage 15.15)

**The orchestra badge no longer draws its rows from the subagent events below.** A v2 `subagent` call ends at once, so the event-driven row ended at once too. The rows now come from the harness session's `metadata.orchestra.workers`, which oconona v8.10.0 publishes (contract: oconona `docs/oconona--provider-contract-details.md` §v8.10.0).

- **Source.** `src/backend/v2-orchestra.ts` parses `workers` defensively (malformed entries are dropped; other fields get defaults). `src/orchestra-watch.ts` reads the state on each poll and builds one row per running worker (`OrchestraBadge.workers`). The poll is 2 s while a run badge shows, 5 s when idle.
- **Subagents only.** The expanded rows are for Brain's subagents only, never the harness/Brain session. The badge has no row for the harness, and the state does not carry its model, cumulative tokens, latest tool step or top-level `startedAt` (all removed in Stage 15.17).
- **Row.** `<role, padded to 16> <provider/short model> · <activity> · ctx <used>/<limit> (<pct>%) · <elapsed> · <tokens> tok`, with no cost. Formatting is in `src/components/StatusLine.tsx` and `src/utils/formatters.ts`. Five worker rows, then "+N more" (the cap counts workers only).
- **Σ$.** The running cost is the session's own cost plus every descendant's, from the server's session tree (`src/backend/v2-cost.ts`, `RunningCostWalk`). The walk is `parentID`-based, with a depth bound of 6, a cycle guard, keep-last on failure, and listings reused for 3 s. It does not depend on the `workers` list.
- **Inert.** `notifySubagentStarted/Ended` remain in `orchestra-watch.ts` but are not called on the orchestra path. `subagent-rows.ts` does not depend on them.
- **Known limit.** A worker that starts and ends inside one 3 s publisher tick never appears in `workers`, so it gets no row. Its cost still counts in Σ$.

The event-driven section below is the Stage 15.11 / 15.12 path. It still produces the plain (non-orchestra) subagent rows, and it is kept here as history for the orchestra badge.

---

## Subagent rows — v2 event translator

Rows come from the v2 frames translated by `V2EventTranslator` (`src/backend/v2-events.ts`). It returns `ReplEvent`s
that `app.tsx` routes to the watcher. The v1 pairing in `src/events.ts` (`tryPair`, `openTaskPartIDs`,
`unpairedChildren`, `taskToChild`, the `task` tool name) is removed. `src/events.ts` now holds only the `ReplEvent` and
`FormField` types.

### Start

1. `session.tool.input.started` for a tool named `subagent` → `startTool` records `subagentCalls.set(callID, {})`
   (about `src/backend/v2-events.ts:893`). Debug: `v2 subagent call start`.
2. `session.created` with `parentID` equal to the REPL's session → `childCreated` (about `:1046–1070`). It adds the
   child to `children` and pairs it with a pending `subagent` call by title (`pairChild`, about `:1088`): the call's
   description equals the child frame's `title`. Returns `subagent-detected` (sessionID, agent, model as
   `providerID/id`, description). Debug: `v2 subagent child paired … via=title`, or `… unpaired`.
3. `session.tool.progress` with `metadata.sessionID` → `linkSubagent` (about `:1160`) links the call to the child when
   title pairing did not happen (`via=progress`).

The watcher turns `subagent-detected` into `notifySubagentStarted`, which pushes a row. With no badge yet, the start
goes to `_pendingSubagentQueue` and is drained by `_updateBadge` when a non-null badge arrives (dedupe by sessionID).

### Activity

Frames of a tracked child go to `childFrame` (about `:1120`). A non-end frame emits `subagent-activity` (with a
timestamp), which `notifySubagentActivity` turns into the row's `lastActivityAt`. The spinner freezes after 120 s of
inactivity (§Activity indicator).

### End

- `session.execution.succeeded`, `session.execution.failed` or `session.execution.interrupted` of the child →
  `childFrame` returns `subagent-ended` and removes the child from `children`.
- `session.tool.success` or `session.tool.failed` of the parent's `subagent` call → `withSubagentEnd` (about `:1198`)
  forces the end of its paired child if the child has not ended (`childEnded=true` in the debug log). This is the
  path seen live on 2.4.3.
- Parent turn end: `app.tsx` handles `parent-turn-end` (idle, abort or error) by calling
  `notifyAllSubagentsEnded()`, which sweeps any orphan rows. The error path does the same (`app.tsx` about `:802`).

### Watcher invariants

- Every emit makes a new top-level badge reference (`this.badge = {...this.badge}`) before `emit("changed")`, so React
  sees the change (§Render-side invariants).
- Queue cleanup with no badge (Stage 15.7): `notifySubagentEnded` for a queued start removes it from
  `_pendingSubagentQueue`, and `notifyAllSubagentsEnded` clears the queue. Before this, a queued start could drain later
  as a stale row. Covered by `src/orchestra-watch.test.ts`.
- Rows survive the 5 s refresh: `refresh()` keeps `subagents` when it rebuilds the badge.

### Debug log (`OCTMUX_DEBUG_SSE=1`)

- `src/backend/v2-events.ts`: `v2 subagent call start`, `v2 subagent child paired … via=title|progress`,
  `v2 subagent child unpaired`, `v2 subagent child ended … via=…`, `v2 subagent call result … childEnded=…`.
- `src/orchestra-watch.ts`: `notifySubagentStarted … badgePresent=… queueLen=…`, `notifySubagentEnded … remaining=…`,
  `notifyAllSubagentsEnded swept=…` / `badgePresent=false`, `_updateBadge drain …`.
- `src/app.tsx`: one line per SSE frame, `payload type=… directory=… harness=…`. The `harness=` field is the REPL's
  session, not the frame's `sessionID`. Frame attribution is an open item (TODO).

Known limit on OC 2.4.3: the subagent row is not rendered under the badge in the checked run. See `docs/TODO.md`
(2026-12-01--12-00).

### Row payload

Each entry in `OrchestraBadge.subagents[]`: `sessionID` (identity, lifecycle and activity key), `agent`, `model`
(`providerID/id`, empty when omitted), `description?` (from the pairing), and `lastActivityAt`.

---

## Badge rendering spec

The badge renders as a downward-growing stack of rows (flex column) when an orchestra session is active.

### Main status row (always present)

Inline segment in the main status line: `♪ orchestra light - <title>` (duo) or `♪ orchestra full - <title>` (brain) plus ` !` suffix if `parser_warnings.length > 0`. The mode prefix is embedded in the stored title value; StatusLine renders passthrough as `♪ ${orchestraBadge.title}` without additional wrapper prefix; no separate mode or subagent rows are rendered.

### Idle state

When `orchestraBadge === null`, no badge renders.

### Activity indicator

Each subagent row displays a glyph that rotates or freezes based on recent activity. The signal is binary: rotation when activity has been observed within the last 120 seconds or a tool call is in flight for the row's session, otherwise a halted frame that serves as a wedge indicator.

**Glyph set:** `SPINNER_GLYPHS = ['◐', '◓', '◑', '◒']` (circle-quadrant family, matching the parent CC role indicators `◒ tools` / `◓ generating`). The active frame is selected by an app-level `spinnerFrame` integer state incremented every 250 ms by a `useEffect`-scoped `setInterval`.

**Colour:** `ACTIVE_GREEN = '#1dde00'`, uniform for both rotating and frozen states.

**Parent (harness) row: removed (Stage 15.17).** No row reads the harness activity any more. `OrchestraWatcher.notifyParentActivity(ts)` is still called from `applyReplEvents` in `src/app.tsx` and still sets the top-level `lastActivityAt`, but nothing renders from it. Both are kept so the caller compiles.

**Subagent rows:** `lastActivityAt` is bumped by `OrchestraWatcher.notifySubagentActivity(sessionID, ts)`, called from `applyReplEvents` when a `subagent-activity` ReplEvent arrives. That event is emitted by `filterEvent` on every global-stream `session.updated` whose `info.id` is in `trackedChildSessions`. After the in-place mutation the watcher replaces `this.badge` with a shallow clone so the emit produces a new top-level reference and React re-renders.

**Freeze threshold:** `ACTIVITY_FREEZE_MS = 120_000`. Render condition: `(now - lastActivityAt <= ACTIVITY_FREEZE_MS) || a tool call is in flight for the row's session` selects the rotating glyph; otherwise the frame is held at `SPINNER_GLYPHS[0] = '◐'`. A plain subagent row also shows ` · tool <elapsed>` while a tool call runs; orchestra row text is unchanged.

**Row lifecycle:** A row appears on `notifySubagentStarted` (or on queue drain inside `_updateBadge` when the badge transitions from null to non-null with pending notifications). The spinner rotates while activity is recent and freezes at `◐` thereafter. The row drops on `notifySubagentEnded`, triggered by the brain's Task tool transitioning to `state.status === "completed"` or `"error"` (the paired-task signal in `events.ts`; see §Subagent role detection / Detection mechanism) or, as a fallback safety net, by `session.deleted` for the tracked child sessionID. `session.idle` for a tracked child is NOT a row-end signal (OC fires it on every turn pause within a subagent's task).

### File:line reference

`src/components/StatusLine.tsx:79–93` (`buildOrchestraRows`, worker rows only), `:181–185` (worker row cap at five, then "+N more"). Layout, glyph rendering and spinner advance are in the same file.

---

## What octmux reads (provider→consumer table)

Symmetric to oconona §What each consumer reads — this is the consumer-side view of the same contract surface.

| What | Path | Written by | Used for |
|---|---|---|---|
| `AssistantMessage.cost` | OC HTTP `GET /session/{id}/message` | OpenCode runtime | Σ$ cost |
| Child sessions | OC HTTP `GET /session/{id}/children` | OpenCode runtime | Σ$ cost (one level) |
| Session list | OC HTTP `GET /session` (filtered by directory + parentID==null) | OpenCode runtime | Harness OC session ID resolution |
| `session.created` global events | OC global event stream (`client.global.event({})`) | OpenCode runtime (`packages/opencode/src/session/session.ts:577`) | Live subagent detection — filtered by `info.parentID === harness sessionID`; `info.agent` + `info.model` supply the row label |
| `session.updated` / `session.deleted` global events | OC global event stream | OpenCode runtime | Per-row activity (drives spinner) and end-of-row signal |
| Provider model names | OC HTTP `listProviders()` | OpenCode runtime | Friendly names for the parent row (Stage 15.4) |
| `metadata.orchestra` (`parserWarnings`, `outcome`) | OC HTTP `GET /api/session/{id}` | oconona (`PATCH` of the session metadata) | Orchestra badge state, run-end notice, ` !` indicator (Stage 15.4) |

---

## App.tsx wiring pattern

### Refs and effects

```tsx
// Declared at line 91, alongside other refs (before any useEffect that uses it)
const watcherRef = useRef<InstanceType<typeof OrchestraWatcher> | null>(null);

// Watcher mount — empty deps; singleton; client is module-level stable
useEffect(() => {
  const watcher = new OrchestraWatcher(props.client);
  watcherRef.current = watcher;
  watcher.on("changed", setOrchestraBadge);
  watcher.start();
  watcher.setOcSessionID(sessionID);  // seed initial ID
  return () => {
    watcher.dispose();
    watcherRef.current = null;
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, []);

// Re-resolve when session ID changes
useEffect(() => {
  watcherRef.current?.setOcSessionID(sessionID);
}, [sessionID]);
```

### TDZ ordering constraint

The `watcherRef` and watcher useEffect MUST be declared **before** any useEffect that references `orchestraBadge` state. `useRef` initializes synchronously so the ref is not subject to TDZ on its own, but reads of `orchestraBadge` in later effects would trip TDZ if mounted in the wrong order. See `feedback-react-effect-tdz.md` for the historical bug pattern.

### `safeRealpath()` helper

```typescript
private safeRealpath(dir: string): string {
  try { return fs.realpathSync(dir); } catch { return dir; }
}
```

Applied to both sides of the `directory === process.cwd()` comparison during OC session resolution. Required because OC may store symlink paths or realpaths depending on how the session was created. Bun's `process.cwd()` always returns realpath (getcwd syscall).

---

## Architecture decisions

### No separate `CostAggregator` class

The original Stage 8 spec called for a `src/cost-aggregator.ts` with a 5s `setInterval` poll. Stage 8.0 deviates: cost is summed inside `refreshTokenUsage()` (which already runs on the right SSE events). No polling for cost — only the watcher polls (5s fallback for missed fs events).

### No reading of `telemetry.json` for live cost

The v7.5 contract is explicit: telemetry.json is written at cleanup, not tick-time. During a live session it doesn't exist or reflects the previous run. octmux uses SSE for live cost; telemetry.json is read only for completed-segment `parser_warnings`.

### Symmetry with standalone-OC behaviour

oconona's `status-line/orchestra-block.sh` reads live cost from OC SQLite (different access path, same underlying data). octmux reads via the SDK / HTTP API. Both report the same `cost` field from the same `session` table; the values agree.

---

## Known fragility and race conditions

> **v2 note (Stage 15.7).** Items about inflight markers, `.oc-session-id`, `fs.watch`, `telemetry.json` and the 24 h
> marker guard describe the removed v1 filesystem reader; they are kept as history. On v2 the badge is read by a 5 s
> poll of `metadata.orchestra`, so a missed final write leaves the badge until the entry is more than 24 h old (see
> §Known limits). Open v2 issue: subagent rows under the badge on OC 2.4.3 (`docs/TODO.md`).

The matrix below enumerates the failure modes discovered during Stage 8.0–8.2.1 development and analysis. Severity: **high** = visible operator impact + no current mitigation; **med** = visible impact but has a mitigation; **low** = cosmetic or edge-case.

### 1. Stale inflight markers (interrupted sessions)

| # | Scenario | Behaviour | Mitigation | Severity |
|---|---|---|---|---|
| A1 | Operator Ctrl-C during `/brain`; cleanup block runs cleanly | Marker removed; telemetry.json written; badge clears within 5s | Cleanup is part of `/brain` skill; reliable | low |
| A2 | oconona process killed mid-pipeline (SIGKILL, OOM, daemon crash) | Marker stays on disk | (a) Stop-hook orphan finalizer on next OC Stop event writes `.outcome=abandoned`, runs summarise, removes marker. (b) octmux's 24h mtime guard hides badge after 24h. (c) oconona's 30-day reaper deletes the dir eventually | med |
| A3 | octmux closed while `/brain` is live | Marker stays live in oconona; new octmux launch re-scans + shows badge correctly | None needed — design works | low |
| A4 | OC daemon killed mid-`/brain` | Marker stays. SSE drops on octmux side. Pipeline can't run cleanup. Recovery requires daemon back + Stop event to fire orphan-finalizer | Daemon restart kicks Stop-hook on first turn; octmux's 24h guard hides badge meanwhile | med |
| A5 | OC daemon restart, octmux survives | SSE reconnects (reconciler). `harnessOcSessionID` cached from pre-restart is now stale; new OC sessions don't match. Badge disappears (correct outcome). On next sessionID change, `setOcSessionID()` re-resolves | Implicit via session change detection. Edge: if octmux reattaches to a session with the same UUID (unusual), no re-resolve fires | low |
| A6 | System reboot during `/brain` | Marker on disk from pre-reboot oconona instance. 24h guard handles mtime > 24h. Below 24h: Stop-hook orphan-finalizer cleans on first Stop of new OC session | Recovery path exists | med |
| A7 | `/brain` legitimately runs > 24h | Marker mtime hits 24h threshold; octmux hides badge; operator may think pipeline ended | None. Stage 8.0 baked in the 24h cap. Real-world `/brain` runs are << 24h; not a practical concern | low |

### 2. Double-counting / undercounting

| # | Scenario | Behaviour | Mitigation | Severity |
|---|---|---|---|---|
| B1 | Multi-level orchestrations (subagent dispatches a subagent) | `client.session.children()` returns only one level deep; grandchildren costs undercounted in `Σ$` | None. Documented limitation. Acceptable for current `/brain` topology (Planner → Actor → Reviewer; no nesting) | med |
| B2 | Σ$ accumulates across multiple orchestra runs in the same octmux session | By design — operator sees session-lifetime total; resets on session switch or octmux restart | Not a bug | n/a |
| B3 | `matchedSessionCount` includes completed dirs (pre Stage 8.2.1) → badge mislabeled as `#N` after first `/brain` completes | **FIXED in Stage 8.2.1** (commit `e28973e`): count gated on `dirHasInflight` | Shipped | resolved |
| B4 | parser_warnings only attached to the *picked* `bestBadge` dir; warnings from other matched (non-picked) completed dirs are dropped | Operator sees ` !` only if the most-recent live dir's telemetry has warnings | Acceptable — operator's attention should be on the live session | low |
| B5 | Cost numerator mismatch: octmux Σ$ = live SSE cumulative-within-OC-session; oconona telemetry.json = per-segment delta written at cleanup | Different denominators. Operator may confuse the two. Documented in Cost source above | Documentation only | low |
| B6 | OC's `cost` field reports cost=0 for SoHoAI flat-rate sessions | Σ$ shows $0.00, which is correct per oconona's "trust OC's cost unconditionally" invariant | Documented as expected behaviour | n/a |

### 3. Session tracking consistency

| # | Scenario | Behaviour | Mitigation | Severity |
|---|---|---|---|---|
| C1 | SSE drops mid-session | `refreshTokenUsage` doesn't fire; Σ$ stays at last value; badge polling continues via 5s interval | Stage 4.5.3 reconciler reconnects + re-fetches on resume | low |
| C2 | NFS attribute cache lag (`fs.watch` misses events) | Badge update delayed up to 5s | 5s `setInterval` is the safety net | low |
| C3 | Bun `process.cwd()` realpath vs oconona's bash `$PWD` (logical) divergence under symlinks | OC HTTP API `directory` filter may not match | `safeRealpath()` applied to both sides of the comparison; oconona also uses `realpath` in setup curl. Stage 4.5.5 directory-header fix addressed the related class of bugs | low (now) |
| C5 | `setOcSessionID()` cache: same input → no re-resolve. If OC session was destroyed + recreated with the same UUID (unusual), cache is stale | Edge case unlikely in practice; OC session IDs are time-encoded UUIDs | None; would require manual `dispose()` + reinstantiate | low |
| C6 | ~~`ORCHESTRA_TITLE=` in `state.env` is global~~ | ~~Resolved in v8.1.6~~: both `/brain` and `/duo` now embed the badge title in their per-session inflight file content. `state.env` is no longer used for badge title sourcing; the global-clobber risk is eliminated. | — | resolved |

### 4. Other fragility

| # | Scenario | Behaviour | Mitigation | Severity |
|---|---|---|---|---|
| D1 | OC daemon down at octmux startup | `client.session.list()` throws → `harnessOcSessionID` stays null → badge never appears. Silent | octmux already fails on daemon-down in other paths (SSE, session.create); not a new failure mode. Could add an explicit operator-visible warning | low |
| D2 | **Spec contradiction in oconona** about telemetry vs marker write order: `oconona--provider-contract-details.md` invariant 6 says "marker removed BEFORE telemetry-summarize.sh invoked". The actual `/brain` cleanup script (orchestra-cleanup.sh) runs summarizer first (Step 4), then removes marker (Step 6) — i.e. telemetry before marker, the opposite order | If the docs are inconsistent, future implementations might pick the wrong order. The provider-doc-prescribed order would create a brief no-marker-no-telemetry window. octmux is robust either way (no-marker = no badge, no-telemetry = no warning indicator) | **G1 — Documented below:** provider doc §Write-order invariant 6 contradicts implementation. Provider doc should be updated to match cleanup.sh ordering. | med |
| D3 | Oconona's `telemetry-summarize.py` crashes after writing `.outcome` but before writing `telemetry.json` | Dir has `.outcome` + no telemetry + no (or stale) marker. Stop-hook orphan finalizer's "candidate condition" (per oconona Stage7.md §Cleanup machinery) catches this on next OC Stop event | Stop-hook orphan finalizer is the safety net | low |
| D4 | Many accumulated session dirs (30-day retention × multiple/day) | Each 5s scan does fs.existsSync + fs.statSync + fs.readFileSync per dir matching `.oc-session-id`. 100+ syscalls per 5s in extreme cases | Not a perf killer at 5s cadence. Operator can manually `rm -rf` old dirs if motivated, or reduce `housekeeping.session_retention_days` in `~/.config/opencode/orchestra/oconona-config.yaml` | low |
| D5 | `OrchestraWatcher.dispose()` doesn't cancel in-flight `resolveHarnessSessionID()` promise | If the component unmounts mid-resolve, the `.then()` callback fires on a disposed watcher. `scan()` no-ops (no listeners). Technically a memory leak (closure retains client + the watcher itself until promise resolves) but bounded by the HTTP call timeout | Use AbortController if this ever becomes a real concern | low |
| D6 | Σ$ flash on session switch | `setRunningCost(0)` fires first; then async `refreshTokenUsage` populates the real value. Brief `$0.00` → `$X.XX` transition | Cosmetic only | low |
| D7 | `client.session.list()` returns sessions sorted by `time.updated`. Two sessions tied to the millisecond | Stable JS sort; tie-break is insertion order. Practically deterministic per response; edge case if multiple sessions edit simultaneously | None needed | low |
| D8 | `OrchestraWatcher` constructor + `start()` is called once. If the OC `client` instance is somehow swapped out, the watcher holds the old reference forever | `props.client` is constructed once in `src/index.tsx` and never reassigned; watcher useEffect has `[]` deps. Stable by design | n/a | n/a |
| D9 | `parser_warnings` `!` indicator persists across sessions if the last completed segment had warnings, even after a new clean segment | The badge only shows during a live session anyway; once the new live session finishes cleanly, its telemetry overwrites the warning state | Self-clearing on next clean segment | low |
| D10 | Octmux's `Σ$` shows total within OC session; the operator may have switched between sessions and the Σ$ shows the *current* session's cumulative cost only | `setRunningCost(0)` on session switch is intentional. Operator who wants cross-session totals should use oconona's `session-report.py` | Documented in `docs/Stage8.md` Known limitations | low |

### Recommended testing matrix

When validating Stage 8 changes (refactors, OC version bumps, oconona contract changes), exercise at minimum:

1. **Clean `/duo` lifecycle**: start → subagent dispatch → cleanup. Badge appears + transitions + disappears.
2. **Clean `/brain` lifecycle**: start → (optional Phase 0 researcher / researcher-deep dispatches; oconona v8.2.0+) → planner → actor → reviewer → cleanup. Badge transitions through all roles.
3. **`/brain-abandon` mid-pipeline**: badge clears within 5s; no stale marker.
4. **Two sequential `/brain` runs in one octmux session**: title is correct on each (not `#2`). This is the Stage 8.2.1 regression test.
5. **OC daemon kill mid-`/brain`**: SSE drops; badge stays for ≤24h or until next Stop event clears it.
6. **Σ$ continuity**: cost updates on every assistant response; matches OC SQLite (`SELECT cost FROM session WHERE id=…`) within OC's float precision.
7. **Symlinked invocation**: launch octmux from `~/Gin-AI/projects/octmux` (symlink) while OC stores `/mnt/nfs/Florian/Gin-AI/projects/octmux` (realpath); badge still appears.
8. **Parser warning surface**: induce a `parser_warnings`-emitting telemetry (e.g., delete `.parent-snapshot-start` mid-session); `!` appears on next scan after cleanup.
9. **Stop octmux + restart while `/brain` is live**: badge re-appears within 5s of restart.

The matrix above is also the foundation for any future E2E test recipe. Items 1–4 are mandatory regression tests; 5–9 are diagnostic / robustness checks.

---

## Cross-references

- **Provider spec:** `oconona/docs/oconona--provider-contract-details.md` — the symmetric counterpart written from the provider's side. The two documents must stay in sync.
- **oconona roadmap:** `oconona/docs/Stage7.md` (v7.5 is the contract version this consumer reads).
- **octmux changelog:** `docs/Stage8.md` — implementation log + known limitations + feedback to oconona.
- **Auto-memory:** `feedback-orchestra-v75-contract.md` (in user's auto-memory) — quick reference for the v7.5 contract.
- **Related code:** `src/orchestra-watch.ts`, `src/components/StatusLine.tsx`, `src/app.tsx` (watcherRef + useEffects).
- **Related feedback memories:** `feedback-react-effect-tdz.md` (TDZ ordering), `feedback-oc-directory-header.md` (`x-opencode-directory` header).
