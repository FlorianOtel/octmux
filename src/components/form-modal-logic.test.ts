import { describe, test, expect } from "bun:test";
import type { FormField } from "../events.ts";
import { answerForKey, answerInstruction, buildAnswer, FORM_MODAL_ROWS, formOptionBudget, isLastField, shouldReopenFormAfterReplyError, visibleFieldOptions } from "./form-modal-logic.ts";

// Fixture: the capture-1 choice field (docs/OpenCode-v2-protocol-capture.md §4.6), custom: true.
const choiceCustom: FormField = {
  key: "q0",
  title: "Your choice",
  description: "Please choose 'A' or 'B'.",
  type: "string",
  options: [
    { value: "A", label: "A", description: "Choose option A" },
    { value: "B", label: "B", description: "Choose option B" },
  ],
  custom: true,
};

// Same options without custom: only the numbers are accepted.
const choiceStrict: FormField = { ...choiceCustom, key: "q1", custom: false };

// Capture-3 boolean field (§4.6, API-created form).
const boolField: FormField = { key: "ok", title: "OK?", type: "boolean" };

const freeText: FormField = { key: "name", title: "Name", type: "string" };

const numberField: FormField = { key: "n", title: "Count", type: "number" };

const numberWithOptions: FormField = {
  key: "size",
  title: "Size",
  type: "number",
  options: [
    { value: "7", label: "Seven" },
    { value: "9", label: "Nine" },
  ],
};

describe("answerForKey: boolean fields", () => {
  test("y and yes (any case) answer true", () => {
    expect(answerForKey(boolField, "y")).toEqual({ ok: true, value: true });
    expect(answerForKey(boolField, "Y")).toEqual({ ok: true, value: true });
    expect(answerForKey(boolField, "yes")).toEqual({ ok: true, value: true });
  });

  test("n and no (any case) answer false", () => {
    expect(answerForKey(boolField, "n")).toEqual({ ok: true, value: false });
    expect(answerForKey(boolField, "NO")).toEqual({ ok: true, value: false });
  });

  test("anything else is an error, including a blank draft", () => {
    expect(answerForKey(boolField, "maybe")).toEqual({ ok: false, error: "Press y or n" });
    expect(answerForKey(boolField, "")).toEqual({ ok: false, error: "Press y or n" });
    expect(answerForKey(boolField, "1")).toEqual({ ok: false, error: "Press y or n" });
  });
});

describe("answerForKey: fields with options", () => {
  test("a digit in range selects that option's value", () => {
    expect(answerForKey(choiceCustom, "1")).toEqual({ ok: true, value: "A" });
    expect(answerForKey(choiceCustom, "2")).toEqual({ ok: true, value: "B" });
    expect(answerForKey(choiceStrict, " 2 ")).toEqual({ ok: true, value: "B" });
  });

  test("an out-of-range digit is an error when custom is off", () => {
    expect(answerForKey(choiceStrict, "0")).toEqual({ ok: false, error: "Press 1–2" });
    expect(answerForKey(choiceStrict, "3")).toEqual({ ok: false, error: "Press 1–2" });
  });

  test("non-digit text is an error when custom is off", () => {
    expect(answerForKey(choiceStrict, "A")).toEqual({ ok: false, error: "Press 1–2" });
    expect(answerForKey(choiceStrict, "2a")).toEqual({ ok: false, error: "Press 1–2" });
    expect(answerForKey(choiceStrict, "-1")).toEqual({ ok: false, error: "Press 1–2" });
  });

  test("custom text is accepted as typed when custom is on", () => {
    expect(answerForKey(choiceCustom, "maybe later")).toEqual({ ok: true, value: "maybe later" });
    // Not trimmed, matching the free-text branch.
    expect(answerForKey(choiceCustom, "  padded  ")).toEqual({ ok: true, value: "  padded  " });
  });

  test("an out-of-range digit with custom on is custom text, not an error", () => {
    expect(answerForKey(choiceCustom, "7")).toEqual({ ok: true, value: "7" });
  });

  test("a blank draft is an error even when custom is on", () => {
    expect(answerForKey(choiceCustom, "")).toEqual({
      ok: false,
      error: "Press 1–2 or type a custom answer",
    });
    expect(answerForKey(choiceCustom, "   ")).toEqual({
      ok: false,
      error: "Press 1–2 or type a custom answer",
    });
  });

  test("number type converts the chosen option value", () => {
    expect(answerForKey(numberWithOptions, "2")).toEqual({ ok: true, value: 9 });
  });
});

describe("answerForKey: free-text fields", () => {
  test("text is kept as typed", () => {
    expect(answerForKey(freeText, "hello world")).toEqual({ ok: true, value: "hello world" });
    expect(answerForKey(freeText, "  spaced  ")).toEqual({ ok: true, value: "  spaced  " });
  });

  test("a digit is plain text on a string field with no options", () => {
    expect(answerForKey(freeText, "2")).toEqual({ ok: true, value: "2" });
  });

  test("a blank draft is an error", () => {
    expect(answerForKey(freeText, "")).toEqual({ ok: false, error: "Type an answer first" });
    expect(answerForKey(freeText, "   ")).toEqual({ ok: false, error: "Type an answer first" });
  });

  test("an unknown field type is treated as a string", () => {
    const odd: FormField = { key: "x", title: "X", type: "date" };
    expect(answerForKey(odd, "2026-10-13")).toEqual({ ok: true, value: "2026-10-13" });
  });
});

describe("answerForKey: number fields", () => {
  test("a numeric draft becomes a number", () => {
    expect(answerForKey(numberField, "42")).toEqual({ ok: true, value: 42 });
    expect(answerForKey(numberField, " -3.5 ")).toEqual({ ok: true, value: -3.5 });
  });

  test("non-numeric text is an error", () => {
    expect(answerForKey(numberField, "abc")).toEqual({ ok: false, error: "Enter a number" });
    expect(answerForKey(numberField, "1e999")).toEqual({ ok: false, error: "Enter a number" });
  });

  test("a blank draft is an error, not zero", () => {
    expect(answerForKey(numberField, "")).toEqual({ ok: false, error: "Type an answer first" });
    expect(answerForKey(numberField, "   ")).toEqual({ ok: false, error: "Type an answer first" });
  });
});

describe("isLastField", () => {
  test("the final index is last; earlier indices are not", () => {
    const fields = [freeText, boolField, choiceCustom];
    expect(isLastField(0, fields)).toBe(false);
    expect(isLastField(1, fields)).toBe(false);
    expect(isLastField(2, fields)).toBe(true);
  });

  test("a single-field form is last at index 0", () => {
    expect(isLastField(0, [freeText])).toBe(true);
  });

  test("an empty form counts index 0 as last", () => {
    expect(isLastField(0, [])).toBe(true);
  });
});

describe("buildAnswer", () => {
  test("builds the answer in field order from per-field values", () => {
    const fields = [choiceCustom, boolField];
    const answer = buildAnswer(fields, { ok: true, q0: "A" });
    expect(answer).toEqual({ q0: "A", ok: true });
    expect(Object.keys(answer)).toEqual(["q0", "ok"]);
  });

  test("drops values whose keys are not in the form", () => {
    const answer = buildAnswer([freeText], { name: "x", stray: 1 });
    expect(answer).toEqual({ name: "x" });
  });

  test("keeps number and boolean values unchanged", () => {
    const answer = buildAnswer([numberField, boolField], { n: 0, ok: false });
    expect(answer).toEqual({ n: 0, ok: false });
  });

  test("throws naming every missing field rather than sending a partial answer", () => {
    expect(() => buildAnswer([choiceCustom, boolField, freeText], { ok: true })).toThrow(
      "buildAnswer: no value for field(s) q0, name",
    );
  });

  test("an empty form yields an empty answer", () => {
    expect(buildAnswer([], {})).toEqual({});
  });
});

describe("answerInstruction: footer wording per field type", () => {
  test("a boolean field names y / n", () => {
    expect(answerInstruction(boolField)).toBe("Press y / n");
  });

  test("an option field names its numbers", () => {
    expect(answerInstruction(choiceStrict)).toBe("Press 1–2");
  });

  test("an option field with custom also allows typed text", () => {
    expect(answerInstruction(choiceCustom)).toBe("Press 1–2 or type a custom answer");
  });

  test("a free-text field asks for typed text, not a key press", () => {
    expect(answerInstruction(freeText)).toBe("Type your answer");
  });

  test("boolean wins over options, matching answerForKey", () => {
    const boolWithOptions: FormField = {
      key: "b",
      title: "B",
      type: "boolean",
      options: [{ value: "x", label: "X" }],
    };
    expect(answerInstruction(boolWithOptions)).toBe("Press y / n");
  });
});

// Stage 15.13: OpenCode 2.6.4 multiselect fields need a string-array answer (the server rejects a string with
// "FormInvalidAnswerError: Expected string array for form field").
describe("answerForKey — multiselect (Stage 15.13)", () => {
  const multi: FormField = {
    key: "q2",
    title: "Pick some",
    type: "multiselect",
    options: [
      { value: "alpha", label: "Alpha" },
      { value: "beta", label: "Beta" },
      { value: "gamma", label: "Gamma" },
    ],
    custom: true,
  };
  test("one number gives a one-item array", () => {
    expect(answerForKey(multi, "2")).toEqual({ ok: true, value: ["beta"] });
  });
  test("several numbers, commas or spaces, in typed order, no duplicates", () => {
    expect(answerForKey(multi, "3,1")).toEqual({ ok: true, value: ["gamma", "alpha"] });
    expect(answerForKey(multi, "1 3 1")).toEqual({ ok: true, value: ["alpha", "gamma"] });
    expect(answerForKey(multi, " 1, 2 ")).toEqual({ ok: true, value: ["alpha", "beta"] });
  });
  test("an out-of-range number is an error, not custom text", () => {
    const r = answerForKey(multi, "1,4");
    expect(r.ok).toBe(false);
  });
  test("custom text becomes a one-item array", () => {
    expect(answerForKey(multi, "something else")).toEqual({ ok: true, value: ["something else"] });
  });
  test("without custom, text is rejected", () => {
    expect(answerForKey({ ...multi, custom: false }, "something").ok).toBe(false);
  });
  test("blank is rejected", () => {
    expect(answerForKey(multi, "  ").ok).toBe(false);
  });
  test("instruction mentions picking several", () => {
    expect(answerInstruction(multi)).toBe("Press one or more of 1–3 (e.g. 1,3) or type a custom answer");
  });
  test("buildAnswer keeps the array", () => {
    expect(buildAnswer([multi], { q2: ["alpha", "gamma"] })).toEqual({ q2: ["alpha", "gamma"] });
  });
});

describe("shouldReopenFormAfterReplyError (Stage 15.13)", () => {
  test("an invalid answer re-opens the form", () => {
    expect(shouldReopenFormAfterReplyError("FormInvalidAnswerError: Expected string array for form field: q2")).toBe(true);
  });
  test("a vanished or closed form does not", () => {
    expect(shouldReopenFormAfterReplyError("FormNotFoundError: no such form")).toBe(false);
    expect(shouldReopenFormAfterReplyError("form already answered")).toBe(false);
    expect(shouldReopenFormAfterReplyError("HTTP 404")).toBe(false);
  });
});

// Stage 15.19: FormModal renders at most `maxVisible` options so the form stays below the window height.
describe("visibleFieldOptions", () => {
  test("fits: every option is visible and nothing is hidden", () => {
    const r = visibleFieldOptions(["a", "b", "c", "d"], 6);
    expect(r.items).toEqual(["a", "b", "c", "d"]);
    expect(r.hidden).toBe(0);
    expect(r.start).toBe(0);
    expect(r.end).toBe(4);
  });

  test("overflow: 3 of 10 visible, 7 hidden, window starts at option 0", () => {
    const opts = ["o0", "o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8", "o9"];
    const r = visibleFieldOptions(opts, 3);
    expect(r.items).toEqual(["o0", "o1", "o2"]);
    expect(r.start).toBe(0);
    expect(r.end).toBe(3);
    expect(r.hidden).toBe(7);
  });

  test("default: without maxVisible the window still starts at option 0 and shows at least 3", () => {
    const opts = Array.from({ length: 40 }, (_, i) => `o${i}`);
    const r = visibleFieldOptions(opts, undefined);
    expect(r.start).toBe(0);
    expect(r.items.length).toBeGreaterThanOrEqual(3);
    expect(r.hidden).toBe(40 - r.items.length);
  });
});

describe("formOptionBudget (Stage 15.19 FIX-1)", () => {
  // Fixed rows of FormModal with no description and no option rows, counted from FormModal.tsx.
  const FIXED_NO_DESC = FORM_MODAL_ROWS.border + FORM_MODAL_ROWS.header + FORM_MODAL_ROWS.titleBlock
    + FORM_MODAL_ROWS.optionsGap + FORM_MODAL_ROWS.customHint + FORM_MODAL_ROWS.inputBlock
    + FORM_MODAL_ROWS.footerBlock + FORM_MODAL_ROWS.moreLine;
  const FIXED_DESC = FIXED_NO_DESC + FORM_MODAL_ROWS.description;

  test("the fixed row counts match FormModal.tsx (12 without description, 13 with)", () => {
    expect(FIXED_NO_DESC).toBe(12);
    expect(FIXED_DESC).toBe(13);
  });

  test("exact value: rows 40, chromeRows 6 leaves 40 - 1 - 6 - 12 = 21 option rows, 20 with a description", () => {
    expect(formOptionBudget(40, 6, false)).toBe(21);
    expect(formOptionBudget(40, 6, true)).toBe(20);
  });

  test("invariant: budget + fixed lines + chromeRows stays strictly below rows, with and without description", () => {
    for (const chromeRows of [6, 9]) {
      // From the first row where the floor of 3 no longer binds (the bound is budget >= 3).
      for (let rows = chromeRows + FIXED_DESC + 4; rows <= 60; rows++) {
        for (const hasDescription of [false, true]) {
          const budget = formOptionBudget(rows, chromeRows, hasDescription);
          const fixed = hasDescription ? FIXED_DESC : FIXED_NO_DESC;
          expect(budget + fixed + chromeRows).toBeLessThan(rows);
        }
      }
    }
  });

  test("floor: at rows 20 with chromeRows 6 the budget is 3 (the bound would be 1); the floor wins", () => {
    // Known limit: with the pickers' floor of 3, a pane this small cannot hold the whole form below `rows`.
    expect(formOptionBudget(20, 6, false)).toBe(3);
    expect(formOptionBudget(20, 6, true)).toBe(3);
  });

  test("large panes: a typical 12-option form is not capped (rows 60, chromeRows 9)", () => {
    expect(formOptionBudget(60, 9, false)).toBeGreaterThanOrEqual(12);
    expect(formOptionBudget(60, 9, true)).toBeGreaterThanOrEqual(12);
  });
});
