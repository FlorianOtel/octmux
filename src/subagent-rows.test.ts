/**
 * Tests for the plain subagent row helpers (src/subagent-rows.ts), Stage 15.11.
 */
import { describe, expect, test } from "bun:test";
import {
  clearToolStarted,
  removePlainRow,
  setToolStarted,
  touchPlainRow,
  upsertPlainRow,
  type PlainSubagentRow,
} from "./subagent-rows.ts";

const row = (sessionID: string, ts = 1): PlainSubagentRow => ({ sessionID, agent: "general", model: "p/m", lastActivityAt: ts });

describe("plain subagent rows (Stage 15.11)", () => {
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

describe("tool-in-flight map shared by plain and orchestra rows (Stage 15.15.1)", () => {
  test("setToolStarted adds an entry to an empty map, and replaces an entry with a new start time", () => {
    const added = setToolStarted({}, "a", 100);
    expect(added).toEqual({ a: 100 });
    expect(setToolStarted(added, "b", 200)).toEqual({ a: 100, b: 200 });
    expect(setToolStarted(added, "a", 150)).toEqual({ a: 150 });
  });

  test("setToolStarted returns the same map when the entry already has that start time", () => {
    const map = { a: 100 };
    expect(setToolStarted(map, "a", 100)).toBe(map);
  });

  test("setToolStarted with an undefined start clears the entry, and returns the same map when there is none", () => {
    const map = { a: 100, b: 200 };
    expect(setToolStarted(map, "a", undefined)).toEqual({ b: 200 });
    expect(map).toEqual({ a: 100, b: 200 });
    expect(setToolStarted(map, "zzz", undefined)).toBe(map);
  });

  test("clearToolStarted removes a present child, and returns the same map for an absent one", () => {
    const map = { a: 100, b: 200 };
    expect(clearToolStarted(map, "a")).toEqual({ b: 200 });
    expect(map).toEqual({ a: 100, b: 200 });
    expect(clearToolStarted(map, "zzz")).toBe(map);
  });
});
