import { EventEmitter } from "node:events";
import { basename } from "node:path";

// ---------------------------------------------------------------------------
// Image attachment registry entry (Stage 15.20). A chip `[Image #N] (/path)`
// is plain prompt text; this side record is what gets sent on submit.
// ---------------------------------------------------------------------------

export type ImageAttachment = {
  readonly num: number;     // 1-based chip number, restarts per prompt
  readonly path: string;    // absolute, resolved path
  readonly mime: string;
  readonly name: string;    // basename of path
};

// ---------------------------------------------------------------------------
// Block-aware line model: discriminated-union Line type
// ---------------------------------------------------------------------------

export type PastedBlock = {
  readonly kind: "block";
  readonly id: string;            // stable id, monotonic counter at paste time
  readonly content: string;       // exact bytes received from paste-filter
  readonly lineCount: number;     // content.split("\n").length
  readonly createdAt: number;
};

export type Line = string | PastedBlock;

export const PASTE_COLLAPSE_LINE_THRESHOLD = 5;   // exported public constant

// Monotonic id generator (module-level counter, no crypto import)
let _blockIdCounter = 0;

export class LineEditor extends EventEmitter {
  // Multi-line buffer. lines[0] is the top line.
  private lines: Line[] = [""];
  private row = 0;    // cursor row
  private col = 0;    // cursor col
  private killRing = "";
  private history: string[] = [];
  private histIdx = -1;
  // Unsaved draft saved when user starts navigating history; restored on return to present.
  // Unsubmitted draft, saved when the user starts navigating history and
  // restored on return to the present. Stored as a Line[] snapshot (not a
  // flattened string) so a collapsed PastedBlock comes back re-collapsed, not
  // expanded. PastedBlock objects are readonly/immutable, so sharing references
  // in the shallow copy is safe. (Submitted command history, by contrast,
  // stores plain expanded strings — see _loadHistory / seedHistory.)
  private _draft: Line[] | null = null;
  private _queueMode = false;
  private _pendingEntry: string | null = null;
  private _viewingPending = false;
  // Image chip registry: chip number -> attachment. Cleared on submit and on
  // clearBuffer(). History recall and drafts carry only text, so a recalled
  // chip finds no registry entry and is submitted as plain text.
  private _attachments = new Map<number, ImageAttachment>();
  private _nextAttachmentNum = 1;

  // -----------------------------------------------------------------------
  // Public read-only accessors (for Renderer)
  // -----------------------------------------------------------------------

  getLines(): Line[] { return [...this.lines]; }
  getRow(): number { return this.row; }
  getCol(): number { return this.col; }

  // -----------------------------------------------------------------------
  // Block helpers (private)
  // -----------------------------------------------------------------------

  private _isBlock(row: number): boolean {
    return typeof this.lines[row] === "object" && this.lines[row] !== null;
  }

  private _currentLine(): string {
    if (this._isBlock(this.row)) return "";
    return this.lines[this.row] as string;
  }

  // -----------------------------------------------------------------------
  // Edit operations (buffer manipulations, made public)
  // -----------------------------------------------------------------------

  // `char` may hold several characters: keys typed faster than one read (or sent
  // as one chunk by tmux / a paste without bracketed-paste mode) arrive as one
  // input string, and yank inserts the whole kill ring. The cursor always moves
  // past everything inserted.
  insert(char: string): void {
    if (this._isBlock(this.row)) {
      // On a block row at col 0: preserve the block, insert a new plain row
      // AFTER the block row with the text; cursor moves to the end of it.
      const newRow = this.row + 1;
      this.lines.splice(newRow, 0, char);
      this.row = newRow;
      this.col = char.length;
      this.emit("changed");
      return;
    }
    const line = this.lines[this.row] as string;
    this.lines[this.row] = line.slice(0, this.col) + char + line.slice(this.col);
    this.col += char.length;
    this.emit("changed");
  }

  insertText(text: string): void {
    if (!text) return;
    const lineCount = text.split("\n").length;

    // Block collapse path: >= threshold lines
    if (lineCount >= PASTE_COLLAPSE_LINE_THRESHOLD) {
      // Check for byte-identical re-paste of an existing block
      let matchIdx = -1;
      for (let i = this.row; i < this.lines.length; i++) {
        const l = this.lines[i];
        if (typeof l === "object" && l.kind === "block" && l.content === text) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx === -1) {
        // No match at/after cursor; search before cursor as fallback
        for (let i = this.row - 1; i >= 0; i--) {
          const l = this.lines[i];
          if (typeof l === "object" && l.kind === "block" && l.content === text) {
            matchIdx = i;
            break;
          }
        }
      }

      if (matchIdx !== -1) {
        // Expand the matching block inline: replace the single block row with
        // the content split into plain string rows.
        const expanded = (this.lines[matchIdx] as PastedBlock).content.split("\n");
        this.lines.splice(matchIdx, 1, ...expanded);
        // Cursor lands on the last new row at end of meaningful content (Fix #6)
        this.row = matchIdx + expanded.length - 1;
        const last = expanded[expanded.length - 1];
        this.col = last.trimEnd().length;
        this._emitChangedAndRedraw();
        return;
      }

      // No match: create a new PastedBlock and insert as a single row at cursor
      const block: PastedBlock = {
        kind: "block",
        id: `b${++_blockIdCounter}`,
        content: text,
        lineCount,
        createdAt: Date.now(),
      };

      // Cursor always lands on the plain row AFTER the block (col 0), so the
      // user can keep typing right after the placeholder and the on-screen
      // cursor matches the typing target (fixes the "cursor on placeholder
      // start" confusion). If there is no natural row after the block, we add
      // an empty one. Backspace from that row still atomically removes the
      // block via the "col 0 of plain row after a block" path.
      const currentRow = this.lines[this.row];
      if (this._isBlock(this.row)) {
        // Current row is already a block; splice the new block after it, then
        // ensure an empty row follows for the cursor to land on.
        this.lines.splice(this.row + 1, 0, block, "");
        this.row = this.row + 2;   // land on the trailing empty row
        this.col = 0;
      } else {
        const line = currentRow as string;
        const before = line.slice(0, this.col);
        const after = line.slice(this.col);
        // Replace current row with: [before?], block, <after-or-empty>.
        // We ALWAYS keep a plain row after the block for the cursor.
        const spliceArgs: Line[] = [];
        if (before.length > 0) spliceArgs.push(before);
        spliceArgs.push(block);
        // Always a trailing plain row: the original `after` (even if empty) so
        // there is somewhere to land. If `after` is empty this is "".
        spliceArgs.push(after);
        this.lines.splice(this.row, 1, ...spliceArgs);
        // Cursor lands on the trailing plain row (last spliced element), col 0.
        this.row = this.row + spliceArgs.length - 1;
        this.col = 0;
      }
      this._emitChangedAndRedraw();
      return;
    }

    // Existing single/multi-line insertion path (lineCount < threshold).
    // If on a block row, preserve the block and splice the text as PLAIN rows
    // after it (sub-threshold text is normal text, never a new block).
    if (this._isBlock(this.row)) {
      const segments = text.split("\n");
      this.lines.splice(this.row + 1, 0, ...segments);
      this.row = this.row + segments.length;
      this.col = segments[segments.length - 1].trimEnd().length;
      this.emit("changed");
      return;
    }
    const segments = text.split("\n");
    const line = this._currentLine();
    const before = line.slice(0, this.col);
    const after = line.slice(this.col);
    if (segments.length === 1) {
      this.lines[this.row] = before + segments[0] + after;
      this.col += segments[0].length;
    } else {
      this.lines[this.row] = before + segments[0];
      const middle = segments.slice(1, -1);
      const last = segments[segments.length - 1];
      this.lines.splice(this.row + 1, 0, ...middle, last + after);
      this.row += segments.length - 1;
      // Fix #6 (Stage 3E.7.1): land cursor at end of meaningful content, not
      // end of trailing whitespace. Buffer content (last + after) is unchanged;
      // only the cursor position is adjusted so it stays visible after pastes
      // that include terminal mouse-select padding.
      this.col = last.trimEnd().length;
    }
    this.emit("changed");
  }

  backspace(): void {
    // Current row is a block: atomic-delete the block
    if (this._isBlock(this.row)) {
      this.lines.splice(this.row, 1);
      if (this.lines.length === 0) this.lines = [""];
      this.row = Math.max(0, this.row - 1);
      this.col = this._isBlock(this.row) ? 0 : (this.lines[this.row] as string).length;
      this.emit("changed");
      return;
    }

    if (this.col > 0) {
      // Standard single-char delete within a plain row
      const line = this.lines[this.row] as string;
      this.lines[this.row] = line.slice(0, this.col - 1) + line.slice(this.col);
      this.col--;
      this.emit("changed");
    } else if (this.row > 0) {
      const prevIsBlock = this._isBlock(this.row - 1);
      if (prevIsBlock) {
        // Atomic-delete the block row above; do NOT merge
        this.lines.splice(this.row - 1, 1);
        this.row--;
        this.col = 0;
        // Ensure at least one row remains
        if (this.lines.length === 0) this.lines = [""];
        this.emit("changed");
      } else {
        // Join with previous plain string row (original behaviour)
        const prev = this.lines[this.row - 1] as string;
        const cur = this.lines[this.row] as string;
        this.lines.splice(this.row, 1);
        this.row--;
        this.col = prev.length;
        this.lines[this.row] = prev + cur;
        this.emit("changed");
      }
    }
  }

  deleteForward(): void {
    // Current row is a block: atomic-delete this block row
    if (this._isBlock(this.row)) {
      this.lines.splice(this.row, 1);
      if (this.lines.length === 0) this.lines = [""];
      this.row = Math.min(this.row, this.lines.length - 1);
      this.col = this._isBlock(this.row) ? 0 : (this.lines[this.row] as string).length;
      this.emit("changed");
      return;
    }

    const line = this.lines[this.row] as string;
    if (this.col < line.length) {
      // Delete the character under the cursor.
      this.lines[this.row] = line.slice(0, this.col) + line.slice(this.col + 1);
      this.emit("changed");
    } else if (this.row < this.lines.length - 1) {
      const nextIsBlock = this._isBlock(this.row + 1);
      if (nextIsBlock) {
        // Atomic-delete the block row below; do NOT merge
        this.lines.splice(this.row + 1, 1);
        // col stays the same (end of current line)
        this.emit("changed");
      } else {
        // At end of line: forward-delete the newline by joining with the next line.
        const next = this.lines[this.row + 1] as string;
        this.lines.splice(this.row + 1, 1);
        this.lines[this.row] = line + next;
        this.emit("changed");
      }
    }
  }

  insertNewline(): void {  // Alt-Enter
    if (this._isBlock(this.row)) {
      // Insert a new empty plain row BEFORE the block row
      this.lines.splice(this.row, 0, "");
      // Cursor stays on the new empty row (same row index, which is now the new row)
      this.col = 0;
      this.emit("changed");
      return;
    }
    const line = this.lines[this.row] as string;
    this.lines[this.row] = line.slice(0, this.col);
    this.lines.splice(this.row + 1, 0, line.slice(this.col));
    this.row++;
    this.col = 0;
    this.emit("changed");
  }

  // Insert one `[Image #N] (/abs/path)` chip per image, space-separated, as
  // plain single-line text (never a PastedBlock). Each chip registers an
  // attachment under its number.
  insertImageAttachments(images: ReadonlyArray<{ path: string; mime: string }>): void {
    const chips: string[] = [];
    for (const img of images) {
      const num = this._nextAttachmentNum++;
      this._attachments.set(num, { num, path: img.path, mime: img.mime, name: basename(img.path) });
      chips.push(`[Image #${num}] (${img.path})`);
    }
    if (chips.length > 0) this.insertText(chips.join(" "));
  }

  getAttachmentAt(num: number): ImageAttachment | null {
    return this._attachments.get(num) ?? null;
  }

  // Attachments whose full chip `[Image #N] (<path>)` is still present in the
  // text, in registry (number) order. The path must match the registry entry
  // for N, so a recalled stale chip `[Image #1] (/old.png)` does not resolve
  // to a newer #1 `/new.png`.
  private _resolveAttachments(text: string): ImageAttachment[] {
    const out: ImageAttachment[] = [];
    for (const a of this._attachments.values()) {
      if (text.includes(`[Image #${a.num}] (${a.path})`)) out.push(a);
    }
    return out;
  }

  private _resetAttachments(): void {
    this._attachments.clear();
    this._nextAttachmentNum = 1;
  }

  enterOnLastRow(): void {
    let text = this.getText();  // now expands blocks
    // A pasted block lands the cursor on a trailing empty row (so typing
    // continues after the placeholder). When the block is the last content,
    // that auto-inserted empty row would add a spurious trailing newline to
    // the submitted message. Drop a single trailing empty row before sending
    // (only when the buffer has more than one row, so a lone "" stays empty).
    if (this.lines.length > 1 &&
        typeof this.lines[this.lines.length - 1] === "string" &&
        (this.lines[this.lines.length - 1] as string).length === 0) {
      text = text.replace(/\n$/, "");
    }
    // Resolve chips before the buffer and registry are cleared.
    const attachments = this._resolveAttachments(text);
    if (text.trim() && !this._queueMode) {
      this.history.push(text);
      this.histIdx = -1;
      this._draft = null;
    }
    this.lines = [""];
    this.row = 0;
    this.col = 0;
    this._resetAttachments();
    // "changed" clears the visible buffer; "submit" only fires for non-empty input
    this.emit("changed");
    if (text.trim()) this.emit("submit", text, attachments);
    // Reset navigation state AFTER emit — handleSubmit reads isViewingPending()
    // during the synchronous event callback, so we reset only after it returns.
    this.histIdx = -1;
    this._draft = null;
    this._viewingPending = false;
  }

  clearBuffer(): void {
    this.lines = [""];
    this.row = 0;
    this.col = 0;
    this.histIdx = -1;
    this._draft = null;
    this._resetAttachments();
    this._emitChangedAndRedraw();
  }

  // Kill ring
  killToEnd(): void {
    if (this._isBlock(this.row)) return;  // no-op on block row
    const line = this.lines[this.row] as string;
    this.killRing = line.slice(this.col);
    this.lines[this.row] = line.slice(0, this.col);
    this.emit("changed");
  }

  killToStart(): void {
    if (this._isBlock(this.row)) return;  // no-op on block row
    const line = this.lines[this.row] as string;
    this.killRing = line.slice(0, this.col);
    this.lines[this.row] = line.slice(this.col);
    this.col = 0;
    this.emit("changed");
  }

  killWordBackward(): void {
    if (this._isBlock(this.row)) return;  // no-op on block row
    const line = this.lines[this.row] as string;
    let i = this.col;
    while (i > 0 && line[i - 1] === " ") i--;
    while (i > 0 && line[i - 1] !== " ") i--;
    this.killRing = line.slice(i, this.col);
    this.lines[this.row] = line.slice(0, i) + line.slice(this.col);
    this.col = i;
    this.emit("changed");
  }

  killWordForward(): void {
    if (this._isBlock(this.row)) return;  // no-op on block row
    const line = this.lines[this.row] as string;
    let i = this.col;
    while (i < line.length && line[i] === " ") i++;
    while (i < line.length && line[i] !== " ") i++;
    this.killRing = line.slice(this.col, i);
    this.lines[this.row] = line.slice(0, this.col) + line.slice(i);
    this.emit("changed");
  }

  yank(): void { this.insert(this.killRing); }

  // Movement
  moveLineStart(): void {
    if (this._isBlock(this.row)) return;  // no-op on block row
    this.col = 0;
    this.emit("changed");
  }
  moveLineEnd(): void {
    if (this._isBlock(this.row)) return;  // no-op on block row
    this.col = (this.lines[this.row] as string).length;
    this.emit("changed");
  }

  moveBackward(): void {
    if (this.col > 0) {
      this.col--;
      this.emit("changed");
    } else if (this.col === 0 && this.row > 0) {
      // Cross-row backward: move to previous row
      this.row--;
      // If previous row is a block, land at col 0 on it
      if (this._isBlock(this.row)) {
        this.col = 0;
      } else {
        this.col = (this.lines[this.row] as string).length;
      }
      this.emit("changed");
    }
  }

  moveForward(): void {
    if (this._isBlock(this.row)) return;  // no-op on block row
    const line = this.lines[this.row] as string;
    if (this.col < line.length) { this.col++; this.emit("changed"); }
  }

  wordBackward(): void {
    if (this._isBlock(this.row)) return;  // no-op on block row
    const line = this.lines[this.row] as string;
    let i = this.col;
    while (i > 0 && line[i - 1] === " ") i--;
    while (i > 0 && line[i - 1] !== " ") i--;
    this.col = i;
    this.emit("changed");
  }

  wordForward(): void {
    if (this._isBlock(this.row)) return;  // no-op on block row
    const line = this.lines[this.row] as string;
    let i = this.col;
    while (i < line.length && line[i] === " ") i++;
    while (i < line.length && line[i] !== " ") i++;
    this.col = i;
    this.emit("changed");
  }

  // Multi-line navigation
  moveUpRow(): void {
    if (this.row > 0) {
      this.row--;
      if (this._isBlock(this.row)) {
        this.col = 0;
      } else {
        this.col = Math.min(this.col, (this.lines[this.row] as string).length);
      }
      this.emit("changed");
    }
  }

  moveDownRow(): void {
    if (this.row < this.lines.length - 1) {
      this.row++;
      if (this._isBlock(this.row)) {
        this.col = 0;
      } else {
        this.col = Math.min(this.col, (this.lines[this.row] as string).length);
      }
      this.emit("changed");
    }
  }

  // History navigation
  histPrev(): void {
    if (this.histIdx === -1 && !this._viewingPending) {
      this._snapshotDraft();   // preserve blocks in the draft (re-collapsed on return)
      if (this._pendingEntry !== null) {
        this._viewingPending = true;
        this.lines = this._pendingEntry.split("\n");
        this.row = this.lines.length - 1;
        this.col = this.lines[this.row].length;
        this._emitChangedAndRedraw();
        return;
      }
      if (this.history.length === 0) return;
      this.histIdx = this.history.length - 1;
      this._loadHistory();
      return;
    }
    if (this._viewingPending) {
      this._viewingPending = false;
      if (this.history.length > 0) {
        this.histIdx = this.history.length - 1;
        this._loadHistory();
      }
      return;
    }
    if (this.histIdx > 0) { this.histIdx--; this._loadHistory(); }
  }

  histNext(): void {
    if (this.histIdx === -1 && !this._viewingPending) return;
    if (this._viewingPending) {
      this._viewingPending = false;
      this.histIdx = -1;
      this._restoreDraft();
      this._emitChangedAndRedraw();
      return;
    }
    if (this.histIdx < this.history.length - 1) {
      this.histIdx++;
      this._loadHistory();
    } else {
      this.histIdx = -1;
      if (this._pendingEntry !== null) {
        this._viewingPending = true;
        this.lines = this._pendingEntry.split("\n");
        this.row = this.lines.length - 1;
        this.col = this.lines[this.row].length;
        this._emitChangedAndRedraw();
      } else {
        this._restoreDraft();
        this._emitChangedAndRedraw();
      }
    }
  }

  // Buffer manipulation
  loadText(text: string): void {
    this.lines = text ? text.split("\n") : [""];  // plain string rows, no collapse
    this.row = this.lines.length - 1;
    this.col = this.lines[this.row].length;
    this._emitChangedAndRedraw();
  }

  getText(): string {
    return this.lines.map(l => typeof l === "string" ? l : l.content).join("\n");
  }

  isAtTopRow(): boolean { return this.row === 0; }
  isAtBottomRow(): boolean { return this.row === this.lines.length - 1; }

  // True iff the buffer was loaded via histPrev/histNext and the user has not
  // yet returned to the present draft (↓ past last entry) or cleared/submitted.
  // The slash-completion overlay uses this to stay closed during history
  // navigation — otherwise scrolling to a past "/command" entry would pop the
  // overlay and steal the arrow keys, trapping the user mid-scroll.
  isInHistoryNav(): boolean { return this.histIdx !== -1 || this._viewingPending; }

  isViewingPending(): boolean { return this._viewingPending; }

  // Seed the history from an external source (e.g. replay synthesiser on resume).
  // Replaces any existing history.
  seedHistory(items: string[]): void {
    this.history = [...items];
    this.histIdx = -1;
    this._draft = null;
  }

  setQueueMode(on: boolean): void { this._queueMode = on; }

  addToHistory(text: string): void {
    if (text.trim()) { this.history.push(text); this.histIdx = -1; this._draft = null; }
  }

  setPendingEntry(text: string | null): void {
    this._pendingEntry = text;
    if (text === null && this._viewingPending) {
      this._viewingPending = false;
      this.histIdx = -1;
      this._restoreDraft();
      this._emitChangedAndRedraw();
    }
  }

  // Public accessor for tests: return block at row if it is a PastedBlock, else null
  getBlockAt(row: number): PastedBlock | null {
    if (row >= 0 && row < this.lines.length && this._isBlock(row)) {
      return this.lines[row] as PastedBlock;
    }
    return null;
  }

  // -----------------------------------------------------------------------
  // Private helpers
  // -----------------------------------------------------------------------

  private _loadHistory(): void {
    this.lines = this.history[this.histIdx].split("\n");
    this.row = this.lines.length - 1;
    this.col = this.lines[this.row].length;
    this._emitChangedAndRedraw();
  }

  // Buffer-height-changing operations (wholesale `lines` replacement: history
  // navigation, draft restore, loadText, clearBuffer) need a full Ink repaint,
  // not just a React re-render. Without it, inline-mode leaves stale rows from
  // the taller/shorter previous frame on screen — the symptom that made a
  // recalled paste appear to "disappear". The renderer wires onRedraw to the
  // "redraw" event. Mirrors the paste path, which forces a repaint too.
  private _emitChangedAndRedraw(): void {
    this.emit("changed");
    this.emit("redraw");
  }

  // Snapshot the current buffer as the unsubmitted draft, preserving any
  // collapsed PastedBlock rows (shallow copy; blocks are immutable).
  private _snapshotDraft(): void {
    this._draft = [...this.lines];
  }

  // Restore the draft buffer (or an empty buffer if none), placing the cursor
  // at the end of the last row. A trailing block row is col-invariant (0).
  private _restoreDraft(): void {
    const draft = this._draft;
    this._draft = null;
    this.lines = draft && draft.length > 0 ? [...draft] : [""];
    this.row = this.lines.length - 1;
    this.col = this._isBlock(this.row) ? 0 : (this.lines[this.row] as string).length;
  }
}
