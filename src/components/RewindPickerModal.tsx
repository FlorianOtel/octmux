// Stage 15.6: the `/rewind` picker. Claude Code-style rewind on top of OpenCode's revert API.
//
// Two steps in one modal:
//   1. Pick a user turn (newest first). Enter or a digit selects it. Esc cancels.
//   2. Pick what to do with it. Esc goes back to step 1.
//      - "code"         rewind the conversation to before that turn AND restore the files changed since
//      - "conversation" rewind the conversation only, files stay as they are
//      - "fork"         leave this session alone; start a new session holding the history before that turn
//
// There is no "code only" choice: the OpenCode server cannot restore files without also hiding the turns.
import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { pickerWindow } from "./picker-window.ts";
import type { UserTurn } from "../backend/types.ts";
import { turnPreview, turnTime } from "../revert-format.ts";

/** What the operator chose to do with the picked turn. */
export type RewindAction = "code" | "conversation" | "fork";

/** The step-2 choices, in display order. Their 1-based position is also their digit shortcut. */
export const REWIND_ACTIONS: ReadonlyArray<{ action: RewindAction; label: string }> = [
  { action: "code", label: "Rewind code and conversation" },
  { action: "conversation", label: "Rewind conversation only (keep files as they are)" },
  { action: "fork", label: "Fork a new session from here (this session is left alone)" },
];

type Props = {
  /** The visible user turns, NEWEST FIRST. */
  turns: UserTurn[];
  /** Max rows of items to render; computed by the parent from measured chrome height. */
  maxVisible?: number;
  onSelect: (turn: UserTurn, action: RewindAction) => void;
  onCancel: () => void;
};

export function RewindPickerModal({ turns, maxVisible, onSelect, onCancel }: Props) {
  // Step 1 cursor, and the turn picked in step 1 (null while still in step 1).
  const [idx, setIdx] = useState(0);
  const [picked, setPicked] = useState<UserTurn | null>(null);
  // Step 2 cursor.
  const [actionIdx, setActionIdx] = useState(0);

  useInput((input, key) => {
    const digit = parseInt(input, 10);
    if (picked === null) {
      // ─── Step 1: pick the turn ───
      if (key.upArrow)   { setIdx(i => Math.max(0, i - 1)); return; }
      if (key.downArrow) { setIdx(i => Math.min(turns.length - 1, i + 1)); return; }
      if (key.return)    { setPicked(turns[idx] ?? null); setActionIdx(0); return; }
      if (key.escape)    { onCancel(); return; }
      if (!isNaN(digit) && digit >= 1 && digit <= Math.min(turns.length, 9)) {
        setIdx(digit - 1);
        setPicked(turns[digit - 1] ?? null);
        setActionIdx(0);
      }
      return;
    }
    // ─── Step 2: pick the action ───
    if (key.upArrow)   { setActionIdx(i => Math.max(0, i - 1)); return; }
    if (key.downArrow) { setActionIdx(i => Math.min(REWIND_ACTIONS.length - 1, i + 1)); return; }
    if (key.return)    { onSelect(picked, REWIND_ACTIONS[actionIdx]!.action); return; }
    if (key.escape)    { setPicked(null); return; }
    if (!isNaN(digit) && digit >= 1 && digit <= REWIND_ACTIONS.length) onSelect(picked, REWIND_ACTIONS[digit - 1]!.action);
  });

  if (picked !== null) {
    return (
      <Box flexDirection="column">
        <Text dimColor>Rewind to before: {turnPreview(picked.text)}</Text>
        <Text dimColor>(↑↓=navigate  Enter=select  Esc=back)</Text>
        {REWIND_ACTIONS.map((entry, i) => (
          <Text key={entry.action} bold={i === actionIdx}>
            {i === actionIdx ? ">" : " "} {i + 1}. {entry.label}
          </Text>
        ))}
      </Box>
    );
  }

  const { start, end } = pickerWindow(turns.length, idx, maxVisible);
  return (
    <Box flexDirection="column">
      <Text dimColor>Rewind — pick a turn, newest first  (↑↓=navigate  Enter=select  Esc=cancel)</Text>
      {start > 0 && <Text dimColor>  ↑ {start} more</Text>}
      {turns.slice(start, end).map((turn, j) => { const i = start + j; return (
        <Text key={turn.id} bold={i === idx}>
          {i === idx ? ">" : " "} {i + 1}. <Text dimColor>[{turnTime(turn.created)}]</Text> {turnPreview(turn.text)}
        </Text>
      ); })}
      {end < turns.length && <Text dimColor>  ↓ {turns.length - end} more</Text>}
    </Box>
  );
}
