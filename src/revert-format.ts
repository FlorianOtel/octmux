// Stage 15.6: the scrollback and status lines for /undo, /redo and /rewind.
//
// octmux's scrollback is append-only (Ink <Static>, and --single mode prints straight to the terminal), so a
// rewind cannot erase the turns it hides. Instead octmux prints a marker that says what was hidden and what
// was restored, and a banner stays above the prompt while the revert is staged. Pure functions, so tests can
// check the wording without a renderer.
import type { RevertedFile } from "./backend/types.ts";

/**
 * One-line preview of a prompt for the picker: the first non-empty line, cut to `max` characters with an
 * ellipsis. A prompt that has more lines gets " …" appended, so the operator sees that it was cut.
 */
export function turnPreview(text: string, max = 70): string {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const first = lines[0] ?? "";
  const cut = first.length > max ? first.slice(0, max - 1) + "…" : first;
  return lines.length > 1 ? cut + " …" : cut;
}

/**
 * Stage 15.6.1: the time of a turn for the /rewind picker, in the scrollback's own timestamp style
 * (`YYYY-MM-DD HH:MM`, local time, see src/renderer/block-buffer.ts). A turn from today shows only `HH:MM`,
 * so the row stays short.
 *
 * @param created Epoch-ms creation time of the turn.
 * @param now     The current time. Tests pass a fixed one.
 */
export function turnTime(created: number, now: Date = new Date()): string {
  const d = new Date(created);
  const pad = (n: number) => String(n).padStart(2, "0");
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? time : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

/** At most this many restored files are listed by name. The rest are counted. */
const MAX_LISTED_FILES = 8;

/** "1 turn" / "3 turns", "1 file" / "2 files". */
function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * The marker printed after a revert is staged.
 *
 * @param prompt      The prompt of the turn the session was rewound to (it is now hidden).
 * @param hiddenTurns How many visible user turns the revert hid (the picked turn and every later one).
 * @param files       The files the revert restored. Empty for a conversation-only rewind.
 * @param withFiles   Whether files were restored (`false` for "conversation only").
 */
export function formatRevertStagedLines(
  prompt: string,
  hiddenTurns: number,
  files: RevertedFile[],
  withFiles: boolean,
): string[] {
  const lines = [`⟲ rewound ${plural(hiddenTurns, "turn")}, to before: ${turnPreview(prompt)}`];
  if (!withFiles) {
    lines.push("  conversation only: files were left as they are");
  } else if (files.length === 0) {
    lines.push("  no file changes to restore");
  } else {
    lines.push(`  restored ${plural(files.length, "file")}:`);
    for (const file of files.slice(0, MAX_LISTED_FILES)) {
      lines.push(`    ${file.status.padEnd(8)} ${file.file}  (+${file.additions} −${file.deletions})`);
    }
    if (files.length > MAX_LISTED_FILES) lines.push(`    … and ${files.length - MAX_LISTED_FILES} more`);
  }
  lines.push("  /redo brings it back. The next prompt makes the rewind permanent.");
  return lines;
}

/** The marker printed when a revert done by another client (OpenCode TUI or Desktop) is seen. */
export function formatForeignRevertLine(state: "staged" | "cleared"): string {
  return state === "staged"
    ? "⟲ the session was rewound from another client. /redo brings the hidden turns back."
    : "⟳ the rewind was undone from another client. The hidden turns follow:";
}

/** The marker printed before `/redo` re-renders the turns that were hidden. */
export function formatRedoLine(): string {
  return "⟳ redo: the rewind is undone, files are back as they were. The restored turns follow:";
}

/** The banner kept above the prompt while a revert is staged. */
export function formatRevertBanner(fileCount: number): string {
  const files = fileCount > 0 ? ` · ${plural(fileCount, "file")} restored` : "";
  return `⟲ rewind staged${files} · /redo to undo · the next prompt makes it permanent`;
}
