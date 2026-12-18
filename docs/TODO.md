---
title: "octmux — open issues and deferred work"
created_at: 2026-05-20--19-30
created_by: Claude Code (Claude Sonnet 4.6)
updated_by: Claude Code (Haiku 5.5 via /brain Actor)
updated_at: 2026-12-18--22-32
context: >
  Tracks UX papercuts, known limitations, and deferred work that were
  identified during development but not resolved in the session where they
  were found. Each entry records what was reported, what was attempted, and
  concrete suggestions for a future fix. Entries are in reverse-chronological
  order (newest first).
---

## Open issues

---

### 2026-12-01--12-00 — Subagent rows not rendered under the orchestra badge on OC 2.4.3

**Status:** Closed 2026-12-18 (Stage 15.15, `6140a3e`). Resolution: the badge draws one row per running worker from `metadata.orchestra.workers` (oconona v8.10.0), not from the subagent events. The cause was that a v2 `subagent` call ends at once, which removed the event-driven row at once. Live-checked on OC 2.6.4 (anthropic profile). The debug instrumentation behind `OCTMUX_DEBUG_SSE=1` remains in place. The rows-from-events path is inert for the orchestra badge.

#### a. What was reported

On the anthropic-profile orchestra (OpenCode 2.4.3, v2 backend), the orchestra badge appears and clears
correctly, but the subagent row (`<agent> [<model>]` with its spinner, under the badge) is never drawn while a
subagent runs. The live E2E in `.claude/orchestra/sessions/20261130T162907Z-28183/E2E.md` ("Rows under badge")
ran a `/duo-plan` → `/duo-act` where the Actor ran `sleep 30` as its first step, so the Actor ran for about 30 s
inside the window the captures covered:

- Badge `♪ orchestra -> plan add a function slow_hello()...` and the mode row present in captures 01 to about 23
  (11:34:19 to 11:35:20).
- Subagent row `actor [amazon-bedrock-eu/eu.anthropic.claude-haiku-5-5]` with spinner: **not present in any of
  51 captures** (about 3 s apart).
- The run itself is fine: outcome `pass`, scratch commit `7b6d771`, no stale rows after end (`remaining=0`).

Earlier runs (E2E A11, LIVE1 P3) showed the same thing but were too short to judge, so this is the first run
that proves the row is missing for a long-running Actor.

#### b. What was attempted

- Debug log run: `OCTMUX_DEBUG_SSE=1 ~/.local/bin/octmux --multi-window 2>/tmp/octmux-debug-rows2.log`
  (`/tmp/octmux-debug-rows2.log`, ephemeral; the excerpt is kept below). The subagent events for the Actor are the
  following lines, in the log's own order (`/tmp` lines 154–166):

  ```
  [octmux-debug] v2 subagent call start callID=tooluse_00hSWe00ByPxmAlsOAJw4y
  [octmux-debug] payload type=session.tool.input.ended directory=<undefined> harness=ses_dced7d7b7ffezAiW2SmvmVJvIB
  [octmux-debug] payload type=session.tool.called directory=<undefined> harness=ses_dced7d7b7ffezAiW2SmvmVJvIB
  [octmux-debug] payload type=session.step.streamed directory=<undefined> harness=ses_dced7d7b7ffezAiW2SmvmVJvIB
  [octmux-debug] payload type=session.created directory=<undefined> harness=ses_dced7d7b7ffezAiW2SmvmVJvIB
  [octmux-debug] v2 subagent child paired callID=tooluse_00hSWe00ByPxmAlsOAJw4y childID=ses_dced45398ffeCGL5jfkmWXdL9X via=title
  [octmux-debug] notifySubagentStarted sessionID=ses_dced45398ffeCGL5jfkmWXdL9X agent=actor model=amazon-bedrock-eu/eu.anthropic.claude-haiku-5-5 badgePresent=true queueLen=0
  [octmux-debug] payload type=session.tool.progress directory=<undefined> harness=ses_dced7d7b7ffezAiW2SmvmVJvIB
  [octmux-debug] payload type=session.inbox.enqueued directory=<undefined> harness=ses_dced7d7b7ffezAiW2SmvmVJvIB
  [octmux-debug] payload type=experimental.job.updated directory=<undefined> harness=ses_dced7d7b7ffezAiW2SmvmVJvIB
  [octmux-debug] payload type=session.tool.success directory=<undefined> harness=ses_dced7d7b7ffezAiW2SmvmVJvIB
  [octmux-debug] v2 subagent call result callID=tooluse_00hSWe00ByPxmAlsOAJw4y childID=ses_dced45398ffeCGL5jfkmWXdL9X via=session.tool.success childEnded=true
  [octmux-debug] notifySubagentEnded sessionID=ses_dced45398ffeCGL5jfkmWXdL9X remaining=0
  ```

- Reading of the excerpt: the start (`notifySubagentStarted`) and the end (`notifySubagentEnded`) both reached the
  watcher, and the end came from `session.tool.success` (forced end, `withSubagentEnd`). The child session was
  created after the parent's `session.tool.called`, and the subagent-call start came before it. The log has no
  timestamps, so the start/end pair cannot be placed against the 3 s capture series.
- The debug print at `src/app.tsx:1153-1158` prints the **harness** id (`sessionIDRef.current`), not the frame's
  `sessionID`. So the log cannot show which session each child frame belongs to, and the child's own frames
  (tool and step events of the Actor) are not visible.
- The unit tests cover the null-badge queue cleanup (`src/orchestra-watch.test.ts`). The live run did not exercise
  the queued path (`_updateBadge drain`: 0).

#### c. Open hypotheses

1. **Late start.** The row is pushed only when `session.created` arrives, and in this log that is after
   `session.tool.called`. If the child session is created late, the row would appear only shortly before its end,
   which the 3 s captures may have missed. The excerpt does not fix the timing.
2. **Render or batching.** The row is pushed (`badgePresent=true`), but it is not drawn: the `changed` emit, the
   React state update, or `StatusLine` does not show the subagent row. The `_updateBadge` / emit invariant in
   `docs/octmux--orchestra-implementation-details.md` (§Render-side invariants) is the first thing to check.

#### d. Next step

- Add timestamps to the `OCTMUX_DEBUG_SSE` log lines (the watcher and the v2 translator's subagent lines).
- Log the frame's own `sessionID` per SSE payload in `src/app.tsx` (the print at 1153-1158), so child frames can
  be attributed to the child session.
- Re-run the `sleep 30` Actor scenario with a short capture interval (under 1 s), and compare the start/end
  timestamps with the first capture that shows the badge's subagent row.
- If the row is pushed and visible in neither the capture nor the render, check the `changed` emit and
  `StatusLine` subagent-row render.

---

### 2026-05-20--19-30 — Streaming output: disturbing screen refreshes / scroll jump

**Status:** Open — partial workaround applied, core problem remains

#### a. What was reported

When the model streams a response, the screen refreshes visibly on each
arriving chunk instead of the text scrolling upwards smoothly. The effect is
particularly bad once the streamed text grows long enough to push past the top
of the visible terminal area: at that point each repaint causes a noticeable
jump/flash as Ink erases and redraws the entire dynamic area.

The ideal behaviour described by the user: the response text scrolls upward
smoothly — or, as an alternative, in discrete "jump-scroll" steps where each
delivered chunk is written sequentially into the space freed by the jump.

#### b. What was attempted

A 50 ms debounce timer (`flushTimerRef` in `src/app.tsx`) was added to batch
`setStreamBuf` calls. Instead of one React re-render per SSE chunk (~20-50
repaints/sec), state is updated at most once per 50 ms (~20 repaints/sec).

**Result:** The debounce reduces flicker for short responses that fit within
the visible terminal height. It does not fix the jump when the streamed text
grows past the terminal height, because the root cause is architectural: Ink
re-renders by erasing and redrawing the entire dynamic area below `<Static>`
on every state change. When that area contains several screenfuls of text,
each repaint forces a large erase+redraw regardless of how often it fires.

#### c. Suggestions for a more comprehensive fix

**Approach 1 — Line-buffered Static commits (recommended, Ink-native)**

Commit each complete line of streaming text to `<Static>` immediately as it
arrives, keeping only the current partial line (text after the last `\n`) in
dynamic React state.

```
streamBufRef.current += ev.text;
const nlIdx = streamBufRef.current.lastIndexOf('\n');
if (nlIdx >= 0) {
  const completeLines = streamBufRef.current.slice(0, nlIdx);   // commit
  streamBufRef.current = streamBufRef.current.slice(nlIdx + 1); // keep tail
  setStreamHistory(h => [...h, ...completeLines.split('\n')]);  // → <Static>
}
setStreamBuf(streamBufRef.current);   // only the partial tail re-renders
```

Static items are written exactly once and never touched again; the terminal
cursor just advances past them. Only the last partial line (≤1 terminal row)
lives in dynamic state and re-renders per debounce tick. Response length has
no effect on repaint cost. This is fully Ink-native, requires no ANSI
cursor management, and is compatible with the future `StreamItem` typed union
(swap `string` entries for typed objects).

Complication: on `session-idle`, flush any remaining tail in `streamBufRef`
to Static as a final entry, then clear both `streamHistory` and `streamBuf`.
The `<Static>` stream-history entries must be distinguished from committed
conversation-history entries so they can be reset between turns (Static itself
cannot be cleared — use a generation counter or a separate Static list).

**Approach 2 — Direct stdout writes for streaming, Ink for the prompt area only**

Pause Ink's repaint cycle, write streaming chunks directly via
`process.stdout.write()`, then resume Ink. Streaming text uses the terminal's
own scroll mechanism — no React involvement. Ink only manages the fixed bottom
area (prompt, rules, status line).

Implementation sketch:
- Save/restore Ink's bottom area with `\x1b[s` / `\x1b[u` (ANSI save/restore
  cursor) or by using a fixed scroll region (`\x1b[1;<N>r`) where N = terminal
  rows minus prompt height.
- On each text-delta, write the chunk to stdout directly; the terminal scrolls
  naturally.
- On session-idle, the streamed content is already on screen; add it to
  `<Static>` history by faking a history entry that matches what was printed
  (or simply leave it in the scrollback — it's already there).

Risk: Ink and direct stdout writes can conflict if both try to position the
cursor concurrently. Requires careful synchronisation. More fragile than
Approach 1 but produces truly native scrolling.

**Approach 3 — Scroll region (ANSI `\x1b[r`)**

Set a terminal scrolling region that covers all rows except the fixed prompt
area at the bottom (`\x1b[1;<N>r`). Write streaming content normally via
stdout; it scrolls within the region. The prompt area below is outside the
region and never scrolls.

This is essentially what full-screen terminal applications (vim, htop, tmux
itself) do. It requires the prompt area height to be known at startup and
updated on terminal resize. Ink would manage only the static/dynamic UI
elements within the scroll region, not the prompt rows.

**Recommended path for the next session:**

Implement Approach 1 first — it is the safest change (pure React/Ink, no ANSI
cursor management) and will eliminate the scroll-jump for virtually all real
responses. Approach 2 or 3 can follow if smoother native scrolling is desired.
The `StreamItem` typed union (planned for Stage 4/5) should be designed to
work with the line-buffered Static model from the start.
