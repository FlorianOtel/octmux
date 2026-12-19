// Pure helpers for FormModal (Stage 15.2, C2.7). No Ink or React imports, so the
// input handling in app.tsx (C2.6) and the unit tests can use them directly.
//
// Input model assumed by these helpers: app.tsx keeps a text draft for the current
// field, and on Enter passes the whole draft to `answerForKey`. A digit draft selects
// a numbered option; a `y`/`n` draft answers a boolean field; any other draft is the
// free-text (or custom) answer.

import type { FormField } from "../events.ts";
import type { FormAnswer } from "../backend/types.ts";
import { pickerWindow } from "./picker-window.ts";

/**
 * Stage 15.19: the slice of a field's options that FormModal renders, capped at `maxVisible` rows.
 * The window always starts at option 0 (the form has no cursor), so `hidden` options follow the
 * visible ones. Number entry still answers any option, including the hidden ones (answerForKey
 * accepts 1..N), which is why the modal shows a "press its number" hint for them.
 */
export function visibleFieldOptions<T>(
  options: readonly T[],
  maxVisible: number | undefined,
): { items: T[]; start: number; end: number; hidden: number } {
  const { start, end } = pickerWindow(options.length, 0, maxVisible);
  return { items: options.slice(start, end), start, end, hidden: options.length - (end - start) };
}

/** One answer value, as accepted by `FormAnswer` in `src/backend/types.ts`. */
export type FormAnswerValue = FormAnswer[string];

/** Result of parsing one field's input. `ok: false` carries a message for the footer. */
export type AnswerResult =
  | { ok: true; value: FormAnswerValue }
  | { ok: false; error: string };

/**
 * Returns the 0-based index of the option picked by a digit draft such as "2",
 * or `undefined` if the draft is not a digit within `1..count`.
 */
function pickChoiceIndex(text: string, count: number): number | undefined {
  // Only plain digits count as a choice number; "2a" or "-1" are not choices.
  if (!/^\d+$/.test(text)) return undefined;
  const n = Number(text);
  if (n < 1 || n > count) return undefined;
  return n - 1;
}

/** Parses a boolean field's draft: y/yes → true, n/no → false, anything else is an error. */
function answerBoolean(text: string): AnswerResult {
  const lower = text.toLowerCase();
  if (lower === "y" || lower === "yes") return { ok: true, value: true };
  if (lower === "n" || lower === "no") return { ok: true, value: false };
  return { ok: false, error: "Press y or n" };
}

/**
 * Converts the chosen raw string to the field's declared type. A `number` field
 * becomes a finite JS number; every other type (including `string`) stays a string.
 */
function coerceToType(field: FormField, raw: string): AnswerResult {
  if (field.type === "number") {
    // Number("") and Number("  ") are 0, so reject blank input explicitly.
    if (raw.trim() === "") return { ok: false, error: "Enter a number" };
    const n = Number(raw);
    if (!Number.isFinite(n)) return { ok: false, error: "Enter a number" };
    return { ok: true, value: n };
  }
  return { ok: true, value: raw };
}

/**
 * Parses the draft typed for one field into the value that goes into the reply.
 *
 * - `boolean` fields: y/n (see `answerBoolean`); options are ignored.
 * - Fields with `options`: a digit in `1..N` selects `options[N-1].value`. If the
 *   field also has `custom`, any other non-empty text is accepted as the answer.
 * - Fields without `options`: the draft is the answer (blank drafts are rejected).
 * - `number` fields are then converted with `Number`.
 */
export function answerForKey(field: FormField, input: string): AnswerResult {
  const text = input.trim();

  if (field.type === "boolean") return answerBoolean(text);
  if (field.type === "multiselect") return answerMultiselect(field, input);

  const options = field.options ?? [];
  if (options.length > 0) {
    const choiceIdx = pickChoiceIndex(text, options.length);
    if (choiceIdx !== undefined) {
      return coerceToType(field, options[choiceIdx]!.value);
    }
    if (field.custom && text !== "") {
      // Custom text is kept as typed (not trimmed), matching the free-text branch.
      return coerceToType(field, input);
    }
    const hint = field.custom ? " or type a custom answer" : "";
    return { ok: false, error: `Press 1–${options.length}${hint}` };
  }

  // Free text: keep the draft as typed, but a blank draft is not an answer.
  if (text === "") return { ok: false, error: "Type an answer first" };
  return coerceToType(field, input);
}

/**
 * Stage 15.13: a `multiselect` field's answer is a string array (OpenCode 2.6.4 rejects a plain string with
 * `FormInvalidAnswerError: Expected string array`). A draft of option numbers separated by commas and/or
 * spaces ("1,3", "1 3") selects those options, in the typed order, without duplicates. With `custom`, any
 * other non-empty draft becomes a one-item array of the text as typed.
 */
function answerMultiselect(field: FormField, input: string): AnswerResult {
  const text = input.trim();
  const options = field.options ?? [];
  const hint = field.custom ? " or type a custom answer" : "";
  if (options.length > 0 && /^\d+(?:[\s,]+\d+)*$/.test(text)) {
    const picked: string[] = [];
    for (const part of text.split(/[\s,]+/)) {
      const idx = pickChoiceIndex(part, options.length);
      if (idx === undefined) return { ok: false, error: `Press numbers 1–${options.length} (e.g. 1,3)${hint}` };
      const value = options[idx]!.value;
      if (!picked.includes(value)) picked.push(value);
    }
    return { ok: true, value: picked };
  }
  if (field.custom && text !== "") return { ok: true, value: [input] };
  if (options.length === 0 && text !== "") return { ok: true, value: [input] };
  return { ok: false, error: options.length > 0 ? `Press numbers 1–${options.length} (e.g. 1,3)${hint}` : "Type an answer first" };
}

/**
 * Footer instruction telling the operator how to answer the current field. Phrased per field
 * type, matching the input rules in `answerForKey`: boolean fields take y/n, option fields take
 * their numbers (plus free text when `custom`), and any other field takes typed text.
 */
export function answerInstruction(field: FormField): string {
  if (field.type === "boolean") return "Press y / n";
  const options = field.options ?? [];
  if (field.type === "multiselect" && options.length > 0) {
    const hint = field.custom ? " or type a custom answer" : "";
    return `Press one or more of 1–${options.length} (e.g. 1,3)${hint}`;
  }
  if (options.length > 0) {
    const hint = field.custom ? " or type a custom answer" : "";
    return `Press 1–${options.length}${hint}`;
  }
  return "Type your answer";
}

/** True when `idx` is the final field, so Enter should submit the whole form. */
export function isLastField(idx: number, fields: readonly FormField[]): boolean {
  return idx >= fields.length - 1;
}

/**
 * Builds the `answer` object for `replyForm` from per-field values, in field order.
 * Values for keys that are not in `fields` are dropped.
 *
 * Throws if any field has no value: a partial answer must never reach the server.
 * Callers should only invoke this after the last field has been answered.
 */
export function buildAnswer(
  fields: readonly FormField[],
  values: Readonly<Record<string, FormAnswerValue>>,
): FormAnswer {
  const answer: FormAnswer = {};
  const missing: string[] = [];
  for (const field of fields) {
    const value = values[field.key];
    if (value === undefined) {
      missing.push(field.key);
      continue;
    }
    answer[field.key] = value;
  }
  if (missing.length > 0) {
    throw new Error(`buildAnswer: no value for field(s) ${missing.join(", ")}`);
  }
  return answer;
}

/**
 * Stage 15.13: whether a failed `replyForm` should re-open the form. The server keeps a form pending when it
 * rejects an answer (e.g. `FormInvalidAnswerError`), so the operator must get another chance or the session
 * hangs. When the error says the form no longer exists or is already closed, re-opening would only fail again.
 */
export function shouldReopenFormAfterReplyError(message: string): boolean {
  return !/NotFound|not found|already (?:answered|closed|cancelled)|FormClosed|404/i.test(message);
}
