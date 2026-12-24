---
title: "Stage 15 — OpenCode v2 native session support, Backend seam"
created_at: 2026-10-13--16-41
created_by: Claude Code (Claude Haiku 5.5)
updated_by: Claude Code (Claude Opus 5.5)
updated_at: 2026-12-24--14-10
context: >
  Operator request: octmux must support the OpenCode v2 API natively, not only
  detect it. Stage 15 is the session-level stage that Stage 14 anticipated. Stage 14
  added config, Basic auth and protocol detection, and ends with a v2 server
  printing "native v2 session support is not yet implemented". Stage 15 has three
  sub-stages. 15.1 introduces a protocol-neutral `Backend` interface with the
  existing v1 wire code behind a `V1Backend` adapter, and zero behaviour change.
  15.2 adds `V2Backend` and the v2 core (sessions, prompts, events). 15.3 brings
  v2 to feature parity with v1 and is shipped. The architecture of the backend seam is described in the
  "Native v2 backend" section below. Every design
  decision of Stages 14 and 15 is in `docs/OpenCode-v2-decision-record.md`. The v2 wire
  shapes are in `docs/OpenCode-v2-protocol-capture.md`.
---

# Stage 15 — OpenCode v2 native session support, Backend seam

## Scope

Stage 15 gives octmux a seam between its UI and the OpenCode v2 wire protocol.
The seam is the `Backend` interface in `src/backend/types.ts`. Sub-stages:

| Sub-stage | Content | Status |
|---|---|---|
| 15.1 | `Backend` interface; `V1Backend` adapter; all call sites use `Backend` | shipped |
| 15.2a | Backend contract reshape on the v1 side: flat session arguments, `SessionRecord`, v2-only `ReplEvent` kinds, history split, `v1-queries` | shipped |
| 15.2 | `V2Backend` and the v2 core: sessions, prompts, commands, compaction, model select, permissions, forms, streaming events, replay, resync, startup | shipped |
| 15.3 | v2 parity with v1 features | shipped |
| 15.4 | Client-only boundary: orchestra state, model names and command names over the API | shipped |
| 15.5 | Remove OpenCode v1 support: `V1Backend` and the v1 modules deleted; a v1 server is a hard startup error | shipped |
| 15.5.1 | Remove the inert user-turn debouncer and `classifyUserTurn` | shipped |
| 15.6 | Rewind: `/undo`, `/redo`, `/rewind` (alias `/checkpoint`) on OpenCode's `session.revert` API | shipped |
| 15.6.1 | `/rewind` picker rows show each turn's time | shipped |

`V2Backend` (see "Native v2 backend" below) is the only backend. The limits are listed under
"Known limits" below.

## Backend seam design

### Interface layout

`Backend` (`src/backend/types.ts`) has three kinds of member:

- `session: BackendSession` — session-scoped operations with flat named arguments:
  `get`, `abort`, `create`, `compact`, `list`, `fork`, `update`, `sendCommand`,
  `sendPrompt`, `setModel`. `getMessages` and `getChildren` are not on the interface;
  `V2Backend` reads messages and children through its internal `fetchMessages`
  and `fetchChildren`. The interface doc-comment
  states the resolution convention: a method whose call sites read the response
  resolves with the SDK response's `data`; a method whose call sites do not read it
  resolves `void`, or `{ interrupted }` for `abort`.
- `events: BackendEvents` — the event pipeline and the session-read queries:
  `translateEvent`, `hasPendingToolCalls`, `getLatestAssistantActivity`,
  `getTokenUsage`, `getHistory`, `resetEventState`, `synthesizeSessionIdleEvents`,
  `hasOpenStreamingPart`, `recordOwnMessageID`, `recordOwnCommandPrefix`,
  `getMissedHistory`. `getMissedHistory` is the incremental
  resync read (see "Native v2 backend").
- Flat operations: `listCommands`, `getDefaultModelConfig`, `listProviders`,
  `listQuestions`, `listPermissions`, `rejectQuestion`, `replyQuestion`,
  `replyPermission`, `isSessionDescendant`, `subscribeEvents`, `listForms`,
  `replyForm`, `cancelForm`, `isSessionActive`, `getOrchestraState`.

`ReplEvent` is defined in `src/events.ts`. Its kinds are described in "`ReplEvent` kinds"
below.

### Flat session arguments and `SessionRecord`

Session methods take named arguments, for example `get(sessionID)`,
`compact(sessionID, model)`, `sendPrompt({ sessionID, text, promptID?, model? })`,
and `replyPermission({ sessionID, permissionID, decision, message? })`. The SDK
option-object wrapper (`{ path, query, body }`) does not appear in the interface.
`V2Backend` builds the matching wire request internally.

Session reads return `SessionRecord` (`src/backend/types.ts`): `id`, `parentID?`,
`directory`, `title`, `time.updated`, and the bound `model?`. It lists only the
fields octmux reads. `V2Backend` maps the v2 session record onto it (see "Native v2 backend").

`replyPermission` takes a protocol-neutral `decision` (`"once" | "always" | "reject"`).

### Session-read queries behind `BackendEvents`

`src/backend/v2-queries.ts` holds the scans for the reconciler's pending-tool
check, the stall watchdog and the status-line token usage. Each scan is pure
over a message list. Each exported async query fetches the messages first.
`V2Backend.events` calls the queries.

- `hasPendingToolCalls`: true when any tool part is `pending` or `running`.
- `getLatestAssistantActivity`: describes the newest assistant message for the
  watchdog. It reports whether the message has content, whether it is completed, and
  whether it is blocked on a paired child session (`openChild`, with a staleness flag).
- `getTokenUsage`: the context size of the newest post-summary assistant message, and
  the running cost summed over the session and its direct children. It returns `null`
  when there is no post-summary usage. In that case the cost roll-up is skipped.

Child lookups are best-effort. A failed child listing or child fetch is skipped, and
the parent's cost still counts.

### Replay: translate, then apply

History replay is split into three steps:

- `translateHistoryV2(messages)` (`src/backend/v2-queries.ts`) is pure. It returns `HistoryOp[]`, which is an
  ordered list of renderer and editor operations. It applies the compaction rules and the filters for
  synthetic and ignored user parts.
- `fetchHistoryV2` fetches the messages and translates them. Errors yield `[]`.
- `applyHistory(renderer, editor, ops)` (`src/replay.ts`) is the only code that calls the renderer or the
  editor for history replay.

`events.getHistory(sessionID)` on the Backend returns the operations. The caller passes
them to `applyHistory`. A translation error keeps the operations produced so far and
omits the final editor seed.

An "Interrupted" system message follows the `turn-end` of an idle item whose outcome is
`interrupted` (see "Queries and history").

### `ReplEvent` kinds

`ReplEvent` (`src/events.ts`) carries these kinds, which the v2 translator
(`src/backend/v2-events.ts`) emits:

- `form-asked`, `form-replied`: v2 forms.
- `turn-retry`: a non-terminal retry. It does not flip the generating state.
- `compaction-started`, `compaction-progress`, `compaction-ended`, `compaction-failed`.
- `model-selected`: the model bound to the session.
- `resync-needed`: internal. Set when a durable `seq` gap is detected. The caller runs an
  incremental resync (`getMissedHistory`); nothing on screen is cleared.

Two kinds carry extra fields:

- `block-end.exitCode`: the exit code of a completed shell tool.
- `permission-asked.resources`: the resources a permission request covers.

### `listProviders` and the v2 `/api/provider` route

The v2 route `/api/provider` returns plaintext API keys and must never be called from
octmux. The interface doc-comment carries this warning. `V2Backend` backs `listProviders`
with the v2 model catalog (`model.list()`), which carries no credentials.

### Module placement

`src/backend/v2.ts` is the only file that wires the v2 event, replay, query and
ancestry code into the seam. The following modules are referenced by `V2Backend`,
not moved:

- `src/events.ts` — the `FormField` and `ReplEvent` types.
- `src/replay.ts` — `HistoryOp` and `applyHistory` (see "Replay: translate, then apply").
- `src/backend/v2-events.ts` — the v2 event translator.
- `src/backend/v2-queries.ts` — the session-read scans and history translation (see
  "Session-read queries behind `BackendEvents`" and "Queries and history").
- `src/backend/v2-ancestry.ts` — `isSessionDescendantV2`, with its TTL cache.

`app.tsx`, `orchestra-watch.ts` and `utils/formatters.ts` import `Backend` and
nothing protocol-specific from the seam. `index.tsx` constructs the backend (see
"Who constructs backends").

### Who constructs backends

`src/index.tsx` constructs two `V2Backend` instances once protocol detection confirms a
v2 server.

- `bootstrapBackend` is built with the server directory (`server.directory` when set,
  otherwise the launch working directory). It serves the startup session operations:
  resume, resume-last, fork and create.
- `backend` is built with the effective server
  directory. That is the server directory, unless `--resume` / `--resume-last` /
  `--fork` resolves a session whose own `directory` differs from it, in which case
  that session directory is used. The comparison is with the server directory, not
  the local working directory. It is passed to `<App backend={…}>`. `App` builds the
  `OrchestraWatcher` from it, and uses it for the initial SSE subscription and
  for every reconnect.

## Native v2 backend

### `V2Backend` (`src/backend/v2.ts`)

- Built on the `@opencode/client` SDK. Every call goes through the SDK, not raw
  `fetch()`. The SDK sends the directory as `location` (`{ directory }`) on v2
  routes, so v2 has no `x-opencode-directory` header.
- Session records: `location.directory` becomes `SessionRecord.directory`. The bound
  model becomes `{ providerID, id }`.
- Session lists are filtered by directory (`session.list`), or by `parentID` for
  children. Messages are cursor-paged. `collectPages` follows `cursor.next` and stops
  when the cursor is absent or repeats. The filter is sent on every page. The first
  message page sets `order: "asc"`. Later pages send `cursor` alone, because the
  cursor already encodes order and direction.
- Models are keyed by `ModelInfo.id` (the short name, for example `glm-5.3-flash`)
  everywhere: the catalog key, the entry `id`, the default model and the
  `switchModel` body (`model.id`). `ModelInfo.modelID` is the upstream API name, and
  octmux does not use it. `model.default` is reduced to `providerID` and `id`.
  `setModel` sends nothing when the model equals the one last recorded for that session. The
  record is set by each `setModel` that octmux sends, and by each `session.model.selected`
  event for the REPL's session. `translateAndTrackModel` (`src/backend/v2.ts`) wraps
  `translateEvent` to record the events, so the cache follows a switch made elsewhere.
- `listProviders` is built from `model.list()`. It never calls `/api/provider`.
- `listPermissions` uses the location-scoped request route and returns the list shape
  that the `Backend` interface declares. Child sessions share the directory, so the list is expected
  to include their asks.
- Forms: `listForms`, `replyForm`, and `cancelForm` (`session.form.cancel`).
- Writes (`sendPrompt`, `sendCommand`, `compact`, `setModel`, `create`, `fork`,
  `update`, `replyPermission`, `replyForm`, `cancelForm`) go through one `write()`
  helper. An error status throws a readable `Error`. A `LocationNotFoundError` names
  the missing directory and the config key `server.directory`, and the config file
  path when one is loaded. Other tagged errors read `<_tag>: <message>`. A transport
  failure is rethrown. `abort` is the one exception: it swallows the error status and
  returns `{ interrupted }`.
- Reads resolve `undefined` or `void` on an error status. A transport failure is
  rethrown.
- `fork` ignores `directory` on v2. The fork keeps the parent's location.

### `V2EventTranslator` (`src/backend/v2-events.ts`)

One translator instance per backend. `translate(frame, currentSessionID)` maps one
frame to one or more `ReplEvent`s, and returns `null` for frames octmux does not render.

- Envelope: `{ type, data, durable? }`. The session is read from the frame. Durable
  frames carry a per-session `seq`.
- Attribution: frames of the REPL's session are handled directly. Frames of a tracked
  child session go to the child path. Every other session is ignored.
- Blocks: each block is keyed `${messageID}:${index}`. The index is the content
  position of the part in its message, allocated in start order. Tool blocks use the
  call `id` as the part id, and their result uses `${callID}-result`. The same keys
  are used by `translateHistoryV2`, so a live block and a replayed one share a part id.
  Stream ordinals are per kind, so they cannot serve as keys.
- Text start does not close an open reasoning block. In v2 the two can overlap.
- Tools: the tool lifecycle maps to the block events. Input is not rendered. A completed shell tool carries `block-end.exitCode`, and a non-zero exit shows
  a marker line.
- Turn end: `parent-turn-end`, then `session-idle`, then the block ends. v2 has no `session.idle`, so `execution.failed` and `execution.interrupted`
  also produce `session-idle`. A failed step (`session.step.failed`) produces no
  error line. `execution.failed` carries the same error, and an aborted step on
  Ctrl-C must not show one.
- Retries: `turn-retry` produces one line per attempt. It does not change the
  generating state.
- Own echo: octmux mints a prompt id for each prompt (`recordOwnMessageID`). The
  inbox echo that carries it is suppressed as an own turn. Own commands are matched
  by the echo slot and, as a backstop, the prefix of their expanded text
  (`recordOwnCommandPrefix`). A foreign user turn is emitted as `foreign-user-turn`
  directly from `userInboxItem`, carrying the whole user text.
- Command echo slot: a command's POST returns no id, and one `user` item comes back per
  command. `recordOwnCommandPrefix` also arms one pending echo slot. The next user item that is
  not an own prompt and not already shown takes the slot and is suppressed, whatever its text.
  The live inbox path and the resync path both claim user items through `claimUserItem`, so an
  echo seen only through resync also takes its slot. The prefix match runs only when no slot is
  pending, as a backstop for an echo that arrives with no slot armed. `V2Backend.sendCommand`
  releases one slot (`releaseCommandEcho`) when `ensureModel` or the POST throws. `resetEventState`
  clears all slots on a session switch.
- Subagents: a `session.created` whose `parentID` is the REPL's session registers a
  child. The child is linked to the parent `subagent` tool call primarily by the call's
  `session.tool.progress` `metadata.sessionID`. Title pairing (the child's `title` equals
  the call's description) is the fallback, used only while the progress frame has not
  yet linked the child. The call's input supplies the description. Child frames never reach the parent's blocks. A
  child is removed on its terminal frame, or when the parent `subagent` call ends
  first.
- Permissions: `permission.asked` produces `permission-asked` with `resources`. The
  app's discovery pass also feeds in `permission.asked` inputs in the `{ type, properties }` shape. Those are
  accepted only for the REPL's session or its descendants.
- Forms: `form.created` produces `form-asked`. `form.replied` and `form.cancelled`
  produce `form-replied`.
- Compaction: `compaction-started`, `compaction-progress` (not rendered),
  `compaction-ended` (a divider, then the summary block), and `compaction-failed`.
  The `compaction-ended` token total is the sum of the reported token parts. The server skips one
  durable `seq` between `compaction.started` and `compaction.ended`. The `ended` frame therefore
  arrives as a gap, is dropped, and a resync follows (see "App integration").
- `model.selected` produces `model-selected`.
- Durable `seq`: a duplicate is ignored. A gap closes the open blocks with
  `block-end`, then emits `resync-needed`. The gapped frame itself is dropped.

### Queries and history (`src/backend/v2-queries.ts`)

- Pure translators and scans over a v2 message list. The stall threshold
  (`CHILD_STALL_THRESHOLD_MS`) and `isTurnStale` are defined in this module.
- `getHistory` returns `translateHistoryV2` output. It uses the first completed
  compaction. Blocks follow stored content order, which is start order.
- `hasPendingToolCalls` and `getLatestAssistantActivity` follow the rules in
  "Session-read queries behind `BackendEvents`".
- `getTokenUsage` reads the newest post-compaction assistant message. The running
  cost sums the session and its direct children, on a best-effort basis.
- `getMissedHistory` (the resync read) returns only the complete messages that are not
  yet rendered. An assistant message counts as ended when it is completed, has a
  finish or an error, or is followed by an idle. The translator records every id it
  renders live, and every id that `getHistory` returns.
- Idle items: an idle item whose `outcome` is `interrupted` renders one "Interrupted" system
  message after the turn's `turn-end`. `isCompleteRenderable` is false for idle items, so
  `getMissedHistory` never selects them. The marker therefore appears on full replay only, and an
  incremental resync shows none.

### App integration (`src/app.tsx`, `src/components/FormModal.tsx`)

- `FormModal` shows one field at a time. `form-modal-logic.ts` builds the answer, and
  the footer hint depends on the field type. Submit calls `replyForm`. Esc and Ctrl-C
  call `cancelForm`. Form input is active only when no picker is open and no
  compaction is running.
- Discovery on attach lists permissions, questions and forms, oldest first.
- Resync: a `resync-needed` event runs through `ResyncGate`, which coalesces runs and
  allows one run at a time. A run renders the missed messages from `getMissedHistory`,
  reconciles the generating state from `backend.isSessionActive`, and runs the discovery
  pass. It does not clear the renderer or replay the whole session. A resync also ends the compacting
  state when `shouldEndCompacting` (`src/resync-gate.ts`) is true: the missed ops contain a
  `compaction-divider`, or `isSessionActive` reports the session as not active.
- Retry lines, the compaction state, the exit-code marker and `model-selected` are
  handled in `app.tsx`. `model-selected` is compared with `activeModelRef`. An equal model does
  nothing. Any other model is adopted (`adoptSessionModel`) with the `model-switched` wording.
- `/new` uses the server directory.
- Status line: the project label is `deriveProjectName(serverDirectory)`, the basename of the
  server directory (`src/utils/formatters.ts`). With `server.directory` unset it equals the
  basename of the launch directory.
- Error hint: an error line appends `abandonHint(badge)` (`src/utils/formatters.ts`) only while an
  orchestra run is active. A brain run names `/brain-abandon`, and a duo run names `/duo-abandon`.

### Startup (`src/index.tsx`)

- Protocol detection runs first. A v2 server gets a `V2Backend`. A v1 server is a hard error
  that exits 1 and names the reason (see "Protocol detection" in `README.md`).
- A v2 server starts and serves sessions. A major version mismatch refuses to start. Minor
  gate warnings are kept. No success line is printed.
- The server directory is `server.directory`, else `server.directoryMap` applied to the
  launch directory (longest whole-segment prefix, `mapServerDirectory` in
  `src/octmux-config.ts`), else the launch directory. Both keys must be absolute and
  cannot be set together. It is the session location on the server. Startup
  prints a line naming it and the file whenever a key applies.
- Before a session is created, forked or attached, `checkServerLocation` calls
  `Backend.checkLocation` (`location.get`). A missing directory exits 1
  with a message naming it, the config keys, and the server's resolvable projects. The
  server directory is checked for every mode except `--resume <id>`; the resumed, most recent
  or fork-parent session's own directory is checked when it differs. `/new` checks too.
- `server.directory` is refused with `--worktree`, with exit 2. A local worktree is created on the octmux
  host and cannot be the one that a fixed server directory names. A worktree's path is translated by
  `server.directoryMap` like any launch directory.
- The default session creation at startup, when it fails, prints
  `octmux: could not create a session: <message>` and exits 1.

### Renderer and input fixes

- Non-text streaming (summary, reasoning and the like) accumulates complete lines per
  block. A per-block tail (`_nonTextTails` in `src/renderer/block-buffer.ts`) holds the
  partial line. The tail is flushed at `endBlock` and `retagBlock`. Thinking tails are
  flushed before the next text block. All tails are flushed before the turn separator.
- Paste filter: a lone ESC at the end of a chunk is released after 40 ms when no
  continuation arrives. Markers and escape sequences are handled as before. Escape
  therefore reaches the modals.
- Child stdio: the git branch lookup and the tmux `execFile` calls capture stdout
  and ignore stderr. Child stderr therefore never writes behind Ink.

### Known limits

- A message that is only partly received at a gap is not repaired. `getMissedHistory`
  renders only complete messages.
- A message whose opening frame was lost is not rendered until the next session
  switch or resync after it completes.
- The compaction summary carries no id on the live frame. A later gap may render it
  again.
- The resync path is covered by unit tests. Live, it was seen on a benign
  auto-title gap and on the server's compaction seq skip. A real dropped frame has not been
  observed live.
- Subagents of subagents (grandchildren) are not tracked live.
- The child's model is `""` when `session.created` omits it.
- `permission.replied` does not clear a modal that was answered elsewhere.
- Orchestra badge: read over the API from the harness session's `metadata.orchestra`
  (`Backend.getOrchestraState`, contract in `src/backend/v2-orchestra.ts`). It works with a remote
  server, and stays empty until oconona publishes that metadata
  (`~/Gin-AI/tmp/oconona-OCv2-support.md`). A session with a `parentID` never shows a badge, because
  a child inherits a copy of its parent's metadata. The end-of-run notice needs a final
  `active: false` write; a run whose key is removed, or that was not seen active, prints none.
- A foreign turn that arrives before a command's echo takes the echo slot and is swallowed. The
  echo then renders as a user line, unless its text starts with the recorded prefix.
- A failed compaction whose frames fall in the seq hole unlocks input without an error line.
  This is not tested live.
- The "Interrupted" marker shows only on full replay, not after an incremental resync.
- A compaction rendered through resync appears in replay form: a summarized line, the summary
  with prefixed lines, and a divider after it. A live compaction renders differently.
- Auto-compaction is out of scope. Only the reason `manual` has been observed.
- `--worktree` creates its worktree on the octmux host, so it suits a server on the same host or one that sees it
  through `server.directoryMap`. It is refused with `server.directory` (exit 2).
- One OpenCode server cannot isolate tenants. See `docs/OpenCode-v2-notes.md` "Known Limitations".
- Two `/model` switches made back to back, before the first `session.model.selected` event
  arrives, can briefly show the stale model. The event carries no client id. This is accepted.

## Current state

- A v2 server is detected at startup by the protocol probe; a v1 server is refused with a
  hard error (Stage 15.5).
- The Backend session API uses flat named arguments and `SessionRecord`.
- v2 covers sessions, prompts, commands, compaction, model select, permissions,
  forms, streaming events, replay, incremental resync, `server.directory` and
  `server.directoryMap`, with a server-side location check before any session is used.
- `/api/provider` is never called.
- octmux is v2-only (Stage 15.5). Known limits are listed above.
- Rewind (Stage 15.6): `/undo`, `/redo` and `/rewind` stage and clear reverts through the server's
  `session.revert` API, and follow reverts made by other clients.

---

### 2026-10-14--13-13 — Stage 15.2.1 — server location check and `server.directoryMap`

**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-10-14--13-13
**Commit(s):** `9561fbe`

Operator report: against the MBP v2 server, the OpenCode desktop app showed "Session location
unavailable: /mnt/nfs/Florian/Gin-AI/projects/octmux". The MBP mounts the same NFS share at
`/Volumes/Disks`.
- **Cause:** octmux sent its local cwd. A v2 `session.create` accepts a directory the server does
  not have and records a project for it. The project and session were created 1 ms apart; v2 has
  no project delete. Every later location-scoped call failed. The `LocationNotFoundError`
  formatting from 15.2 never fired, because create does not check.
- **Location check:** `Backend.checkLocation(directory)` (`src/backend/types.ts`).
  - `V2Backend` calls `location.get`. On `LocationNotFoundError` it appends the projects from
    `project.list` whose path still resolves, without `global`.
  - `V1Backend` resolves without a request.
  - `src/index.tsx` checks before create, fork and `--resume-last`, and the session's own directory
    for `--resume <id>` and when a resolved directory differs; `/new` (`src/app.tsx`) checks too.
  - The `LocationNotFoundError` hint names `server.directory or server.directoryMap`.
- **`server.directoryMap`:** local prefix → server prefix in `octmux.json`, applied with the longest
  whole-segment match (`mapServerDirectory`). Validated absolute; refused with `server.directory`
  (exit 1) and with `--auto-spawn` (exit 2). `substituteConfig` copies it unchanged.
- **Docs:** new `docs/OpenCode-v2-notes.md` with "Known Limitations" (one server is one tenant).
- **Environment:** `node_modules/@opencode-ai/sdk` was a tree of symlinks into the removed
  `/mnt/nfs/Florian/Gin-AI/opencode--dot.config/`, so the build failed. The 78 links were
  repointed to `~/.config/opencode/`, which `bun.lock` names. Not committed (`node_modules`).
- **Verification:** `bun test` passes 801 tests, 0 fail; the tsc error set is unchanged. Live on the
  MBP (2.0.28): without a map the binary exits 1 with the message and creates no session; with the
  map, `/Volumes/Disks/Florian/Gin-AI/projects/octmux` passes `checkLocation`. A session created by
  the old binary in a mis-sequenced test run (`ses_ec5e4255…`) was deleted by id. The two earlier
  placeholder sessions are the operator's and were left alone.

### 2026-10-14--00-15 — Stage 15.4.1 — orchestra contract amendments from oconona

**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-10-14--00-15
**Commit(s):** `fe6c7a5`

oconona reviewed the Stage 15.4 contract. It acknowledged the schema, the write points and the rules,
and sent amendments A1–A8. It then fully acknowledged the amended contract, so the contract is final on
both sides; octmux has no open work on it. The octmux changes:
- **A3 (harness only):**
  - A child session is created with a copy of its parent's metadata, so every subagent carries a stale
    `orchestra.active: true` that is never cleared.
  - `V2Backend.getOrchestraState` returns `null` for a session with a `parentID`.
  - Verified live on 2.0.28: the child inherited `active: true`; octmux showed no badge on the child and
    showed the badge on the parent.
- **A5/A6 (end-of-run notice):**
  - oconona produces parser warnings at cleanup, so they arrive in the final `active: false` write,
    together with `outcome` (`pass`, `fix-loop`, `block`, `abandoned`).
  - `parseOrchestraMetadata` returns inactive entries; the badge is shown only while active.
  - `OrchestraWatcher` emits `run-ended` once when a run seen active turns inactive in the same session.
  - `app.tsx` prints one system line through `formatRunEnded` (`src/utils/formatters.ts`), e.g.
    `orchestra brain run ended: pass · 2 parser warnings (snapshot_missing, cost_source_none)`.
  - v1 is unchanged: its files carry no final state.
- **A1 (transport):** oconona writes through an in-server OpenCode plugin (`ctx.session.update`), not
  HTTP PATCH. The contract names the transport as oconona's choice; both replace `metadata` as a whole.
- **A2 (correction):** the session list's filter is the flat `directory` query. octmux already sends it
  (`V2Backend.session.list`), and the server honours it. The 15.3 note that the server ignores the
  filter came from a live tester that used `location[directory]`. On v2, oconona reads the session id
  from `OPENCODE_SESSION_ID`.
- **A4, A7, A8:** no octmux change.
  - oconona refreshes `updatedAt` during long runs (A4).
  - `orchestra-hook.sh` is removed as dead code (A7).
  - v1 keeps the file-based badge (A8).
- **Verification:** `bun test src/` passes 781 tests, 0 fail; the tsgo error set is unchanged. Live, the
  notice printed once and the badge cleared. Test sessions were deleted by recorded id.

### 2026-10-13--23-59 — Stage 15.4 — client-only boundary: orchestra state and names over the API

**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-10-13--23-59
**Commit(s):** `4962c17`

- **Principle (operator):**
  - octmux is an OpenCode client and does not read OpenCode server files.
  - oconona is server-side by definition and owns `~/.config/opencode/` and the server DB.
  - v2 is the main code path; v1 is kept for legacy use.
- **Orchestra badge:**
  - New `Backend.getOrchestraState(sessionID)` (`src/backend/types.ts`, `OrchestraState`).
  - `V2Backend` reads the session's `metadata.orchestra` with `GET /api/session/{id}`, parsed by
    `parseOrchestraMetadata` (`src/backend/v2-orchestra.ts`). The file documents the contract that
    oconona publishes:
    - `version`, `mode`, `title`, `active` and `updatedAt`, plus optional `parserWarnings`;
    - an entry older than 24 h, or with `active` not `true`, is ignored.
  - `V1Backend` keeps the sidecar-file read, moved unchanged into `src/backend/v1-orchestra.ts`
    (`V1OrchestraFileReader`). This is legacy, because v1 has no API channel for this state.
  - `OrchestraWatcher` (`src/orchestra-watch.ts`) is protocol-neutral:
    - it polls `getOrchestraState` every 5 s;
    - it keeps the subagent rows from the event stream;
    - it drops a result for a session the REPL has left.
- **Model display names:** taken from `listProviders()`, which both protocols serve. The
  `~/.config/opencode/opencode.json` read is removed.
- **Slash completion and highlighting:** take the server's command names (`setServerCommands` in
  `src/command-registry.ts`), fed by the same `listCommands` result that decides forwarding
  (`src/app.tsx`). The `~/.config/opencode/commands/*.md` scan is removed. Server commands appear
  in completion once the list arrives, shortly after startup.
- **Verification:**
  - `bun test src/`: 772 pass, 0 fail, 24 new tests (`v2-orchestra`, `v1-orchestra`, watcher refresh,
    `command-registry`, `V2Backend.getOrchestraState`). The tsgo error set is unchanged.
  - Live, OpenCode 2.0.28 on the MBP, octmux on another host:
    - a scratch session with published `metadata.orchestra` showed `♪ orchestra full - …` and the
      `brain` row;
    - `active: false` cleared the badge within 5 s;
    - `/ra` completed to `/rag` from the server list;
    - `PATCH /api/session/{id}` replaces `metadata` as a whole, with no key merge.
  - v1 smoke test (local): `/bra` completes to `/brain` and `/brain-abandon` from the server list.
  - Test sessions were deleted by recorded id.
- **v1 changes:**
  - The badge refresh runs on the 5 s poll only; the `fs.watch` trigger is gone.
  - Model labels come from the server catalog.

### 2026-10-13--23-33 — Stage 15.3.1 — refresh stale Backend and resync comments

**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-10-13--23-33
**Commit(s):** `0d346d1`

- Comment-only; no behaviour change. Found while writing `docs/OpenCode-v1-v2-adaptation-layer.md`.
- `src/backend/types.ts`:
  - The file header describes both backends and the v1-derived neutral shapes.
  - `BackendEvents` names the `V2EventTranslator` forwarding next to the `src/events.ts` one.
  - `replyForm` and `cancelForm` state that `V2Backend` rejects on an error status.
- `src/events.ts`: the `resync-needed` comment describes the incremental resync.
- Verification: `bun test src/` passes 748 tests, 0 fail; the tsgo error set is unchanged.

### 2026-10-13--22-50 — Stage 15.3 — OpenCode v2 parity

**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-10-13--22-50
**Commit(s):** `a7a65a0`

- Command echo (`src/backend/v2-events.ts`, `src/backend/v2.ts`, `src/backend/types.ts` doc
  comment): one pending echo slot per own command. `recordOwnCommandPrefix` arms the slot, and
  `claimUserItem` is the one claim rule for the live inbox path and the resync path. `V2Backend`
  releases the slot when a command fails (`releaseCommandEcho`). `/review`, `/init` and `/rag`
  render once, without their expanded templates.
- `/model` (`src/backend/v2.ts`, `src/app.tsx`): the `V2Backend` model cache follows
  `session.model.selected`, so a switch made elsewhere is adopted and a later own reselect sends
  `switchModel`. `app.tsx` compares `model-selected` with `activeModelRef`. The one-shot
  `lastRequestedModelRef` is removed.
- `/compact` (`src/resync-gate.ts`, `src/app.tsx`): a resync ends the compacting state through
  `shouldEndCompacting`, because the server skips one durable seq between `compaction.started`
  and `compaction.ended`.
- Replay "Interrupted" marker (`src/replay.ts`, `src/backend/v2-queries.ts`): v1 uses
  `MessageAbortedError`, and v2 uses the idle outcome `interrupted`. The marker follows the
  turn's `turn-end`. It appears on full replay only.
- Status line (`src/utils/formatters.ts` `deriveProjectName`, `src/app.tsx`): the label is the
  basename of the server directory.
- Hint gating (`src/utils/formatters.ts` `abandonHint`, `src/app.tsx`): the error line appends
  `/brain-abandon` or `/duo-abandon` only while an orchestra run is active.
- Deliberate v1 output changes:
  - replay shows "Interrupted" after an aborted turn;
  - the abandon hint no longer appears after Ctrl-C without an active orchestra run.
- C3.1 (orchestra on a remote host): fenced off. Docs only, no code. See the Known limits.
- Tests: `src/backend/v2-events.test.ts`, `src/backend/v2.test.ts`,
  `src/backend/v2-queries.test.ts`, `src/replay.test.ts`, `src/resync-gate.test.ts`,
  `src/utils/formatters.test.ts`.
- Defects found and fixed during the stage:
  - Review 1 (MAJOR): the echo slot leaked when a command failed before its echo arrived. A
    failed command now releases its slot. A test covers the prefix-only path with the slot at 0.
  - Review 2 (MAJOR): the slot leaked when a successful command's echo was seen only through
    resync. The live and resync paths now share `claimUserItem`.
  - Live `/compact` wedge (shipped in 15.2): input stayed locked after a compaction, because
    the server skips durable seq N+1 between `compaction.started` (N) and `compaction.ended`
    (N+2). The gap dropped `compaction.ended`, and nothing cleared `isCompacting`. Seen at 46→48
    live and 83→85 in capture 3b. Fixed by `shouldEndCompacting`.
- Verification:
  - `bun test src/`: 743 pass, 0 fail.
  - tsgo: 67 errors, the same multiset as the baseline at `b1e205d`.
  - v1 smoke test against `127.0.0.1:4096`: 8/8.
  - v2 live checklist on OpenCode 2.0.28 (MBP): 11/11 after FIX-3. The items are: a subagent
    dispatch, with the child permission surfacing in the parent modal; `/review` and `/rag` each
    render once (the `# /`-prefixed custom commands were not run, because they act on the
    orchestra state); `/fork`, `/rename`, `/sessions` and `/new`;
    `/model` select changes the next `session.step.started.model`; a foreign REST `/model`
    switch is adopted; a later own reselect sends `switchModel`; a foreign REST prompt renders;
    `--multi-window`; `/compact`; `--resume` shows the "Interrupted" marker; the status line
    shows the server directory basename.
  - Fresh reviews: four rounds were dispatched. Round 3 was stopped unfinished when FIX-3 was about
    to change the tree. Rounds 1, 2 and 4 completed with FIX, FIX and PASS. Round 4 is the final
    verdict, with two minors recorded below.
  - Pre-existing items were classified by A/B against `b1e205d`, the 15.2 build.
- Remaining pre-existing follow-ups (not in 15.3):
  - v1 `/compact` prints a second divider before the last summary line. Same at `b1e205d`.
  - Burst-typed input (a paste, or multi-char input) leaves the cursor at 0, so Backspace deletes
    the first char. Same at `b1e205d`.
  - The session picker labels any session with `parentID` as a fork
    (`SessionPickerModal.tsx:35`). On v2 the subagent child is labelled a fork, and a real v2
    `/fork` (no `parentID`) gets no label.
  - `/fork` and `/new` print only the 8-char id prefix.
  - (Corrected in 15.4.1: the session list's filter is the flat `directory` query, which octmux sends
    and the server honours. The live tester had used `location[directory]`, which is not a parameter
    of this route.)
  - `isRendered`'s `userText` parameter is unused in production. Only the tests reach the prefix
    branch.
  - Carried from 15.2: tmux-window line buffers are keyed by role (F-d); short session-id
    prefixes collide in the pickers; tall pickers leave stale rows after Esc; an occasional 3 s
    health-probe timeout right after a previous octmux exit; replay hides tool output when
    tools-output is off.

### 2026-10-13--20-52 — Stage 15.2 — native OpenCode v2 core

**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-10-13--20-52
**Commit(s):** `390aa04`

- `V2Backend` (`src/backend/v2.ts`) on `@opencode/client`. Covers sessions, prompts
  with a client prompt id, commands, compaction, model select (`ModelInfo.id`),
  permissions (location-scoped), forms (list, reply, cancel), and cursor-only paging.
  `listProviders` uses `model.list()`. `/api/provider` is never called. Write errors
  are readable (`LocationNotFoundError` names `server.directory`).
- `V2EventTranslator` (`src/backend/v2-events.ts`): streaming text, reasoning and tools
  keyed by message and start order, shared with history. Tool exit markers. Turn ends
  and retries. Own-echo suppression. Subagents. Permissions (including discovery
  input). Forms. Compaction. `model-selected`. Durable `seq` gaps produce
  `resync-needed`.
- v2 queries and history: `src/backend/v2-queries.ts` (`translateHistoryV2`, the v2
  events reads, `getMissedHistory`), and `src/backend/v2-ancestry.ts`.
- App: `FormModal` (`src/components/FormModal.tsx`, `form-modal-logic.ts`,
  `form-state.ts`). Permission resources. Retry lines, compaction state, exit marker.
  Incremental resync through `ResyncGate` (`src/resync-gate.ts`), with discovery.
  `model-selected` handling. `turn-status.ts`.
- Startup: one flow for v1 and v2. v2 no longer exits. `server.directory` in
  `octmux.json`, refused with `--worktree` and `--auto-spawn` (exit 2). The default
  session creation failure is reported and exits 1.
- Renderer and input (v1 and v2): non-text streaming (summary, reasoning) accumulates
  complete lines instead of one prefixed line per delta. Reasoning tails are flushed
  before the turn separator (D-B). A lone ESC held by the paste filter is released after
  40 ms, so Escape reaches the modals. Child stderr from git and tmux no longer writes
  behind Ink (G1).
- Verification:
  - `bun test src/`: 712 pass, 0 fail.
  - tsgo: 67 errors, the same multiset as the baseline. None in `src/backend/v2*`.
  - Fresh reviewers: A (protocol layer) PASS, with one dead-code note fixed. B
    (integration and UI) FIX, with four findings fixed. Targeted re-review PASS.
  - Live checklist on OpenCode 2.0.28, with re-checks after each live fix.
  - v1 regression smoke tests against the local v1 server.
  - A/B checks against the previous build for the pre-existing bugs listed below.
- Live defects found and fixed:
  - D1: v2 write errors were swallowed. They now reject with a readable message.
  - D2: models were keyed by `modelID`. They are now keyed by `ModelInfo.id`.
  - D-A: the first prompt of a new session rendered twice. A benign seq gap triggered a
    full clear and replay. It is now an incremental resync that renders only the
    unrendered messages.
  - D-B: a reasoning block with no trailing newline was lost, or rendered after the
    turn separator. Fixed in the renderer.
  - G1: a frozen "generating 0:00" line after each v2 turn. Git's stderr was written
    to the TTY behind Ink.
  - G3: `getMissedHistory` skipped an interrupted or failed assistant message that had
    no completion time. It now counts such messages as ended.
  - G2: the v2 context meter stuck at about 8.0K. No defect was reproduced. Two paged
    regression tests were added. The final live re-check matched the status-line context
    value to `input + cache.read + cache.write` of the newest assistant message on all 9
    turns (8.0K to 8.1K).
  - Pre-existing, found while testing and fixed in this stage: non-text streaming
    fragmented into one line per delta, and a lone ESC held by the paste filter that
    never reached modals.
- Remaining pre-existing follow-ups (not in 15.2):
  - Replay shows no "Interrupted" marker for an aborted turn, and hides tool output
    when tools-output is off.
  - The "/brain-abandon" hint appears after Ctrl-C even without an active `/brain`.
  - An occasional 3 s health-probe timeout right after a previous octmux exit.
  - Tmux-window line buffers are keyed by role (F-d).
  - Short session-id prefixes collide in the pickers.
  - Tall pickers leave stale rows after Esc.

### 2026-10-13--17-51 — Stage 15.2a — Backend contract reshape on the v1 side

**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-10-13--17-51
**Commit(s):** `47bd8a6`

- Flat session API: `BackendSession` takes named arguments, and the SDK option
  objects are gone from the interface. `SessionRecord` replaces the SDK `Session`
  type at call sites. `setModel` is added (v1 no-op). `replyPermission` takes flat
  arguments.
- `ReplEvent`: additive v2-only kinds (`form-*`, `turn-retry`, `compaction-*`,
  `model-selected`, `resync-needed`). `permission-asked.resources` (v1 sets
  `[title]`). `block-end.exitCode` (v2 only). v1 does not emit the new kinds.
- History split: `src/replay.ts` gains a pure `translateHistory` returning
  `HistoryOp[]`, `fetchHistory`, and a shared `applyHistory`. `events.getHistory`
  exposes the operations. `replaySession` is removed.
- `src/backend/v1-queries.ts` (new): the reconciler Layer 4, stall-watchdog and
  token-usage scans moved out of `app.tsx` behind `BackendEvents`
  (`hasPendingToolCalls`, `getLatestAssistantActivity`, `getTokenUsage`). The
  running cost includes the direct-children roll-up.
- Verification:
  - `bun test src/`: 383 pass. This includes a replay equivalence test against the
    previous `replaySession` body, and 37 `v1-queries` tests pinned to the original
    inline behaviour.
  - tsgo errors 75 → 67. The 8 removed are `Property 'model' does not exist on type
    'Session'`, resolved by `SessionRecord`.
  - Fresh Reviewer checkpoint.
  - Live v1 smoke test: startup, prompt, tool call, Ctrl-C, `/sessions`, and
    `--resume` replay.
- Observations from the smoke test. All are pre-existing and tracked separately:
  - Replay hides tool output when tools-output is off.
  - Replay shows no "Interrupted" marker for an aborted turn.
  - The "/brain-abandon" hint after Ctrl-C appears even without an active `/brain` run.
  - One 3 s health-probe timeout right after a previous octmux exit. The retry succeeded.

### 2026-10-13--16-41 — Stage 15.1 — protocol-neutral Backend interface, v1 adapter

**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-10-13--16-41
**Commit(s):** `4bcc2b3`

- `src/backend/types.ts` (new): the `Backend`, `BackendSession` and `BackendEvents` interfaces, `V1Client` and `V1Request` helper types, and the `ReplEvent` re-export. Type-only; no logic.
- `src/backend/v1.ts` (new): `V1Backend`. Every method is a forwarder. Raw `fetch()` URLs and headers are copied verbatim, including `x-opencode-directory` and `getAuthHeaders()`.
- `src/app.tsx`: `AppProps` gains `backend: Backend`; `client`, `baseUrl` and `cwd` are removed from `AppProps`. Session, command, provider, question, permission, replay and ancestry call sites use `props.backend`. The SSE effect depends on `props.backend`. The reconnect path calls `props.backend.subscribeEvents()`. `OrchestraWatcher` is constructed from `props.backend`.
- `src/index.tsx`: constructs `bootstrapBackend` (launch cwd) and `backend` (effective cwd). The startup session operations use `bootstrapBackend`. The initial subscription uses `backend.subscribeEvents()`. `<App>` receives `backend={backend}` and no longer receives `client`, `baseUrl` or `cwd`.
- `src/orchestra-watch.ts`: constructor takes `Backend`; session lookup uses `backend.session.list()`.
- `src/orchestra-watch.test.ts`: the test stub is renamed to `stubBackend`; its behaviour is unchanged.
- `src/utils/formatters.ts`: `getContextWindow`, `getToolCallSupport`, `getDefaultModel` and `validateModel` take `Backend`.
- Unchanged: `src/events.ts`, `src/replay.ts`, `src/utils/session-ancestry.ts`.
- Verification: `bun test src/` passes 336 tests, 0 fail. The `tsgo` error set is identical to the pre-refactor build (none in `src/backend/`). `events.ts`, `replay.ts` and `session-ancestry.ts` are byte-identical to the pre-refactor version.
- Live v1 smoke test against the local v1 server: startup with the fallback warning, a prompt round trip, Ctrl-C interrupt during generation, and clean `/exit`.
- A/B run against the pre-refactor build (`fd8dee5`): the same smoke steps produce identical behaviour.
- Known pre-existing issue, found during the smoke test and present before Stage 15.1: Escape does not dismiss the `/sessions` picker. Tracked separately.

### 2026-10-14--14-00 — Picker windowing (iTerm2 scrollback-clear warning)
**Implemented by:** Claude Code (Claude Sonnet 5.5) — 2026-10-14--14-00
**Commit(s):** `27af7a7`

- Cause: `ModelPickerModal`/`SessionPickerModal` rendered every item. When the live area reached terminal height, Ink 5 (`ink.js:121`) emitted `clearTerminal` (`ESC[2J ESC[3J ESC[H`) on every render; iTerm2 flags `ESC[3J` ("attempted to clear scrollback history") and the repeated clear flickers.
- Fix: new `src/components/picker-window.ts` (`pickerWindow`) limits both pickers to `rows - 8` visible items with ↑/↓ "N more" indicators. Test: `picker-window.test.ts`.
- Not done: stdout `3J` filter safety net; binary not rebuilt (`scripts/build.sh` targets the Linux bun path).

### 2026-10-14--15-00 — Fix `--multi-window` pane check on macOS
**Implemented by:** Claude Code (Claude Sonnet 5.5) — 2026-10-14--15-00
**Commit(s):** `349db9f`

- Cause: the stale-`TMUX_PANE` check read `/proc/self/fd/0`, which does not exist on macOS. `readlinkSync` threw and the catch printed "could not verify tmux pane context" even inside a real pane.
- Fix: `src/index.tsx` gets stdin's tty path from the portable `tty` command (`execFileSync`, stdin inherited) and compares it to `#{pane_tty}`. The unused `readlinkSync` import is removed.

### 2026-10-14--23-50 — Platform-independent build: pin `@opencode-ai/sdk` to npm 1.15.4
**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-10-14--23-50
**Commit(s):** `575e478`

- Cause: `package.json` declared `"@opencode-ai/sdk": "file:/home/florian/.config/opencode/node_modules/@opencode-ai/sdk"`, an absolute Linux path, and `bun.lock` recorded it too. `bun install` turned it into symlinks to that host's `~/.config/opencode`, and these symlinks sat in the `node_modules/` that the Linux server and the Mac share over NFS. After a Linux rebuild, the Mac build failed with `Could not resolve: "@opencode-ai/sdk/client"`: the 78 symlinks pointed at `/home/florian/...`, which does not exist on the Mac. The fix each time was to swap the symlinks by hand.
- Fix: pin the published npm package, `"@opencode-ai/sdk": "1.15.4"`. `bun.lock` now resolves it from the registry with an integrity hash; the old `file:` entry and the dev-dependency tree it pulled in are gone. `node_modules/@opencode-ai/sdk` is now real files, 79 files and no symlinks, identical from both hosts.
- Equivalence: npm's `@opencode-ai/sdk@1.15.4` tarball is byte-identical to the copy in `~/.config/opencode` on both hosts (same sha256 tree hash over 79 files), so the compiled code is unchanged.
- Verification: rebuilt on the Mac (Mach-O arm64, `77dbe2b`, 23:45) and on Linux (ELF x86-64, `77dbe2b`, 23:45) from the same `node_modules` with no manual steps, and installed both to `~/.local/bin/octmux`. `bun test src/`: Linux 804/804 pass. Mac 803/804: the only failure needs the fixture `/var/tmp/render-this-as-markdown.md`, which exists only on Linux, so it is unrelated to this change.
- Docs: CLAUDE.md has new cross-platform build notes (do not return to `file:`; how to bump the pin; build one host at a time; check the binary's platform before installing). Implementation-plan.md has Locked decision 1 and Risk 1 updated.
- Bumping later: change the pin in `package.json` and run `bun install` once on either host. Match the `@opencode-ai/plugin` version that `~/.config/opencode` installs.

### 2026-10-18--18-27 — Stage 15.5 — Remove OpenCode v1 support
**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-10-18--18-27
**Commit(s):** `f68ab76`

- octmux is now a v2-only OpenCode client. `V1Backend`, `src/backend/v1.ts`, `src/backend/v1-queries.ts`,
  `src/backend/v1-orchestra.ts`, `src/utils/session-ancestry.ts`, `src/server-lifecycle.ts` and
  `--auto-spawn` are deleted. A detected v1 server is a hard startup error that names the reason.
  `src/protocol-detect.ts`'s `/global/health` probe is kept only to produce that message.
- `isTurnStale` and `CHILD_STALL_THRESHOLD_MS` moved into `src/backend/v2-queries.ts`. `src/events.ts`
  keeps only the `FormField` and `ReplEvent` types. `src/replay.ts` keeps only `HistoryOp` and `applyHistory`.
- The v1 SDK `Command` type is replaced by a local `CommandInfo` (`src/backend/types.ts`). The unused
  `template: ""` placeholder in `V2Backend.listCommands` is dropped.
- The `@opencode-ai/sdk` dependency is removed from `package.json`.
- Docs: `docs/OpenCode-v1-v2-adaptation-layer.md` is retired to a pointer stub;
  `docs/OpenCode-v2-decision-record.md` marks C2 superseded by 15.5-1; `README.md` and `CLAUDE.md`
  v1 and `--auto-spawn` mentions are removed.

### 2026-10-18--19-18 — Stage 15.5.1 — Remove the inert user-turn debouncer
**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-10-18--19-18
**Commit(s):** `94af5c2`

- The per-message debouncer for foreign user turns (Stage 13.x) existed for v1, which streamed a user
  turn's text in parts. v2 delivers the whole user text in one `session.inbox.*` frame, and
  `V2EventTranslator.classifyUserTurn` always returned `[]`, so after Stage 15.5 the debouncer never
  did anything.
- Deleted `src/user-turn-debouncer.ts` and its test, the `foreign-user-part` `ReplEvent` kind (nothing
  emitted it), `BackendEvents.classifyUserTurn` and its `V2Backend`/`V2EventTranslator` implementations,
  and the debouncer wiring in `src/app.tsx` (ref, `foreign-user-part` handler, callback and flush effects,
  reset on session switch). Foreign user turns still render through `foreign-user-turn`.
- `bun test src/`: 668 pass, 0 fail (from 677; the 9 debouncer tests are gone). `tsc --noEmit`: 47
  pre-existing errors, none new.

### 2026-11-03--18-47 — Stage 15.6 — Rewind: `/undo`, `/redo`, `/rewind`
**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-11-03--18-47
**Commit(s):** `e575fa2`

- Question asked: does OpenCode have an equivalent of Claude Code's `/rewind`? It does, on the server side.
  The v2 API has `session.revert.stage|clear|commit` (OpenCode repo `packages/core/src/session/revert.ts`,
  `projector.ts`), and the OpenCode TUI and Desktop App already offer `/undo`, `/redo`, revert-to-message
  and fork-from-message. octmux had none of these. Nothing is needed in the Desktop App.
- Server semantics octmux relies on:
  - `stage` hides the boundary user message and every later one, and (unless `files: false`) restores the
    files the agent changed since. It uses per-step git snapshots. It refuses a busy session.
  - `clear` undoes the stage, including the files.
  - The next prompt or compaction commits a staged revert, which deletes the hidden messages for good.
  - The hidden messages stay in `message.list` until the commit, so every client filters them itself.
- New commands (`src/commands.ts`, `src/command-registry.ts`, handlers in `src/app.tsx`):
  - `/undo` rewinds the last visible turn, code and conversation.
  - `/redo` clears the staged revert and renders the turns that come back.
  - `/rewind` (alias `/checkpoint`) opens `src/components/RewindPickerModal.tsx`. It lists the turns newest
    first, then offers: rewind code and conversation, rewind conversation only (`files: false`), or fork a
    new session from before that turn (`session.fork({before})`).
  - No "code only" choice is offered: the server cannot restore files without hiding the turns.
- Flow: interrupt, then `session.wait`, then `revert.stage`. This is the OpenCode TUI's own order. octmux's local
  prompt queue is dropped first, because sending a queued prompt would commit the revert at once. The undone prompt
  goes back into the editor, up to 4000 characters.
- Display: the scrollback is append-only, so a rewind prints a marker instead of erasing turns. The marker names
  the turns hidden and the files restored, with `+/-` counts (`src/revert-format.ts`). A yellow banner stays
  above the prompt while a revert is staged.
- Backend seam (`src/backend/types.ts`, `src/backend/v2.ts`, `src/backend/v2-queries.ts`):
  - New: `session.wait`, `revertStage`, `revertClear` and `userTurns`. `fork` takes `before`.
    `SessionRecord.revert` is `{messageID, fileCount}`. `events.getHistoryFrom` renders a slice for `/redo`.
  - `getHistory` and `getMissedHistory` read through `fetchVisibleMessages`. That fetcher drops the messages a
    staged revert hides (`visibleMessagesV2`), so a resume or a resync does not show them.
- Events: `session.revert.staged|cleared|committed` map to the new `revert-changed` ReplEvent
  (`src/backend/v2-events.ts`).
  - octmux's own echoes are skipped. Either `localRevertPendingRef` is set, or the boundary already matches.
  - A revert made from the OpenCode TUI or Desktop App on the same session is announced. A clear from those
    clients re-renders the restored turns.
  - `committed` clears the banner.
- Known limits:
  - Only edits captured by OpenCode's snapshots revert. Shell side effects and files outside the project do not.
  - A conversation-only rewind stacked on an earlier code rewind puts that earlier rewind's files back. This is
    server behaviour (`stage` first restores the previous revert's files).
- Verification:
  - `bun test src/`: 693 pass, 0 fail (from 668). `tsc --noEmit`: no new errors.
  - Live probe against the running server, through `V2Backend`, in a scratch git repo, on sessions it created
    and then deleted: 16/16 checks passed. Covered: undo restores the file, redo restores it again,
    conversation-only keeps it, fork-before holds only the earlier turns, and the next prompt commits.
  - The real `session.revert.*` SSE frames translate to `revert-changed` with matching boundaries.
  - Driven in tmux, `dist/octmux --single` ran `/undo`, `/redo`, `/rewind` → conversation only, then a commit.
    It showed the expected markers, banner and file states, and no duplicate echo marker.

### 2026-11-03--19-00 — Stage 15.6.1 — Turn time in the `/rewind` picker
**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-11-03--19-00
**Commit(s):** `b8dd585`

- Each row of the `/rewind` turn list now starts with the turn's time, dimmed: `1. [18:58] <prompt preview>`.
  Turns whose prompts open with the same words can be told apart.
- `turnTime` (`src/revert-format.ts`) uses the scrollback's own timestamp style, `YYYY-MM-DD HH:MM` in local
  time (`src/renderer/block-buffer.ts`). A turn from today shows only `HH:MM`. The time comes from
  `UserTurn.created`, the user message's `time.created`.
- `bun test src/`: 695 pass, 0 fail (2 new `turnTime` tests).
- Checked in tmux with `dist/octmux --single` on a session the check created and then deleted.

### 2026-12-01--12-02 — Stage 15.7 — Anthropic-profile orchestra on OC 2.4.3: live verification, subagent-end debug log, queue fix

**Implemented by:** Claude Code (Haiku 5.5 via /brain Actor) — 2026-12-01--12-02
**Commit(s):** `e842223`

- **Live verification (OpenCode 2.4.3 desktop server, octmux `--multi-window`, oconona `active_profile: anthropic`, Bedrock EU models):**
  - QuestionModal: the Phase 0 interview and the plan-approval form render and answer.
  - Edit guard: a parent edit during `/brain` or `/duo` is refused by the oconona plugin as a tool error. The Actor's edit goes through.
  - Badge: appears from the start of a run and clears after cleanup (`metadata.orchestra` `active: false`).
  - `/brain` end to end in a scratch repo (greet CLI and unittest, outcome `pass`). `/duo` with the Worktree option ran, and its merge to main completed after the test `.pyc` files were untracked.
  - Not confirmed: the subagent row under the badge. In the one long run checked (Actor `sleep 30`, 51 captures about 3 s apart) the row never rendered, although the watcher saw a start and an end. Open item: `docs/TODO.md` (2026-12-01--12-00).
- **`src/backend/v2-events.ts`:** debug lines behind `OCTMUX_DEBUG_SSE=1` for the subagent call start, child pairing (`via=title` or `via=progress`), unpaired children, child end, and the call result (`childEnded`). `withSubagentEnd` takes the frame type for the log. No behaviour change.
- **`src/orchestra-watch.ts`:** null-badge queue fix. `notifySubagentEnded` with no badge drops the queued start for that session, and `notifyAllSubagentsEnded` with no badge clears the queue. Before, a queued start could drain later as a stale row. Debug lines behind `OCTMUX_DEBUG_SSE=1`.
- **`src/orchestra-watch.test.ts`:** 3 tests for the queue cleanup. They fail on the old code and pass on the new.
- **`.gitignore`:** `._*` (AppleDouble files from the NFS volume).
- **Tests:** `bun test src/`: 698 pass, 1 fail. The failure is `C1.4 commit-on-end byte-equal invariant` (ENOENT on `/var/tmp/render-this-as-markdown.md`), unrelated to this stage.
- **Build:** `BUN=/opt/homebrew/bin/bun bash scripts/build.sh`. `dist/octmux` is Mach-O arm64 and is copied to `~/.local/bin/octmux`.
- **Docs:** `docs/octmux--orchestra-implementation-details.md` now describes the v2 reality: the badge comes from `metadata.orchestra`, the subagent rows from the v2 translator, and the v1 sections are marked as history.

### 2026-12-18--16-12 — Stage 15.8 — Null cold-start `model.default()` retry and lazy default on send (OpenCode 2.6.4)

**Implemented by:** Claude Code (Claude Haiku 5.5, orchestrated by Claude Opus 5.5) — 2026-12-18--16-12
**Commit(s):** `72b5c55`

- **Bug:** on OpenCode 2.6.4 the first `GET /api/model/default` for a directory the server has not seen answers `{location, data: null}`. The next call returns the resolved default. `getDefaultModelConfig` mapped the null to `{}`, so the startup seed found no default, `activeModel` stayed null, and `sendPrompt` went out with `model: undefined`. The server then used its built-in `opencode/deepseek-v4.1-flash-free`, which the Bedrock-only policy blocks (`ModelUnavailableError`, `provider.no-route`).
- **`src/backend/v2.ts`:** `getDefaultModelConfig` repeats a null answer up to 2 times, 250 ms apart (`DEFAULT_MODEL_NULL_RETRIES`, `DEFAULT_MODEL_NULL_RETRY_DELAY_MS`). An error status is not retried. A persistent null still returns `{}`.
- **`src/utils/formatters.ts`:** `resolveSendModel(activeModel, backend)` returns the active model, or else asks `getDefaultModel` once. It returns null when the server has no default.
- **`src/app.tsx`:** the prompt send path calls `resolveSendModel`. A default found there also becomes the active model and is the model sent. With no default the send goes out without a model, as before. The validation block above it is unchanged.
- **Tests:** 4 in `src/backend/v2.test.ts` (null then resolved, persistent null, resolved on the first call, error status) and 3 in `src/utils/formatters.test.ts` (`resolveSendModel`). The `App` send path is not rendered by the test suite, so `resolveSendModel` is the unit that covers the lazy path.
- **Cost:** a server with no default at all adds about 500 ms to each prompt sent while `activeModel` is null (two retries). A server with a default is unaffected.
- **Tests:** `bun test src/`: 726 pass, 1 fail. The failure is the `C1.4 commit-on-end byte-equal invariant` (ENOENT on `/var/tmp/render-this-as-markdown.md`), which fails on the unchanged tree too.
- **Build:** `BUN=/opt/homebrew/bin/bun bash scripts/build.sh`. `dist/octmux` is Mach-O arm64 and is copied to `~/.local/bin/octmux` (previous binary kept at `/tmp/oc264/octmux.bak-pre-fix`). `octmux --version` reports `72b5c55`.
- **Live check (OpenCode 2.6.4, `server.url` from `~/.config/octmux/octmux.json`, a new directory):** the startup pane shows `eu.anthropic.claude-opus-5-5`. The prompt `Reply with exactly: OCTMUX-OK` returns `OCTMUX-OK` in about 4 s. The session is bound to `amazon-bedrock-eu` / `eu.anthropic.claude-opus-5-5`, outcome `succeeded`, and the assistant message has the same model with `finish: stop`. Before this fix the same flow sent no model and was blocked as `provider.no-route`.

### 2026-12-18--17-46 — Stage 15.9 — Cold-directory readiness gate, session create with the default model, send the checked model (OpenCode 2.6.4)

**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-12-18--17-46
**Commit(s):** `ec617e0`, `fa599de`

- **Report:** a new octmux session in a notebook directory the server had not seen printed "active model opencode/deepseek-v4.1-flash-free not available — falling back to default", then failed with `Model unavailable: opencode/deepseek-v4.1-flash-free`. Stage 15.8 did not cover it.
- **Server behaviour (observed live, black-box):** for about 1–2 s after the first request for a new directory, OpenCode 2.6.4 answers before that directory's config is loaded. `model.default` returns null, then an arbitrary model (seen: a disabled `amazon-bedrock/us.openai.gpt-6.3-astra`), then null; `model.list` returns an empty or unfiltered list (built-in `opencode` free models, a local Ollama model `granite-vision-5.0:4b-q4km`). A session created then without a model is bound to `opencode/deepseek-v4.1-flash-free`. Afterwards the answers are the configured ones.
- **octmux bugs:** (1) `session.create` sent no model, so the session was bound to the free model. (2) Both send paths (prompt and command) set the fallback default as the active model but still sent the stale, unavailable model from the closure. (3) The startup and session-switch seeds adopted the session's bound model without checking it.
- **`src/backend/v2.ts`:** `locationReady(directory)` polls `model.list` + `model.default` until 3 consecutive identical reads (non-empty list, default in the list), at most 32 × 250 ms, once per directory (cached promise). An error status or unexpected shape ends it at once. Used by `defaultModelRef` (new private helper, also behind `getDefaultModelConfig`) and `listProviders`. The gate is on when the backend builds its own client and off when a client is injected (unit tests); a 5th constructor argument forces it. `session.create` now sends `model` = the server default (when one is found).
- **`src/utils/formatters.ts`:** `pickSendModel(activeModel, backend)` → `{ model, unavailable }`: an unavailable active model is replaced by the server default; no active model → the default.
- **`src/app.tsx`:** prompt and command sends use `pickSendModel` and send the model it returns; the startup and `switchSession` seeds use it on the session's bound model.
- **Tests:** create sends the default model (and retries a null default first); `pickSendModel` (4 cases); readiness gate (waits past unloaded answers; once per directory; error ends it; off for injected clients). `bun test src/`: 736 pass, 1 fail (pre-existing C1.4, missing `/var/tmp/render-this-as-markdown.md`). `tsc --noEmit`: 47 errors, same as before.
- **Live check (2026-12-18, OpenCode 2.6.4, Bedrock-only policy):** fresh directory, session created by API and bound to `opencode/deepseek-v4.1-flash-free`, then `octmux --single --resume <id>` → status line `eu.anthropic.claude-opus-5-5 (1M context)`, reply `COLD-OK`. Fresh directory, `octmux --single` → `eu.anthropic.claude-opus-5-5 (1M context)`, reply `NEW-OK`. Before the gate, the cold resume showed `granite-vision-5.0:4b-q4km`.
- **Upstream:** the server cold-start behaviour is an OpenCode 2.6.4 issue (worth reporting); octmux now works around it.

### 2026-12-18--18-33 — Stage 15.10 — Bundled `@opencode/client` 2.0.28 → 2.6.4

**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-12-18--18-33
**Commit(s):** `a1e4d3e`

- **Why:** the server on the Mac is OpenCode 2.6.4. octmux warned "OpenCode server 2.6.4 is newer than the bundled client 2.0.28". Operator-approved network install (2026-12-18). `2.6.4` is the npm `latest` tag.
- **Change:** `package.json` pin `^2.0.28` → `^2.6.4`, `bun.lock` updated by `bun install` (done in a separate worktree, branch `client-264`, so the shared NFS `node_modules` of main stayed on 2.0.28 until the merge). `BUNDLED_OC_CLIENT_VERSION` (`src/protocol-detect.ts`) → `"2.6.4"` (keep-in-sync guard test). Test fixture `compactionCompleted` (`src/backend/v2-queries.test.ts`): dropped `recent: ""`, a field the 2.6.4 `SessionMessageCompactionCompleted` type no longer has. No production code reads it.
- **No API fixes needed** in `src/`: `tsc --noEmit` is 47 errors, the same set as on 2.0.28 (diffed); `bun test src/`: 736 pass, 1 fail (pre-existing C1.4).
- **Live check (worktree build, cold directory):** status line `eu.anthropic.claude-opus-5-5 (1M context)`, no version warning, reply `C264-OK`.
- **Note:** `bun install` of the full tree on the NFS volume took ~955 s from the Mac. Long platform-independent steps like this should run from the Linux host (operator, 2026-12-18).

### 2026-12-18--18-51 — Stage 15.11 — Plain subagent rows, subagent results and location switches in the transcript, OpenCode 2.6.4 parity

**Implemented by:** Claude Code (Claude Haiku 5.5 via /brain Actor, Claude Opus 5.5 orchestrating) — 2026-12-18--18-51
**Commit(s):** `98e8bae`, `347f10a`

Base: `main` at `5ac1daf` (the redacted history; the Stage 15.10 entry cites its pre-redaction hash `a1e4d3e`).

- **Plain subagent rows.** Running subagent children are drawn under the status line whether or not the session has an
  orchestra badge (`src/subagent-rows.ts`, `src/app.tsx`, `src/components/StatusLine.tsx`). The rows come from the same
  `subagent-detected`, `subagent-ended` and `subagent-activity` events as the orchestra rows. The orchestra badge rows
  are unchanged, and the plain rows are drawn only when there is no badge, so an orchestra run never shows a row twice.
  The orchestra watcher (`src/orchestra-watch.ts`) is not changed.
- **Subagent result line.** A `synthetic` message whose `metadata.source` is `"subagent"` renders as one system line,
  `▷ subagent <agent> <child id> <state>: <first line>`, in the live path (`session.synthetic`, `v2-events.ts`) and in
  the resync path (`translateHistoryV2`, `v2-queries.ts`). The text is in `src/subagent-message.ts`. Other synthetic
  messages stay no-op.
- **Location switch line.** A `location-switched` history item, and a live `session.moved` frame, render as one system
  line naming the directory. The history form also names the previous directory.
- **Resync selection.** `isCompleteRenderable` selects the subagent result and the location switch, so a gap resync
  renders the ones the live stream missed.
- **Tests.** `src/subagent-rows.test.ts`, `src/subagent-message.test.ts`, `src/components/StatusLine.test.ts`, `src/tmux-notify.test.ts`, and new
  cases in `src/backend/v2-events.test.ts` and `src/backend/v2-queries.test.ts`. The `location-switched` case moved out of
  the no-op test. `bun test src/`: 769 pass, 1 fail (the pre-existing C1.4 byte-equal case). `tsc --noEmit`: 47 errors, the
  baseline.
- **README.** A "RAGNART notebook badge" subsection states the same-host limit: the renderer reads the local working
  directory, so the badge works only when the server runs on the octmux host.
- **Confirmed, no change: question and permission forms.** `permission.asked`/`replied` and `form.created`/`replied`/
  `cancelled` are dispatched in `v2-events.ts`, and `form-asked` opens `FormModal` in `app.tsx`. This was confirmed by
  reading the code only. No live check against OpenCode 2.6.4 was run.
- **Not touched.** The open "Subagent rows not rendered under the orchestra badge" item in `docs/TODO.md` is in the badge
  path (`orchestra-watch.ts` queue and drain), which this stage does not change. It stays open.
- **Known limits.** The live `session.synthetic` and `session.moved` frames carry no message id, so a later gap resync
  may show the same line again. Both live frame types are typed in `@opencode/client` but were not observed in a capture,
  so their live shape is unverified against a server.
- **Tmux notice.** When a subagent result wakes an idle session (no generation in progress) and the window of the REPL pane is
  not the active window, octmux shows `octmux: subagent <agent> <state>` in tmux for 4 s (`src/tmux-notify.ts`, hooked in
  `src/app.tsx`). The check is `tmux display-message -p -t <pane> #{window_active}`, and the notice is `tmux display-message -d
  4000 -t <pane>`. Nothing runs outside tmux or with `--no-tmux-guard`; at most one notice per 2 s; failures are ignored. The
  `system-message` event carries the agent and state for it (`src/events.ts`, `src/backend/v2-events.ts`).

### 2026-12-18--19-21 — Stage 15.12 — Background subagent rows and result line driven by the server's job and inbox frames, OpenCode 2.6.4

**Implemented by:** Claude Code (Claude Haiku 5.5 via /brain Actor, Claude Opus 5.5 orchestrating) — 2026-12-18--19-21
**Commit(s):** `4954966`, `0ebf690`

Base: `main` at `e124ccc`.

Stage 15.11 was checked live against OpenCode 2.6.4. Its plain rows never showed, the live `▷ subagent …` line never
appeared (it appeared only on resume or resync), and the tmux notice never fired. The location-switch line worked. A
live event-stream capture (2026-12-18) of one `subagent` dispatch shows why. The parent's tool call ends at once while
the child keeps running. The server sends no `session.synthetic` frame, so the Stage 15.11 live path listened for an
event that never arrives.

- **Plain rows from the job frame.** `experimental.job.updated` with `info.kind` "subagent", for the REPL's own session
  (`info.sessionID`), drives the plain rows (`src/backend/v2-events.ts`, `subagentJob`). Status "running" gives
  `plain-subagent-started`, which adds or refreshes the row (`upsertPlainRow`, `src/subagent-rows.ts`). Any other status
  gives `plain-subagent-finished`, which removes it. A subagent's tool-call end no longer removes a plain row. The
  orchestra badge keeps its path: `subagent-detected`, `subagent-ended` and `subagent-activity` still feed the watcher.
- **Plain rows are kept across turn ends.** A background child outlives the parent's turn, so the rows are not cleared
  at parent turn end, at the resync's idle end, or at an error. They are cleared on a session switch.
- **Live result line.** A `session.inbox.enqueued` (or `.delivered`) item of type `synthetic` whose `payload.metadata.source`
  is "subagent" gives one `system-message` with the `subagent` field, which the tmux notifier reads
  (`backgroundResultItem`). The `session.synthetic` case stays in place, harmless if the server ever sends it. Dedupe is by
  inbox id, recorded in the rendered set. A later resync therefore skips the item when its message id equals the inbox id.
- **Result text.** A `<background-result …>` wrapper is parsed (`parseBackgroundResult`, `src/subagent-message.ts`). The
  line reads `▷ subagent <agent> <state> — <description>: <first content line>`, cut at 120 characters with an ellipsis.
  The live path and the resync path (`translateHistoryV2`) call the same function, so both print the same text. Lines
  without the wrapper keep the Stage 15.11 form.
- **Project label.** A live `session.moved` gives a `system-message` with a `moved` field. `app.tsx` keeps the new directory
  in state, and the status line's project label is `basename(moved directory)`. A session switch resets the state, and the
  label returns to the configured server directory.
- **Tests.** `src/backend/v2-events.test.ts` (job frames, the full tool-end sequence, the inbox item and its delivered
  arrival, the other-source no-op), `src/subagent-message.test.ts` (the wrapper line and its cut), `src/subagent-rows.test.ts`
  (upsert), `src/backend/v2-queries.test.ts` (the resync line for the same wrapper). Event shapes are the captured ones, with
  generic ids. `bun test src/`: 781 pass, 1 fail (the pre-existing C1.4 byte-equal case). `tsc --noEmit`: 47 errors, the
  baseline. `scripts/build.sh` builds `dist/octmux` (Mach-O arm64). The binary is not deployed.
- **Deploy note.** `CLAUDE.md` gains the install gotcha: the binary is installed as a new inode (`cp` to a temporary name,
  then `mv -f`). An in-place copy is SIGKILLed by the macOS code-signature check.
- **Known limits.** The live shape of the job and inbox frames is taken from one capture, and no live run was made for this
  stage. The inbox id equals the synthetic message's id on resync only if the server uses the same id; that is not checked.
  The resync and replay path does not move the project label, because the history ops carry no directory. The plain row has
  no model tag: the job frame carries no model, and the child's `session.created` no longer creates a row. The tmux notice
  fires on the live path only, since the resync ops carry no `subagent` field.
- **Not touched.** The orchestra badge path (`src/orchestra-watch.ts`), and the open item in `docs/TODO.md` on orchestra-badge
  subagent rows.

### 2026-12-18--20-28 — Stage 15.13 — `/send`: prompt another session on the same server

**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-12-18--20-28
**Commit(s):** `2d74ec0`

- **What:** `/send [--queue] <session> <text>` delivers `<text>` as a user prompt to another OpenCode session on the same server, which then runs a turn. This is the client-side counterpart of the agent-side `opencode.session.prompt` that a model reaches inside `execute` (verified on OpenCode 2.6.4: a session prompted another, and the target answered).
- **Target:** a full session id (looked up directly when it is outside this directory), a unique id prefix (at least 4 characters, `ses_` optional), or a unique session title (case-insensitive, exact; quote titles with spaces). The current session is never a target. Errors: no match, ambiguous prefix or title (the candidates are listed), usage.
- **Delivery:** default = the server's `steer` (before the target's next model call). `--queue` = `delivery: "queue"` (after the target's current work).
- **Metadata:** the message carries `metadata.sessionOrigin.sessionID` (the sending session) and `sentBy: "octmux"`. The target's model does not see metadata; clients can show who sent it. The target keeps its own model, and `/send` does not switch the current session.
- **Code:** `src/send-command.ts` (`parseSendCommand`, `resolveSendTarget`, pure). `src/app.tsx` handler after `/rename`. `BackendSession.sendPrompt` gains optional `metadata` and `delivery`, passed through to `session.prompt` in `src/backend/v2.ts`. `/send` is in the command registry (`/help`, completion).
- **Tests:** `src/send-command.test.ts` (parse: id, `--queue`, quoted title, usage errors, multi-line text; resolve: exact id, prefix with and without `ses_`, ambiguity, case-insensitive title, self excluded, short prefixes). `v2.test.ts`: metadata and delivery reach `session.prompt`, and are omitted when unset. `bun test src/`: 794 pass, 1 fail (pre-existing C1.4). `tsc --noEmit`: 47, unchanged.
- **Live check (OpenCode 2.6.4):** from octmux, `/send "relay target" …` → "▷ sent to ses_… \"relay target\"", target answered; `/send --queue <6-char prefix> …` → "(queued)", target answered; `/send <full id in another directory> …` → delivered, target answered. Each target's user message had `metadata.sessionOrigin.sessionID` = the octmux session. An unknown target and a bare `/send` print the error and usage lines.
- **Notes:** the first Enter on a `/` command goes to the slash-completion overlay (existing behaviour), so a typed `/send …` needs a second Enter. The session list is per directory, so on macOS a session created under `/tmp/…` is not listed for an octmux running in `/private/tmp/…` (the same directory, resolved); use the full id there.

### 2026-12-18--20-34 — Stage 15.14 — Multiselect form answers; re-open a form whose reply was rejected

**Implemented by:** Claude Code (Claude Opus 5.5) — 2026-12-18--20-34
**Commit(s):** `c6a5a07`

- **Report:** answering an agent's question form in octmux failed with `[form reply failed] FormInvalidAnswerError: Expected string array for form field: q2`, and the session then hung, even after a re-submit.
- **Cause 1 (answer type):** OpenCode 2.6.4 forms have a `multiselect` field type whose answer must be a `string[]`. octmux knew only `string`, `number` and `boolean`, and sent the picked option as a plain string, which the server rejects (`POST …/form/{id}/reply` → 400).
- **Cause 2 (hang):** octmux closed the form and marked its id done *before* the reply, and kept it so after a failure. The server kept the form pending, so the session kept waiting on it, and discovery never re-offered it in this process.
- **Fix (`src/components/form-modal-logic.ts`):** `answerForKey` handles `multiselect`: option numbers separated by commas and/or spaces (`1,3`, `1 3`) select those options (typed order, no duplicates) → `string[]`; with `custom`, other text → `[text]`; out-of-range numbers and blanks are errors. `answerInstruction` reads "Press one or more of 1–N (e.g. 1,3)…". New `shouldReopenFormAfterReplyError(message)`: true unless the error says the form is gone or already closed.
- **Fix (`src/app.tsx`):** after a failed `replyForm`, the same form is re-opened (its id unmarked) with "▶ Form re-opened: <title> — answer again, or Esc to cancel it", unless the form is gone or another form is open. Esc cancels the form on the server, which unblocks the session.
- **`src/events.ts`:** `FormField.type` doc lists `multiselect`.
- **Tests:** multiselect (one number, several with commas/spaces/duplicates, out of range, custom text, no custom, blank, instruction, `buildAnswer` keeps the array); `shouldReopenFormAfterReplyError` (invalid answer → re-open; not-found/answered/404 → no). `bun test src/`: 804 pass, 1 fail (pre-existing C1.4). `tsc --noEmit`: 47, unchanged.
- **Live check (OpenCode 2.6.4):** the agent asked one multiselect question (Red, Green, Blue); the modal footer read "Press one or more of 1–3 (e.g. 1,3) or type a custom answer · Enter to submit form · Esc to cancel"; answering `1,3` was accepted, and the agent replied `PICKED=Red,Blue`. The re-open path is covered by unit tests only (with the type fix, the server no longer rejects the answer).

### 2026-12-18--22-32 — Stage 15.15 — Orchestra worker rows from oconona `metadata.orchestra.workers`; Σ$ descendant walk

**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-12-18--22-32
**Commit(s):** `6140a3e` (code), this entry (docs)

- **Report:** during an oconona orchestra run the badge showed the orchestrator only. The worker rows did not stay on screen.
- **Cause:** a v2 `subagent` call ends at once, so the event-driven row ended at once too (`withSubagentEnd`). Seen on OpenCode 2.4.3 and 2.6.4. Not specific to a provider or an oconona profile.
- **Fix, row source:** the badge now draws from `metadata.orchestra.workers` on the harness session (written by oconona v8.10.0). One row per running worker, plus a "main" row for the orchestrator. `notifySubagentStarted/Ended` are kept but inert on this path. Plain (non-orchestra) rows from Stage 15.12 are unchanged.
- **Row format:** `◯ planner          amazon-bedrock-eu/Sonnet 5.5 · Reading oc-db.py script · ctx 88K/1M (9%) · 9m 49s · 206.0k tok`
  - Role padded to 16 characters.
  - Model: `provider/short name`. The short name is the bare model ID with the vendor prefix, `anthropic.` segment and `-v1:0` / `:0` suffix removed (`bareModelID`), then `prettyModelName`. Current 5.x IDs have additive map entries.
  - Activity: the oconona `activity`, else the worker's description, else "Working…". Shell activity is cut by `shellActivityText`: `cd` and env prefixes are stripped, the first line is kept, and the text is cut at 40 characters on a word boundary.
  - `ctx` is shown whenever the context limit is known, so a fresh worker reads `ctx 0/1M (0%)`. The limit comes from `getContextWindow`.
  - Elapsed: `formatElapsedHuman` ("45s", "9m 49s", "1h 05m"). Tokens: `formatTokensCompact` ("206.0k"). No cost on the rows.
- **Cap and cadence:** 5 rows, then "+N more". The watcher polls every 2 s while a run badge is shown, and every 5 s when idle. The timer reschedules itself, and `dispose` clears it.
- **Σ$ (REFACTOR, not a bug fix):** the running cost is the session's own cost plus the cost of every descendant. `RunningCostWalk` (`src/backend/v2-cost.ts`) lists the direct children of each session by `parentID`, down to depth 6, with a cycle guard, keep-last on failure, and listings reused for 3 s. A worker in another directory and a grandchild both count. The one-level roll-up that this replaces already matched the server in a live check, so the totals are unchanged. The walk adds the grandchildren and the cross-directory children that the roll-up did not reach.
- **Tests:** `bun test src/`: 830 pass, 1 fail (pre-existing C1.4). `tsc --noEmit`: 47, unchanged, none in touched files. New or changed tests cover the parser, the watcher rows (fed from state, no `notifySubagentStarted` calls), the row text, the formatters, `prettyModelName`, and the walk (a grandchild and a child in another directory, the depth bound, a cycle, failures, and the TTL).
- **Live checks (OpenCode 2.6.4, anthropic profile):** a `/brain` run with three parallel researchers in a scratch directory. The rows showed the main row and each running worker with a short model name, its live shell activity, and `ctx 0/1M (0%)` for a fresh worker. Σ$ matched the server's parent plus children cost at two timestamps. The rows cleared when the run ended. A parity check on another live session with 18 descendants matched the server's `parentID` tree exactly.
- **Known limits:** a worker that starts and ends inside one 3 s publisher tick never gets a row. Its cost still counts in Σ$. Desktop was not observed. The rows carry no cost.

### 2026-12-18--21-30 — Stage 15.16 — The RAGNART badge follows the session's folder after a move

**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-12-18--21-30
**Commit(s):** the commit titled "fix(octmux): Stage 15.16 — the RAGNART badge follows the session's folder after a move" (`git log --grep 'Stage 15.16'`)

- **Report:** after the agent moved the session (`session.moved`), the RAGNART badge kept the launch folder and printed "notebook unclear: session state says <nb>, this session's folder is <startup dir>".
- **Cause:** the watcher took its `--cwd` once, at construction.
- **Fix (`src/ragnart-watch.ts`):** `setCwd(dir)` sets the renderer's `--cwd`; `undefined` restores the launch folder. A change re-renders at once.
- **Fix (`src/octmux-config.ts`):** `unmapServerDirectory` is the inverse of `mapServerDirectory`: the moved server path maps back to the local folder through `server.directoryMap`, with the same whole-segment, longest-prefix rule.
- **Fix (`src/app.tsx`, `src/index.tsx`):** on `session.moved` the badge follows the mapped folder. With `server.directory` set, or with no `directoryMap` prefix matching, it keeps its folder. A session switch or `/new` restores the launch folder.
- **Tests:** `setCwd` (next run uses the new `--cwd`, immediate re-render, same directory is a no-op, `undefined` restores); `unmapServerDirectory` (match, no match, segment boundary, longest prefix, inverse of `mapServerDirectory`).

### 2026-12-19--09-52 — Stage 15.17 — Remove the orchestra main row; subagent rows only

**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-12-19--09-52
**Commit(s):** `08739c5`

- **Rule:** the expanded orchestra rows are for Brain's subagents only, never the harness/Brain session. The badge has no "main" row. The cap (five rows, then "+N more") counts workers only.
- **Removed, badge:** `OrchestraMainRow` and `OrchestraBadge.main`; the badge's `model`, `parentModelRaw` and `parentModelLabel`; the friendly-name lookup (`loadModelFriendlyNames`, `modelFriendlyMap`, `formatModelLabel`, and the `listProviders()` call in `start()`); the main-row branch of `buildOrchestraRows`, and its `tokenUsage` parameter.
- **Removed, run state:** `OrchestraState.model`, `OrchestraState.tokens`, `OrchestraState.latestTool` and the top-level `OrchestraState.startedAt`. With them go the `model` parameter of `parseOrchestraMetadata`, the top-level `startedAt` read, `cumulativeTokens` and `fetchLatestTool` in `V2Backend.getOrchestraState` (one `message.list` call per poll is gone), and the `model` local there.
- **Kept:** `WorkerInfo.*` (including its `startedAt`), `OrchestraRowFields.*`, the worker row format, the badge text, `SessionRecord.model`, `notifyParentActivity` and `lastActivityAt`. `notifyParentActivity` still sets the top-level timestamp, but no row reads it; `app.tsx` is unchanged. `activityForTool` has no production caller now and is kept with its tests.
- **Tests:** `bun test src/`, before: 841 pass, 3 fail, 2 errors (844 tests). After: 837 pass, 3 fail, 2 errors (840 tests). The failures and errors are the same pre-existing ones: the C1.4 fixture `/var/tmp/render-this-as-markdown.md` is missing, and unhandled macOS `._*` AppleDouble files sit in the NFS tree. Removed tests: the top-level `startedAt`, the active-run tokens and latest tool, the parent label, the main-row-first render, and the no-workers main-row render. Added: "workers render and no main row appears". The cap test now checks workers only: five shown, the sixth hidden, "+1 more".
- **tsc:** `tsc --noEmit` reports 47 errors before and after, the same list. None is in a touched file.
- **Build:** `bash scripts/build.sh` succeeded; `dist/octmux` is Mach-O arm64. The build used `BUN=/opt/homebrew/bin/bun`, because `~/.bun/bin/bun` does not exist on this Mac. The binary was not copied to `~/.local/bin`, and no live tmux check was run.
- **For oconona:** oconona may keep writing `startedAt` and `model` into `metadata.orchestra`. octmux ignores them now.

### 2026-12-19--11-00 — Stage 15.18 — Undo the marked-terminal colon placeholder in table cells

**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-12-19--11-00
**Commit(s):** `a97e1b6`

- **Symptom:** a table cell with a colon inside inline code shows the placeholder. `` `notes.txt:1` `` renders as `notes.txt*#COLON|*1`. Plain-text colons in cells are fine, and so are colons in paragraphs.
- **Cause:** marked-terminal swaps each `:` inside a code span for `*#COLON|*` (`node_modules/marked-terminal/index.js:15-16`, codespan at `:283-289`). It undoes the swap only in its own `transform` (`:65`, `:617-619`), which runs for paragraphs (`:205`) and table bodies (`:247`). octmux's table override in `src/renderer/block-buffer.ts` calls `parser.parseInline` directly (`parseCell`), so the placeholder survives in every table cell.
- **Fix (`src/renderer/block-buffer.ts`):** a module-level `COLON_REPLACER = "*#COLON|*"` and `undoColon(s)`, which replaces every placeholder with `:`. `parseCell` wraps both return paths, the success result and the catch fallback. That covers the header cells and the body cells.
- **Tests:** `src/renderer/block-buffer.test.ts` adds "Stage 15.18: colons in header and body cells render literally, no #COLON placeholder". The table has `File:Line` in the header, `` `notes.txt:1` `` and `ok:done` in the body. It asserts the literal colons are present and that no `#COLON` appears.
- **Known limit:** `:shortcodes:` stay literal in table cells (pre-existing). Emoji and unescape are not applied in table cells; that is out of scope for 15.18 and was not changed.
- **Verification:** `bun test src/` (with the AppleDouble `._*` files excluded, see below): 838 pass, 1 fail, 839 tests. The one failure is the pre-existing C1.4 fixture `/var/tmp/render-this-as-markdown.md` (missing). The unfiltered `bun test src/` run gives 838 pass, 4 fail, 3 errors, where the extra fail and errors come from the AppleDouble files; the 15.17 baseline unfiltered run was 837 pass, 3 fail, 2 errors. The new test is the +1 pass. `tsc --noEmit` reports 47 errors, the same count as baseline; none is in a changed line. `bash scripts/build.sh` succeeded; `dist/octmux` is Mach-O arm64. The binary is installed at `~/.local/bin/octmux` as a new inode.
- **Test note:** macOS AppleDouble files (`src/renderer/._block-buffer.ts`, `._block-buffer.test.ts`) were created next to the edited files. Bun collects `._*.test.ts` as tests and reports them as unhandled errors. They are gitignored by `._*` and are not part of this commit.
- **Runtime probe:** `/tmp/octmux-brain/probe/probe2.ts` inlines its own copy of the table override and does not import the real `block-buffer`, so it cannot test this fix. The unit test above drives the real `BlockBufferRenderer` instead.

### 2026-12-19--11-07 — Stage 15.19 — Pause the ticks and cap the form height to cut form-modal flicker

**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-12-19--11-07
**Commit(s):** `376f06b`, `1eacde4`

- **Symptom:** the multiple-choice form (FormModal) flickers heavily while it is shown.
- **Cause:** `src/app.tsx:641` runs a 250 ms `setInterval` that sets `spinnerFrame` unconditionally, so the whole live area re-renders four times a second. `src/components/SubprocessStatus.tsx:10` runs a 50 ms interval for each ProcLine (thinking, tools, generating), and the pending question tool keeps `procTimes.tools` set while the form is open. Ink then redraws the dynamic region on every render. When the live area is at least the terminal height, Ink also writes a full clear each render with no equality check (`node_modules/ink/build/ink.js:121-124`). The same mechanism was fixed for the pickers in Stage 15 (`docs/Stage15.md`, the picker height fix). The form is rendered in the live area at `app.tsx` (FormModal next to SubprocessStatus and StatusLine).
- **Fix 1, pause the ticks while a modal is open:** new `src/modal-gate.ts` with `ModalFlags {permission, formActive, question, modelPicker, sessionPicker, rewindPicker}` and `isModalActive()`. `app.tsx` computes `modalActive` from these flags, mirrors it in `modalActiveRef` (same pattern as `pendingQueueRef`), and the spinner interval skips its update while the ref is set. `SubprocessStatus` takes `paused`; `ProcLine` returns early from its effect when paused, with deps `[paused]`. The question modal is included, as the Brain amendment requires.
- **Fix 2, slower ProcLine tick:** `SubprocessStatus.tsx` exports `PROC_LINE_TICK_MS = 250` (was 50 ms).
- **Fix 3, cap the FormModal height:** `form-modal-logic.ts` adds `visibleFieldOptions(options, maxVisible)`, which uses `pickerWindow(total, 0, maxVisible)`. `FormModal.tsx` takes a `maxVisible` prop and renders only the visible options, then a dim line `↓ N more — press its number to answer` when options are hidden. `app.tsx` passes `maxVisible={pickerMaxVisible}`. Number entry still answers every option (`answerForKey` accepts 1..N).
- **Measurement (live, tmux window running the binary at 171x35, a 4-option question form, pipe-pane for 10 s each):**

  | Run | Bytes | ESC[2J | ESC[3J | ESC[H | ESC[2K | ESC[1A |
  |---|---|---|---|---|---|---|
  | Before (15.18 binary) | 2,440,665 | 0 | 0 | 0 | 9,875 | 9,480 |
  | After (15.19 binary), sample 1 | 0 | 0 | 0 | 0 | 0 | 0 |
  | After (15.19 binary), sample 2 | 0 | 0 | 0 | 0 | 0 | 0 |

  The form was on screen for both after samples (the capture showed it at 171x35, and the ticks stayed frozen). The before run produced 2 MB of erase-line and cursor-up traffic in 10 s; the after run produced none. The run is a single live session, so treat the numbers as directional. The Ink clear path (2J/3J) did not fire at this pane height in either run, so the before cost is line churn, not full clears.
- **Tests:** `src/modal-gate.test.ts` (8 table rows), `src/components/SubprocessStatus.test.ts` (the tick is 250 ms), and `src/components/form-modal-logic.test.ts` (3 `visibleFieldOptions` cases: fits, overflow with 3 of 10 visible and 7 hidden, default). With the AppleDouble `._*` files excluded, `bun test` reports 850 pass, 1 fail, 851 tests. The one failure is the pre-existing C1.4 fixture `/var/tmp/render-this-as-markdown.md`. The unfiltered `bun test src/` run gives 850 pass, 7 fail, 6 errors, where the extra fails and errors come from the AppleDouble files on the NFS tree. `tsc --noEmit` reports 47 errors, the same count as baseline. None is in a changed line.
- **Build:** `BUN=/opt/homebrew/bin/bun bash scripts/build.sh` succeeded; `dist/octmux` is Mach-O arm64. The binary is installed at `~/.local/bin/octmux` as a new inode.
- **Known limit:** the compacting modal is not paused (`CompactingModal` is outside the gate). The StatusLine spinner also freezes while a modal is open. The FormModal height cap hides options on small terminals; number entry still works, and the "↓ N more" line says so.
- **Not covered:** there is no Ink component-test harness in the repo. The wiring in `app.tsx` and `FormModal.tsx` is checked only by the live measurement; the decisions are pure functions under unit test.
- **Follow-up (FIX-1, review finding):** Review 1 found that Fix 3 reused `pickerMaxVisible = max(3, rows - chromeRows - 6)`. That reserve is calibrated for the borderless list pickers, not for FormModal, which has about 12 fixed rows of its own (border 2, header 1, title block 2, options gap 1, custom hint 1, input block 2, footer block 2, and the "↓ N more" line 1, plus the description 1 when present). The cap overshot by several rows, so the live area could still reach the terminal height. The fix is a separate budget: `formOptionBudget(rows, chromeRows, hasDescription)` in `form-modal-logic.ts`, with the row counts named in `FORM_MODAL_ROWS` from the FormModal.tsx JSX. It returns `max(3, rows - 1 - chromeRows - fixed)`, where the `- 1` keeps the Ink `>=` boundary. `app.tsx` passes `formOptionBudget(rows, chromeRows, !!form.fields[formProgress.fieldIdx]?.description)` to FormModal, in place of `pickerMaxVisible`. The "custom hint" row is reserved even when the field has no custom answer, so the budget does not depend on the field. Tests: the fixed counts (12 and 13), exact values at rows 40, an invariant (budget + fixed + chrome < rows) for rows 23 to 60 with chrome 6 and 9, with and without description, the floor at rows 20, and a typical 12-option form at rows 60 not being capped.
- **Follow-up limit, found in the live check:** at 22 rows the floor of 3 binds (the bound is 0), so the form still exceeds the pane. The top border and header scroll off, and the pane holds the 3 visible options, the "↓ 9 more" line, the input block and the footer. With the chrome at about 9 rows, the floor binds below 25 rows without a description (below 26 with one), and there the form can exceed the pane. The floor is kept on purpose, as the picker floor is; a pane that small needs a smaller form or a larger window. Above that threshold the invariant holds, and a test covers it.
- **Follow-up live result (tmux window at 171x22, a 12-option single-choice form; the pane was resized with `tmux resize-window` on that window only):** the capture shows "↓ 9 more — press its number to answer" and "or type a custom answer". The form's top edge is cut off, as described above. Pipe-pane for 10 s after the form was shown gave 0 bytes, with 0 ESC[2J, 0 ESC[3J, 0 ESC[2K, 0 ESC[H and 0 ESC[1A. Entering `12` and Enter answered the hidden option (the reply read "you picked Gray").
- **Follow-up tests:** `bun test` on the `._*`-excluded set gives 855 pass, 1 fail (the pre-existing C1.4 fixture), 856 tests. `tsc --noEmit` reports 47 errors, the baseline count.

### 2026-12-23--01-04 — Stage 15.15.1 — A tool call in flight keeps the subagent spinner turning

**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-12-23--01-04
**Commit(s):** `b134a81`

- **Report:** a subagent row froze at `◐` after 120 s of event silence while its child was still running a long tool call. A plain row also gave no sign of what the child was doing.
- **Cause:** the freeze rule is `now - lastActivityAt <= ACTIVITY_FREEZE_MS`. A long tool call emits no frames between its start and its end, so `lastActivityAt` ages past 120 s and the spinner halts. The v2 event translator in `src/backend/v2-events.ts` did not record which tool calls were open.
- **Fix:** one shared map, `childToolCalls` in `v2-events.ts`, from child session id to (call id → start time). `session.tool.input.started` and `session.tool.called` open a call; `session.tool.success` and `session.tool.failed` close it. Each non-terminal child frame emits `subagent-activity` with `toolStartedAt` set to the oldest open call's start, and omits it when no call is open. Ending a child (its terminal frame, or the parent's `subagent` result) and resetting the event state both clear that child's entry. `app.tsx` keeps `toolStartedAt: Record<string, number>` in state, updated through the pure helpers `setToolStarted` and `clearToolStarted` in `src/subagent-rows.ts`, which return the same reference when nothing changes. `StatusLine` reads that map.
- **Row rule:** a row is active when it had activity within the last 120 s or a tool call is running. Plain rows show ` · tool <elapsed>` while a tool runs. Orchestra rows get the same spinner rule and no new text.
- **Tests:** `bun test` over the 36 tracked test files gives 872 pass, 0 fail. The new tests are 6 in `src/backend/v2-events.test.ts`, 4 in `src/subagent-rows.test.ts`, and 5 in `src/components/StatusLine.test.ts`. `tsc --noEmit` reports 47 errors, the same count as before the change; none is on a changed line.
- **Build:** `bash scripts/build.sh` succeeded; `dist/octmux` is ELF 64-bit x86-64. The binary is installed at `~/.local/bin/octmux` as a new inode.
- **Mac build (AWS-MBA), cross-compiled on K11:** `bun build src/index.tsx --compile --target=bun-darwin-arm64 --outfile dist/octmux-darwin-arm64`, with the same three `--define` values as `scripts/build.sh`. Bun 1.4.2 downloads its `bun-darwin-aarch64` runtime on first use and compiles in about 4 s. The output is Mach-O 64-bit arm64, built from `68f0034`. On AWS-MBA it was ad-hoc signed (`codesign --force -s -`) and installed as a new inode at `~/.local/bin/octmux`. The operator reports that it runs as expected. A Mac without the NFS mount can be served this way; `scripts/build.sh` itself builds only for the host platform.

### 2026-12-24--14-10 — Stage 15.20 — Image drop-in: pasted or dragged image paths become attachments

**Implemented by:** Claude Code /brain (Opus 5.5 Brain; Haiku Actor; Sonnet Planner/Reviewer) — 2026-12-24--14-10
**Commit(s):** `33b7b9c`

- **Problem:** a dragged or pasted image only gave its path as text. The model never saw the picture, and the prompt carried no sign that an image was attached.
- **Change:** a new `src/image-paste.ts` parses a pasted or dragged path into an image attachment. The `LineEditor` keeps a chip registry, and each attachment is shown as `[Image #N] (/abs/path)`; the path text stays in the prompt beside the chip. `PromptInput` routes paste through `parseImagePaste` and falls back to plain text. `sendPrompt` takes `files` as data: URLs, with a 15 MB raw limit per file. History shows past attachments as `[Image N: name]` or `[File N: name]` markers in `v2-queries`; these markers are kept out of the up-arrow seed.
- **Chip safety:** a chip resolves only when the full chip text and a matching path are both present. A recalled or stale chip, such as a `#1` that was edited or taken from history, therefore never misattaches. Matching is all-or-nothing: if any path in a paste fails to match, none is attached.
- **Edge cases:** iTerm escaped spaces, quoted paths, `~`, and `file://` URLs (for Linux X desktops) are accepted. macOS screenshot names contain U+202F (narrow no-break space), which is handled. A nonexistent path, such as one pasted over SSH, falls through to plain text.
- **Out of scope:** a separate key that reads the clipboard image, inline image rendering, images in tool results, and live markers for foreign-turn attachments.
- **Tests:** 902 pass, 1 pre-existing C1.4 failure (the fixture `/var/tmp/render-this-as-markdown.md` is missing).
- **Build:** `BUN=/opt/homebrew/bin/bun bash scripts/build.sh` succeeded; `dist/octmux` is Mach-O 64-bit arm64. The binary is installed at `~/.local/bin/octmux` as a new inode, and `--help` runs.
- **Manual check still needed:** the server-side forwarding of `data:` attachments to the model is not yet verified. Drag a PNG into octmux and ask the model to describe it.
