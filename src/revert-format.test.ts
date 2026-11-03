// Stage 15.6: wording of the /undo, /redo and /rewind markers (src/revert-format.ts).
import { describe, expect, test } from "bun:test";
import { formatRevertBanner, formatRevertStagedLines, turnPreview, turnTime } from "./revert-format.ts";

describe("turnPreview", () => {
  test("keeps a short single-line prompt as it is", () => {
    expect(turnPreview("fix the bug")).toBe("fix the bug");
  });

  test("cuts a long first line and marks a multi-line prompt", () => {
    expect(turnPreview("abcdefghij", 5)).toBe("abcd…");
    expect(turnPreview("\n  first line\nsecond line")).toBe("first line …");
  });
});

describe("formatRevertStagedLines", () => {
  test("lists the restored files with their status and line counts", () => {
    const lines = formatRevertStagedLines("edit a.ts", 2, [{ file: "a.ts", additions: 3, deletions: 1, status: "modified" }], true);
    expect(lines[0]).toBe("⟲ rewound 2 turns, to before: edit a.ts");
    expect(lines[1]).toBe("  restored 1 file:");
    expect(lines[2]).toBe("    modified a.ts  (+3 −1)");
    expect(lines.at(-1)).toContain("/redo");
  });

  test("says so when only the conversation was rewound", () => {
    const lines = formatRevertStagedLines("p", 1, [], false);
    expect(lines[0]).toBe("⟲ rewound 1 turn, to before: p");
    expect(lines[1]).toContain("conversation only");
  });

  test("counts the files beyond the listed ones", () => {
    const files = Array.from({ length: 10 }, (_, i) => ({ file: `f${i}`, additions: 1, deletions: 0, status: "added" as const }));
    expect(formatRevertStagedLines("p", 1, files, true)).toContain("    … and 2 more");
  });
});

describe("formatRevertBanner", () => {
  test("names the restored-file count only when there is one", () => {
    expect(formatRevertBanner(0)).toBe("⟲ rewind staged · /redo to undo · the next prompt makes it permanent");
    expect(formatRevertBanner(2)).toContain("· 2 files restored ·");
  });
});

describe("turnTime (Stage 15.6.1)", () => {
  // Local-time dates, so the test does not depend on the machine's time zone.
  const now = new Date(2026, 10, 3, 18, 50);

  test("a turn from today shows only HH:MM", () => {
    expect(turnTime(new Date(2026, 10, 3, 9, 5).getTime(), now)).toBe("09:05");
  });

  test("an older turn shows the date too, as the scrollback timestamps do", () => {
    expect(turnTime(new Date(2026, 9, 28, 23, 59).getTime(), now)).toBe("2026-10-28 23:59");
  });
});
