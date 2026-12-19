import { EventEmitter } from "node:events";
import { Marked } from "marked";
import { markedTerminal } from "marked-terminal";
import chalk from "chalk";
import Table from "cli-table3";
import stringWidth from "string-width";
import { computeColWidths, wrapCell, naturalWidths } from "./table-layout.ts";
import type { Block, Role } from "../blocks.ts";
import { formatBlock, formatExitMarker, formatLine } from "../blocks.ts";
import { Visibility } from "./visibility.ts";
import type { Renderer, CommittedLine } from "./types.ts";
import { OUTPUT_KEY, OUTPUT_KEYS } from "./output-keys.ts";

// Stage 10.2 — Markdown engine integration.
//
// API notes verified against marked@17 (token shape stable v15→v18) + marked-terminal@7.3.0:
//   - `marked.parse(text)` and `Marked#parse(text)` are SYNCHRONOUS by default
//     in v15+ (no need to pass `{ async: false }`). They return a `string`.
//   - `markedTerminal` is a NAMED export (factory) — `import { markedTerminal }`.
//     The default export is the underlying `Renderer` class.
//   - `markedTerminal({...})` does NOT take a `width` option that affects
//     output unless `reflowText: true`; we use `reflowText: false`, so the
//     `width` field on `BlockBufferRenderer` is informational only (the
//     `ActiveBlock` Ink component handles wrapping via Box's width prop).
//   - We use a per-instance `Marked` (not the global singleton) so that the
//     extension config doesn't leak across renderers or affect the test file's
//     own marked usage.
//
// chalk-fallback heuristic (constructor-time, defensive — there is no
// `--no-block-render` escape hatch on this branch):
//   if `FORCE_COLOR` env unset AND `process.stdout.isTTY === false`, log a
//   one-time warning and set `chalk.level = 0` (no-color path). marked-terminal
//   still renders structurally; chalk-applied styles emit no escape codes.

let _chalkFallbackWarned = false;

function _setupChalkLevel(): void {
  const forceColor = process.env.FORCE_COLOR;
  const isTTY = process.stdout.isTTY === true;
  if (!forceColor && !isTTY) {
    if (!_chalkFallbackWarned) {
      _chalkFallbackWarned = true;
      process.stderr.write(
        "octmux: chalk auto-detected no TTY; falling back to no-color markdown render (text-only, no styling). To force colors, set FORCE_COLOR=1.\n"
      );
    }
    chalk.level = 0;
  } else {
    chalk.level = 3;
  }
}

// Stage 15.18 — marked-terminal replaces each `:` inside inline code with this
// placeholder (marked-terminal index.js:15-16, :283-289) and undoes it only in its
// paragraph and table-body transforms. octmux's table override calls
// parser.parseInline directly, so the placeholder would leak into table cells.
const COLON_REPLACER = "*#COLON|*";

function undoColon(s: string): string {
  return s.split(COLON_REPLACER).join(":");
}

function _makeMarkedInstance(getWidth: () => number): Marked {
  const m = new Marked();
  // NB: chalk.level MUST be set BEFORE markedTerminal({...}) is called.
  // markedTerminal captures chalk-styled functions at construction time;
  // setting chalk.level later has no effect on already-constructed styles.
  m.use(markedTerminal({
    heading: chalk.cyan.bold,
    firstHeading: chalk.cyan.bold,
    codespan: chalk.rgb(147, 161, 199),
    code: chalk.reset,
    listitem: chalk.reset,
    blockquote: chalk.gray.italic,
    hr: chalk.dim,
    link: chalk.reset,
    href: chalk.blue.underline,
    strong: chalk.bold,
    em: chalk.italic,
    del: chalk.strikethrough,
    reflowText: false,
    tab: 2,
    unescape: true,
    emoji: true,
  }) as any);
  // Stage 10.8.3 — marked-terminal@7.3.0 bug: Renderer.prototype.text (line 84-89
  // of marked-terminal's source) returns token.text (the raw source, containing
  // literal `**`) instead of calling parser.parseInline(token.tokens) when the
  // token carries sub-tokens. For tight list items, marked emits text-typed tokens
  // with inline sub-tokens; for loose lists, it promotes them to paragraph tokens
  // which DO call parseInline. This override re-routes the text token through
  // parseInline when sub-tokens are present, fixing bold (and any other inline
  // marker) inside tight list items without affecting any other renderer path.
  // Override MUST come AFTER markedTerminal use-call (markedTerminal is registered
  // first; this override shadows its text renderer).
  m.use({
    renderer: {
      text(token: any) {
        if (token && typeof token === "object" && "tokens" in token && token.tokens) {
          return (this as any).parser.parseInline(token.tokens);
        }
        return typeof token === "object" ? token.text : token;
      },
      table(token: any) {
        if (!token || !Array.isArray(token.header) || !Array.isArray(token.rows)) return false;
        const N = token.header.length;
        if (N === 0) return false;
        const parser = (this as any).parser;
        if (!parser || typeof parser.parseInline !== "function") {
          return "[ table parse error ]\n\n";
        }
        const parseCell = (cell: any): string => {
          try {
            const result = parser.parseInline(cell.tokens ?? []);
            return undoColon(typeof result === "string" ? result : String(result ?? ""));
          } catch (e) {
            return undoColon(typeof cell.text === "string" ? cell.text : String(cell.text ?? ""));
          }
        };
        const natural = naturalWidths(token.header, token.rows, parseCell);
        const colWidths = computeColWidths(natural, getWidth());
        const wrappedHead = token.header.map((c: any, i: number) => wrapCell(parseCell(c), colWidths[i] - 2));
        const table = new (Table as any)({ head: wrappedHead, colWidths, wordWrap: false });
        for (const row of token.rows) {
          table.push(row.map((c: any, i: number) => wrapCell(parseCell(c), colWidths[i] - 2)));
        }
        return table.toString() + "\n\n";
      },
    },
  } as any);
  return m;
}

export class BlockBufferRenderer extends EventEmitter implements Renderer {
  readonly kind = "block-buffer" as const;
  readonly visibility: Visibility;

  private _committed: CommittedLine[] = [];
  private _nextId = 0;
  private _openBlocks = new Map<string, Role>();
  private _activeTextPartID: string | null = null;
  private _activeTextBuf = "";
  private _activeBlockAnsi = "";
  private _activeBlockRole: Role | null = null;
  private _nonTextTail: { role: Role; text: string } | null = null;
  // Stage 15.2 F-b — per-block partial-line tail for NON-TEXT roles (summary,
  // thinking, tool-result, ...). Keyed by partID so interleaved non-text blocks
  // (parallel tool results, reasoning overlapping other output) each keep their
  // own partial line. Holds only the text after the last "\n" seen for that
  // block: complete lines are committed as they arrive, and the held partial is
  // committed as one final line when the block closes (endBlock, retagBlock,
  // dispose). Text-role blocks never use this map.
  private _nonTextTails = new Map<string, { role: Role; text: string }>();
  private _width = 80;
  private _outputEnabled = new Map<string, boolean>();
  private _marked: Marked;
  // Stage 10.4 — 100 ms trailing-edge debounce for text-role intra-line bursts.
  // Newlines flush immediately (operators see new lines as they complete); the
  // trailing-edge timer covers intra-line burst storms without over-rendering.
  // Non-text roles are unchanged (per-line streaming is already fast).
  // C1.4 invariant: every lifecycle method that may commit (endBlock text,
  // commitTurnEnd, commitUserInput, commitSystemMessage, commitError, clearAll,
  // dispose) pre-flushes this timer + re-renders synchronously so the SAME
  // `_activeBlockAnsi` that `_commitActiveText()` splits is the latest live ANSI.
  private _textDebounce: ReturnType<typeof setTimeout> | null = null;

  // Stage 10.7 — render throttle clock. Tracks the wall-clock time of the
  // most-recent immediate render (flush-on-\n branch) AND the trailing-edge
  // timer body so the two share one rate-limit budget. Bounds the immediate
  // render path to ~12 Hz max during high-rate token streams (model-generated
  // markdown), preventing the bursty visual cadence the unthrottled path
  // produced. Low-rate streams (tool output) are unaffected — the elapsed
  // gap between consecutive \n-bearing deltas exceeds the throttle window.
  private _lastEmitMs: number = 0;

  // Stage 10.6 — memoised active-block wrapper.
  // getActiveBlock() is called by React's useSyncExternalStore twice per
  // reconciler cycle for identity comparison (Object.is). Returning a new
  // `{role, text}` literal on every call makes Object.is return false on
  // every cycle, triggering an unconditional forceStoreRerender storm that
  // saturates NESTED_PASSIVE_UPDATE_LIMIT, flickers the screen, and
  // starves libuv stdin — making Ctrl-C undeliverable.
  //
  // Fix: cache the wrapper. JS strings are immutable; `+=` always creates a
  // new string reference, so `_activeTextBuf` identity change is the correct
  // cache-invalidation key. When the buf reference hasn't changed, return the
  // same wrapper object — Object.is(A, A) === true → no storm.
  //
  // The `_activeTextPartID === null` early-return at the top of getActiveBlock()
  // already nulls out the active block on every lifecycle path
  // (_commitActiveText, endBlock, commitTurnEnd, commitUserInput,
  // commitSystemMessage, commitError, clearAll, dispose) — no per-method
  // cache-null logic is needed.
  private _activeBlockCache: { role: Role; text: string } | null = null;
  // The _activeTextBuf value that was current when _activeBlockCache was built.
  // String identity (===) is the invalidation key.
  private _activeBlockCacheBuf: string | null = null;

  // Stage 10.8 — per-message demarcation. Tracks the messageID of the most recently
  // opened text block. When a new text block opens with a different messageID, one
  // blank CommittedLine (" ") is injected before the block starts, producing a visible
  // blank-line separator between consecutive assistant messages in the scrollback.
  // Reset in clearAll() and dispose() for session-switch hygiene.
  private _lastTextMessageID: string | null = null;

  constructor(visibility: Visibility) {
    super();
    this.visibility = visibility;
    for (const key of OUTPUT_KEYS) {
      this._outputEnabled.set(key, true);
    }
    // C1.4 prerequisite: chalk.level must be pinned BEFORE _makeMarkedInstance
    // so the captured chalk-styled functions in markedTerminal use the right level.
    _setupChalkLevel();
    this._marked = _makeMarkedInstance(() => this._width);
  }

  private _renderActiveTextAnsi(): string {
    if (!this._activeBlockRole) return "";
    // Text role: render the FULL multi-line buffer through marked + marked-terminal.
    // C1.4: the SAME `_activeBlockAnsi` string is then split on \n at commit time;
    // we do NOT re-render at endBlock. This makes the live and commit paths
    // byte-equal by construction.
    if (this._activeBlockRole === "text") {
      const out = this._marked.parse(this._activeTextBuf) as string;
      // marked-terminal output typically has trailing newline(s) (one per block).
      // Strip them so the committed-line split doesn't produce spurious empty
      // trailing lines. This applies uniformly to live and commit paths
      // (the C1.4 invariant test's "commit path" reconstruction must also strip).
      return out.replace(/\n+$/, "");
    }
    // C1.5 fence: non-text roles continue to use per-line formatLine.
    const lines = this._activeTextBuf.split("\n");
    return lines.map(line => formatLine(this._activeBlockRole!, line, false)).join("\n");
  }

  /**
   * Debug helper — writes msg to stderr when OCTMUX_DEBUG_RENDER=1 is set.
   * All debug instrumentation in this class routes through here so the env
   * check is done exactly once rather than inlined at every callsite.
   * WP-C relies on this trace being available; do NOT delete.
   */
  private _dbg(msg: string): void {
    if (process.env.OCTMUX_DEBUG_RENDER === "1") {
      process.stderr.write(msg);
    }
  }

  beginBlock(partID: string, role: Role, meta?: Block["meta"]): void {
    if (!this.visibility.isVisible(role)) return;
    const _outKey = OUTPUT_KEY[role];
    if (_outKey && !this.isOutputEnabled(_outKey)) return;
    this._openBlocks.set(partID, role);

    // Block transition: if we're entering a new text block while another is open,
    // auto-flush the prior text block as a side-effect (defensive).
    if (this._activeTextPartID !== null && this._activeTextPartID !== partID && role === "text") {
      // Stage 10.4: pre-flush debounce so the prior block's commit uses its
      // latest live ANSI.
      this._flushDebounce();
      this._commitActiveText();
    }

    // Stage 15.2 D-B: a text block starting while a reasoning block still holds an unfinished line (v2 overlap,
    // src/backend/v2-events.ts startStreamPart: reasoning.ended can follow text.started). Commit that held line now,
    // so it lands before this message's timestamp separator and before its answer, not after them. Only the thinking
    // role is flushed here. v1 closes its thinking block before text starts (src/events.ts), so v1 never holds one at
    // this point and this call changes nothing for v1.
    if (role === "text") this._flushHeldNonTextTails(heldRole => heldRole === "thinking");

    // Stage 10.8 — inter-message blank line for text role.
    // OCTMUX_DEBUG_RENDER=1 instrumentation: prints to stderr at every text-role
    // beginBlock — distinguishes Hypothesis A (messageID undefined at runtime →
    // GUARD-FAILED) from Hypothesis B (inject fires but Ink does not render it).
    if (role === "text" && meta?.messageID != null) {
      const willInject = this._lastTextMessageID !== null && this._lastTextMessageID !== meta.messageID;
      this._dbg(`[octmux-render] beginBlock TEXT  partID=${partID}  messageID=${meta.messageID}  _lastTextMessageID=${this._lastTextMessageID}  willInject=${willInject}\n`);
      if (this._lastTextMessageID !== null && this._lastTextMessageID !== meta.messageID) {
        // Stage 10.8.1: inject a 3-line demarcation block — empty line,
        // a dim "YYYY-MM-DD HH:MM" timestamp, empty line — pushed as ONE
        // array-replace so the surrounding empty rows are part of the
        // same batch (within-message batches with `ansi: ""` rows render
        // correctly via the Static empty-line workaround at app.tsx:1285;
        // standalone single-item " " appends do not — see commits 3127a51
        // and ff4d006). The dim ANSI (\x1b[2m ... \x1b[22m) matches the
        // marked-terminal `hr` style for an unobtrusive grey-out look.
        const d = new Date();
        const pad = (n: number) => String(n).padStart(2, "0");
        const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        const dimTs = `\x1b[2m[${ts}]\x1b[22m`;
        this._committed = [...this._committed,
          { id: this._nextId++, role: "text", ansi: "" },
          { id: this._nextId++, role: "text", ansi: dimTs },
          { id: this._nextId++, role: "text", ansi: "" },
        ];
        this.emit("changed");
        this._dbg(`[octmux-render]   → INJECT FIRED. committed.length now ${this._committed.length}\n`);
      }
      this._lastTextMessageID = meta.messageID;
    } else if (role === "text") {
      this._dbg(`[octmux-render] beginBlock TEXT  partID=${partID}  meta=${JSON.stringify(meta)}  messageID-GUARD-FAILED (meta?.messageID was null/undef)\n`);
    }
  }

  appendToBlock(partID: string, text: string): void {
    const role = this._openBlocks.get(partID);
    if (!role) return;

    if (!this.visibility.isVisible(role)) {
      this.visibility.increment(role);
      return;
    }

    const _outKey = OUTPUT_KEY[role];
    if (_outKey && !this.isOutputEnabled(_outKey)) return;

    if (role === "text") {
      // Stage 10.4 — debounce + flush-on-\n. Clear any pending trailing-edge
      // timer (a fresh delta resets the 100 ms window).
      if (this._textDebounce !== null) {
        clearTimeout(this._textDebounce);
        this._textDebounce = null;
      }
      // First delta of a new text block
      if (this._activeTextPartID === null) {
        this._activeTextPartID = partID;
        this._activeBlockRole = role;
      }
      // Append to the FULL buffer — do NOT split or commit during appendToBlock
      this._activeTextBuf += text;
      // Per-delta render trace — fires only when OCTMUX_DEBUG_RENDER=1.
      // renderedLines reflects _activeBlockAnsi as of the last flush (may lag ≤1 throttle
      // tick); buf is the NEW buffer length after this delta. The string is built only
      // when the flag is on (direct guard — this is the hot path; do not route via _dbg).
      if (process.env.OCTMUX_DEBUG_RENDER === "1") {
        const renderedLines = this._activeBlockAnsi.split("\n").length;
        process.stderr.write(
          `[octmux-render] delta part=${partID} len=${text.length} buf=${this._activeTextBuf.length} lines=${renderedLines} committed=${this._committed.length}\n`,
        );
      }
      // Flush-on-\n: if this delta completes one or more lines, render + emit
      // so operators see new lines as soon as they complete (C1.8 + UX
      // requirement). Intra-line bursts (no \n in delta) skip this and rely
      // on the trailing-edge timer below.
      //
      // Stage 10.7 — throttle. The unthrottled immediate path produced a
      // bursty visual cadence on high-rate token streams (model-generated
      // markdown): every \n-bearing delta drove a full-buffer re-parse +
      // emit, often dozens per second. Skip the immediate render when the
      // previous one fired < 80 ms ago — the trailing-edge timer is the
      // safety net and will fire 100 ms after the last delta regardless.
      // Low-rate streams (tool output) skip the throttle in practice
      // because the inter-delta gap exceeds 80 ms.
      if (text.includes("\n")) {
        const now = Date.now();
        if (now - this._lastEmitMs >= 80) {
          this._activeBlockAnsi = this._renderActiveTextAnsi();
          this._lastEmitMs = now;
          this.emit("changed");
        }
      }
      // Always schedule a trailing-edge timer — handles the burst case AND
      // catches the final intra-line tail when the operator stops typing /
      // the stream stops mid-line. The timer fires at most once per 100 ms
      // because the next delta clears it.
      this._textDebounce = setTimeout(() => {
        this._textDebounce = null;
        // Defensive: only render if the active text block still exists.
        // Lifecycle methods always pre-flush + clear the timer before
        // resetting state, so this should always be true when the timer
        // fires — but guard anyway in case of an unexpected ordering.
        if (this._activeBlockRole === null) return;
        this._activeBlockAnsi = this._renderActiveTextAnsi();
        // Stage 10.7: share the throttle clock with the immediate path.
        this._lastEmitMs = Date.now();
        this.emit("changed");
      }, 100);
    } else {
      // Non-text roles: line-streaming with a per-block partial-line tail.
      // Stage 15.2 F-b: prepend the partial line this block already holds, so a
      // line split across deltas (e.g. "## Go" + "al\n") is committed once, whole,
      // with a single role prefix. Only complete lines (ending in "\n") are
      // committed here; the trailing partial is held until the block closes.
      let buf = (this._nonTextTails.get(partID)?.text ?? "") + text;
      let nl = buf.indexOf("\n");
      const newLines: CommittedLine[] = [];
      while (nl !== -1) {
        newLines.push({ id: this._nextId++, role, ansi: formatLine(role, buf.slice(0, nl), false) });
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
      }
      // `buf` is now the partial line (no "\n"). Hold it for this block only.
      const tail = buf ? { role, text: buf } : null;
      if (tail) this._nonTextTails.set(partID, tail);
      else this._nonTextTails.delete(partID);
      this._nonTextTail = tail;
      if (newLines.length > 0) this._committed = [...this._committed, ...newLines];
      this.emit("changed");
    }
  }

  endBlock(partID: string, _status?: "ok" | "error", exitCode?: number): void {
    const role = this._openBlocks.get(partID);
    const _outKey = role ? OUTPUT_KEY[role] : undefined;
    if (_outKey && !this.isOutputEnabled(_outKey)) {
      // Gate off: discard any held partial line so a hidden role never commits.
      this._nonTextTails.delete(partID);
      this._openBlocks.delete(partID);
      return;
    }
    if (role && this.visibility.isVisible(role) && this._activeTextPartID === partID) {
      // Stage 10.4: pre-flush any pending debounce so `_activeBlockAnsi` is the
      // latest live render before _commitActiveText splits it. C1.4 invariant
      // is preserved: the commit uses the SAME (now-current) live ANSI; no
      // re-render at commit time.
      this._flushDebounce();
      this._commitActiveText();
    }
    // Stage 15.2 F-b: commit this block's held partial line (non-text roles). Runs after
    // the active-text commit and before the exit marker, so the marker follows the tail.
    // Visibility-gated: a hidden role never holds a tail, so nothing is committed for it.
    this._closeNonTextTail(partID, role !== undefined && this.visibility.isVisible(role));
    // Stage 15.2 (C2.6b): a non-zero shell exit shows a marker line after the tool block. It is added after
    // any active-text commit above, so it follows the block's own content.
    if (role && exitCode !== undefined && this.visibility.isVisible(role)) {
      this._committed = [...this._committed, { id: this._nextId++, role, ansi: formatExitMarker(exitCode) }];
    }
    this._openBlocks.delete(partID);
    this.emit("changed");
  }

  commitTurnEnd(): void {
    // Stage 10.4: pre-flush debounce + flush active text block.
    this._flushDebounce();
    // Stage 15.2 D-B: commit every held non-text partial line before the separator. A v2 turn can end (session-idle)
    // before the block-end of a reasoning block that still holds a line. turnEnd (src/backend/v2-events.ts) emits
    // session-idle before those block-ends, so without this flush the line would land after the separator.
    this._flushHeldNonTextTails(() => true);
    if (this._activeTextPartID !== null) {
      this._commitActiveText();
    }
    this._activeTextPartID = null;
    this._activeBlockRole = null;
    this._activeTextBuf = "";
    this._activeBlockAnsi = "";
    this._committed = [...this._committed,
      { id: this._nextId++, role: "text", ansi: " " },
      { id: this._nextId++, role: "text", ansi: " " },
    ];
    this.emit("changed");
  }

  commitCompactionDivider(auto: boolean): void {
    // Stage 10.8.4 — Push a compaction divider + spacer line.
    // BBR-specific defensive pre-flush: if a text block is active with pending
    // debounce, flush it first so the divider appears after the block's final
    // content (matching StdoutRenderer behavior, which has no debounce timer).
    this._flushDebounce();
    if (this._activeTextPartID !== null) {
      this._commitActiveText();
    }
    // EXACT divider format match to StdoutRenderer:112-114 for cross-renderer consistency.
    const dividerText = "── compaction" + (auto ? " (auto)" : "") + " ──";
    this._committed = [...this._committed,
      { id: this._nextId++, role: "text", ansi: "\x1b[2m" + dividerText + "\x1b[0m" },
      { id: this._nextId++, role: "text", ansi: formatLine("text", " ", true) },
    ];
    this.emit("changed");
  }

  retagBlock(partID: string, newRole: Role): void {
    // Stage 10.8.4 — Reassign a block's role. Used during compaction to change
    // a part's role (e.g., text → summary).
    if (!this._openBlocks.has(partID)) return; // no-op if not in map
    // Stage 15.2 F-b: a held partial line belongs to the OLD role's rendering, so commit it
    // under the old role before the role changes. Later deltas start a fresh tail under newRole.
    this._closeNonTextTail(partID, true);
    this._openBlocks.set(partID, newRole);
    // If the retagged block is the active text part, update its role and
    // invalidate the memoised wrapper so the next getActiveBlock() call
    // returns a fresh object with the new role.
    if (this._activeTextPartID === partID) {
      this._activeBlockRole = newRole;
      // Invalidate memoised cache to force getActiveBlock() to rebuild
      this._activeBlockCache = null;
      this._activeBlockCacheBuf = null;
      // Re-render the active ANSI with the new role (affects non-text roles
      // which use formatLine; text role would still use marked + marked-terminal).
      this._activeBlockAnsi = this._renderActiveTextAnsi();
      // For non-text roles, construct _nonTextTail so getActiveBlock() returns it.
      // (Text role will use the cache above; non-text needs _nonTextTail populated.)
      if (newRole !== "text") {
        this._nonTextTail = { role: newRole, text: this._activeTextBuf };
      }
    }
    this.emit("changed");
    // Note: block-retag is currently always emitted with newRole "summary" for
    // an active text part during compaction. Non-text-active retag is out of
    // scope and may leave `_nonTextTail.role` stale.
  }

  commitUserInput(text: string): void {
    // Stage 10.4: pre-flush debounce + flush active text block.
    this._flushDebounce();
    if (this._activeTextPartID !== null) {
      this._commitActiveText();
    }
    const userLines = formatBlock({ id: "user", role: "user", text }).split("\n");
    const userCommitted: CommittedLine[] = userLines.map((ansi) => ({
      id: this._nextId++,
      role: "user",
      ansi,
    }));
    this._committed = [...this._committed, ...userCommitted,
      { id: this._nextId++, role: "text", ansi: " " },
      { id: this._nextId++, role: "text", ansi: " " },
    ];
    this.emit("changed");
  }

  commitSystemMessage(text: string): void {
    // Stage 10.4: pre-flush debounce + flush active text block.
    this._flushDebounce();
    if (this._activeTextPartID !== null) {
      this._commitActiveText();
    }
    this._committed = [...this._committed,
      { id: this._nextId++, role: "text", ansi: `→ ${text}` },
      { id: this._nextId++, role: "text", ansi: " " },
      { id: this._nextId++, role: "text", ansi: " " },
    ];
    this.emit("changed");
  }

  commitError(message: string): void {
    // Stage 10.4: pre-flush debounce + flush active text block.
    this._flushDebounce();
    if (this._activeTextPartID !== null) {
      this._commitActiveText();
    }
    this._activeTextPartID = null;
    this._activeBlockRole = null;
    this._activeTextBuf = "";
    this._activeBlockAnsi = "";
    const errorLines = formatBlock({ id: "error", role: "error", text: message }).split("\n");
    const errorCommitted: CommittedLine[] = errorLines.map((ansi) => ({
      id: this._nextId++,
      role: "error",
      ansi,
    }));
    this._committed = [...this._committed, ...errorCommitted];
    this.emit("changed");
  }

  // Stage 10.4 — debounce pre-flush. Called from every lifecycle method that
  // may commit, clear, or dispose the active text block. Cancels any pending
  // trailing-edge timer and synchronously updates `_activeBlockAnsi` to reflect
  // the latest `_activeTextBuf`. This is the load-bearing piece for the C1.4
  // invariant: the SAME `_activeBlockAnsi` that `_commitActiveText()` splits is
  // the latest live ANSI, guaranteed byte-equal-by-construction to what an
  // immediate full re-render would produce.
  private _flushDebounce(): void {
    if (this._textDebounce !== null) {
      clearTimeout(this._textDebounce);
      this._textDebounce = null;
      // Re-render synchronously so `_activeBlockAnsi` is up-to-date.
      // Guard: only render if there is still an active text block (defensive).
      if (this._activeBlockRole !== null) {
        this._activeBlockAnsi = this._renderActiveTextAnsi();
      }
    }
  }

  /**
   * Stage 15.2 F-b — close out one block's held non-text partial line.
   * `commit` = true commits the partial as one final line under the role it was
   * streamed with; false discards it (gate off). No-op when the block holds no tail.
   */
  private _closeNonTextTail(partID: string, commit: boolean): void {
    const tail = this._nonTextTails.get(partID);
    if (!tail) return;
    this._nonTextTails.delete(partID);
    if (this._nonTextTail === tail) this._nonTextTail = null;
    if (!commit) return;
    this._committed = [...this._committed,
      { id: this._nextId++, role: tail.role, ansi: formatLine(tail.role, tail.text, false) },
    ];
  }

  /**
   * Stage 15.2 D-B — commit the held partial lines whose role satisfies `match`, without closing their blocks.
   * A block still open keeps streaming: its next partial line becomes a new tail, committed at its own endBlock.
   * The visibility and gate rules are those of endBlock: a tail whose role is hidden or gated off is discarded,
   * never committed (see `_closeNonTextTail`).
   *
   * @param match Selects the held tails to commit, by the role they were streamed with.
   */
  private _flushHeldNonTextTails(match: (role: Role) => boolean): void {
    let flushed = false;
    // Snapshot the entries first: `_closeNonTextTail` deletes from the map while we walk it.
    for (const [partID, tail] of [...this._nonTextTails.entries()]) {
      if (!match(tail.role)) continue;
      const outKey = OUTPUT_KEY[tail.role];
      const commit = this.visibility.isVisible(tail.role) && (outKey === undefined || this.isOutputEnabled(outKey));
      this._closeNonTextTail(partID, commit);
      flushed = true;
    }
    if (flushed) this.emit("changed");
  }

  private _commitActiveText(): void {
    if (this._activeTextPartID === null || this._activeBlockRole === null) return;
    // Array-replace (not in-place push) so getCommitted() returns a new reference,
    // reliably signalling <Static> to pick up the new lines without depending on a
    // sibling store (activeBlock) changing on the same tick. Matches the pattern
    // already used in commitTurnEnd / commitUserInput / commitSystemMessage / commitError.
    const newLines = this._activeBlockAnsi.split("\n").map(line => ({
      id: this._nextId++,
      role: this._activeBlockRole!,
      ansi: line,
    }));
    this._committed = [...this._committed, ...newLines];
    // Reset active state
    this._activeTextBuf = "";
    this._activeBlockAnsi = "";
    this._activeBlockRole = null;
    this._activeTextPartID = null;
    this.emit("changed");
  }

  clearAll(): void {
    // Stage 10.4: pre-flush debounce so no stale timer fires after clearAll.
    this._flushDebounce();
    if (this._activeTextPartID !== null) {
      this._commitActiveText();
    }
    this._committed = [];
    this._activeTextPartID = null;
    this._activeBlockRole = null;
    this._activeTextBuf = "";
    this._activeBlockAnsi = "";
    this._nonTextTail = null;
    // Stage 15.2 F-b: drop held partial lines. Committed lines were just wiped above, so
    // there is nothing left for a flushed tail to appear next to.
    this._nonTextTails.clear();
    this._openBlocks.clear();
    this._lastTextMessageID = null;
    this.emit("changed");
  }

  async dispose(): Promise<void> {
     // Stage 10.4: pre-flush debounce + flush active text block. No stale
     // timer should fire after dispose.
     this._flushDebounce();
     if (this._activeTextPartID !== null) {
       this._commitActiveText();
     }
     // Stage 15.2 F-b: commit every held non-text partial line (dispose abandons open blocks).
     for (const partID of [...this._nonTextTails.keys()]) {
       this._closeNonTextTail(partID, true);
     }
     this._lastTextMessageID = null;
     return Promise.resolve();
   }

  rename(_newLabel: string): void { /* no-op for block-buffer backend */ }

  isOutputEnabled(key: string): boolean { return this._outputEnabled.get(key) ?? true; }

  setOutputEnabled(key: string, on: boolean): void { this._outputEnabled.set(key, on); }

  getCommitted(): CommittedLine[] { return this._committed; }
  getActiveBlock(): { role: Role; text: string } | null {
    // Early-return null covers every lifecycle path that clears the active
    // block (_commitActiveText, endBlock, commitTurnEnd, commitUserInput,
    // commitSystemMessage, commitError, clearAll, dispose).
    if (this._activeTextPartID === null) return null;

    if (this._activeBlockRole === "text") {
      // Memoisation: return the cached wrapper when the buffer string reference
      // hasn't changed. JS strings are immutable — `+=` always produces a new
      // string, so reference equality is a safe and cheap invalidation key.
      // This prevents React's useSyncExternalStore from seeing a new object
      // on every call and firing forceStoreRerender unconditionally (the
      // streaming-freeze root cause fixed in Stage 10.6).
      if (
        this._activeBlockCache !== null &&
        this._activeBlockCacheBuf === this._activeTextBuf
      ) {
        return this._activeBlockCache;
      }
      this._activeBlockCache = { role: this._activeBlockRole, text: this._activeTextBuf };
      this._activeBlockCacheBuf = this._activeTextBuf;
      return this._activeBlockCache;
    }

    // Non-text roles: _nonTextTail is already an instance-level object that is
    // only reassigned during appendToBlock, so two consecutive snapshot reads
    // return the same reference — no memoisation needed here.
    return this._nonTextTail ?? null;
  }
  getActiveBlockAnsi(): string {
    if (this._activeTextPartID === null || this._activeBlockRole === null) return "";
    // For text role, return the live-rendered ANSI. Stage 10.7 — force-flush
    // any pending debounce timer here so the returned value is ALWAYS
    // synchronised with `_activeTextBuf`, regardless of whether the throttle
    // (immediate path) or the trailing-edge timer last won. `_flushDebounce`
    // is a no-op when no timer is pending, so the React useSyncExternalStore
    // hot path (called on every `changed` emit) is unchanged in steady state
    // — the lazy render only fires when a throttle-skipped delta is the
    // newest state. Preserves C1.4 (live == commit-path render) as a
    // call-time invariant rather than an asymptotic one.
    if (this._activeBlockRole === "text") {
      this._flushDebounce();
      return this._activeBlockAnsi;
    }
    // For non-text roles, render the partial tail
    if (this._nonTextTail) {
      return formatLine(this._nonTextTail.role, this._nonTextTail.text, false);
    }
    return "";
  }
  setWidth(width: number): void {
    if (this._width === width) return;
    this._width = width;
    if (this._activeBlockRole === "text") {
      this._activeBlockAnsi = this._renderActiveTextAnsi();
      this.emit("changed");
    }
  }
}
