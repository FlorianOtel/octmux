import { describe, expect, test } from "bun:test";
import { isModalActive, type ModalFlags } from "./modal-gate.ts";

const NONE: ModalFlags = {
  permission: false,
  formActive: false,
  question: false,
  modelPicker: false,
  sessionPicker: false,
  rewindPicker: false,
};

// Table: one row per flag set on its own, plus the no-modal and all-modal cases.
const cases: Array<[string, Partial<ModalFlags>, boolean]> = [
  ["no modal open", {}, false],
  ["permission prompt", { permission: true }, true],
  ["form", { formActive: true }, true],
  ["question", { question: true }, true],
  ["model picker", { modelPicker: true }, true],
  ["session picker", { sessionPicker: true }, true],
  ["rewind picker", { rewindPicker: true }, true],
  ["every gated modal", { permission: true, formActive: true, question: true, modelPicker: true, sessionPicker: true, rewindPicker: true }, true],
];

describe("isModalActive", () => {
  for (const [name, set, expected] of cases) {
    test(name, () => {
      expect(isModalActive({ ...NONE, ...set })).toBe(expected);
    });
  }
});
