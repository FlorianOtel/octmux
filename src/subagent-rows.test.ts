/**
 * Tests for the plain subagent row helpers (src/subagent-rows.ts), Stage 15.11.
 */
import { describe, expect, test } from "bun:test";
import { addPlainRow, removePlainRow, touchPlainRow, upsertPlainRow, type PlainSubagentRow } from "./subagent-rows.ts";

const row = (sessionID: string, ts = 1): PlainSubagentRow => ({ sessionID, agent: "general", model: "p/m", lastActivityAt: ts });

describe("plain subagent rows (Stage 15.11)", () => {
  test("addPlainRow appends a new child and keeps an existing one as the same array", () => {
    const rows = addPlainRow([], row("a"));
    expect(rows.map((r) => r.sessionID)).toEqual(["a"]);
    expect(addPlainRow(rows, row("a", 9))).toBe(rows);
    expect(addPlainRow(rows, row("b")).map((r) => r.sessionID)).toEqual(["a", "b"]);
  });

  test("removePlainRow drops the ended child, and returns the same array when none matches", () => {
    const rows = [row("a"), row("b")];
    expect(removePlainRow(rows, "a").map((r) => r.sessionID)).toEqual(["b"]);
    expect(removePlainRow(rows, "zzz")).toBe(rows);
  });

  test("touchPlainRow bumps only the matching row's activity time", () => {
    const rows = [row("a", 1), row("b", 1)];
    const next = touchPlainRow(rows, "b", 50);
    expect(next.map((r) => r.lastActivityAt)).toEqual([1, 50]);
    expect(rows[1].lastActivityAt).toBe(1);
    expect(touchPlainRow(rows, "zzz", 50)).toBe(rows);
  });
});

describe("upsert of a background subagent's row (Stage 15.12)", () => {
  test("upsertPlainRow adds a new child, and refreshes the agent and description of a listed one", () => {
    const rows = upsertPlainRow([], { ...row("a", 5), agent: "General" });
    expect(rows).toHaveLength(1);
    const refreshed = upsertPlainRow(rows, { ...row("a", 9), agent: "General", description: "Reply CAP-OK" });
    expect(refreshed[0]).toEqual({ ...row("a", 5), agent: "General", description: "Reply CAP-OK" });
    expect(upsertPlainRow(refreshed, { ...row("a", 9), agent: "General", description: "Reply CAP-OK" })).toBe(refreshed);
  });
});
