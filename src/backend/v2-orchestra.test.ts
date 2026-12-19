import { describe, expect, test } from "bun:test";
import { ORCHESTRA_STALE_MS, parseOrchestraMetadata } from "./v2-orchestra.ts";

// The orchestra metadata contract (src/backend/v2-orchestra.ts): what oconona writes to the
// harness session's `metadata.orchestra`, and what octmux shows for it.

const NOW = 1_800_000_000_000;

function meta(entry: Record<string, unknown>): Record<string, unknown> {
  return { orchestra: { version: 1, mode: "brain", title: "orchestra full - task", active: true, updatedAt: NOW, ...entry } };
}

describe("parseOrchestraMetadata", () => {
  test("an active brain entry gives the badge state with the session model", () => {
    expect(parseOrchestraMetadata(meta({}), NOW)).toEqual({
      active: true,
      mode: "brain",
      title: "orchestra full - task",
      parserWarnings: [],
    });
  });

  test("a duo entry keeps its mode; parser warnings are passed through", () => {
    const state = parseOrchestraMetadata(
      meta({ mode: "duo", title: "orchestra light - x", parserWarnings: [{ code: "snapshot_missing", message: "m" }] }),
      NOW,
    );
    expect(state).toEqual({
      active: true,
      mode: "duo",
      title: "orchestra light - x",
      parserWarnings: [{ code: "snapshot_missing", message: "m" }],
    });
  });

  test("the title is truncated to 48 characters, and an empty title gets a mode default", () => {
    expect(parseOrchestraMetadata(meta({ title: "x".repeat(80) }), NOW)?.title).toBe("x".repeat(48));
    expect(parseOrchestraMetadata(meta({ title: "  " }), NOW)?.title).toBe("orchestra full - brain");
    expect(parseOrchestraMetadata(meta({ mode: "duo", title: "" }), NOW)?.title).toBe("orchestra light - duo");
  });

  test("no metadata, no orchestra key, or a non-object entry gives null", () => {
    expect(parseOrchestraMetadata(undefined, NOW)).toBeNull();
    expect(parseOrchestraMetadata({ other: 1 }, NOW)).toBeNull();
    expect(parseOrchestraMetadata({ orchestra: "brain" }, NOW)).toBeNull();
  });

  test("an inactive entry is returned with active: false and its outcome (oconona's final write)", () => {
    const state = parseOrchestraMetadata(
      meta({ active: false, outcome: "pass", parserWarnings: [{ code: "snapshot_missing", message: "m" }] }),
      NOW,
    );
    expect(state).toEqual({
      active: false,
      mode: "brain",
      title: "orchestra full - task",
      parserWarnings: [{ code: "snapshot_missing", message: "m" }],
      outcome: "pass",
    });
  });

  test("a non-boolean active gives null; an empty or non-string outcome is dropped", () => {
    expect(parseOrchestraMetadata(meta({ active: "true" }), NOW)).toBeNull();
    expect(parseOrchestraMetadata(meta({ active: undefined }), NOW)).toBeNull();
    expect(parseOrchestraMetadata(meta({ active: false, outcome: "" }), NOW)).not.toHaveProperty("outcome");
    expect(parseOrchestraMetadata(meta({ active: false, outcome: 3 }), NOW)).not.toHaveProperty("outcome");
  });

  test("a malformed mode or title gives null", () => {
    expect(parseOrchestraMetadata(meta({ mode: "solo" }), NOW)).toBeNull();
    expect(parseOrchestraMetadata(meta({ title: 42 }), NOW)).toBeNull();
  });

  test("an entry older than 24 h is ignored; a missing updatedAt is accepted", () => {
    expect(parseOrchestraMetadata(meta({ updatedAt: NOW - ORCHESTRA_STALE_MS - 1 }), NOW)).toBeNull();
    expect(parseOrchestraMetadata(meta({ updatedAt: NOW - ORCHESTRA_STALE_MS + 1000 }), NOW)).not.toBeNull();
    expect(parseOrchestraMetadata(meta({ updatedAt: undefined }), NOW)).not.toBeNull();
  });

  test("unknown fields and a newer version are tolerated; malformed warnings are dropped", () => {
    const state = parseOrchestraMetadata(
      meta({ version: 7, extra: { a: 1 }, parserWarnings: [{ code: "ok", message: "fine" }, { code: 1 }, "bad"] }),
      NOW,
    );
    expect(state?.parserWarnings).toEqual([{ code: "ok", message: "fine" }]);
  });
});

// Stage 15.15 (B1): the worker list. Synthetic IDs only.
describe("parseOrchestraMetadata workers", () => {
  const RUNNING = {
    sessionID: "ses_worker_1",
    parentID: "ses_harness",
    agent: "planner",
    model: { providerID: "amazon-bedrock-eu", id: "claude-sonnet-5-5" },
    tokens: { input: 100, output: 20, cacheRead: 30, cacheWrite: 4, total: 154 },
    cost: 0.5,
    startedAt: NOW - 60_000,
    endedAt: null,
    state: "running",
    activity: "  Reading oc-db.py script  ",
    context: { used: 88_000 },
  };

  test("a well-formed running worker is kept with its fields, and its activity is trimmed", () => {
    const state = parseOrchestraMetadata(meta({ workers: [RUNNING] }), NOW);
    expect(state?.workers).toEqual([
      {
        sessionID: "ses_worker_1",
        parentID: "ses_harness",
        agent: "planner",
        model: { providerID: "amazon-bedrock-eu", id: "claude-sonnet-5-5" },
        tokens: { input: 100, output: 20, cacheRead: 30, cacheWrite: 4, total: 154 },
        cost: 0.5,
        startedAt: NOW - 60_000,
        endedAt: null,
        state: "running",
        activity: "Reading oc-db.py script",
        context: { used: 88_000 },
      },
    ]);
  });

  test("entries that are not objects, or lack a sessionID, a valid state or a startedAt, are dropped", () => {
    const state = parseOrchestraMetadata(
      meta({
        workers: [
          "not an object",
          null,
          { ...RUNNING, sessionID: "" },
          { ...RUNNING, sessionID: undefined },
          { ...RUNNING, state: "paused" },
          { ...RUNNING, startedAt: undefined },
          RUNNING,
        ],
      }),
      NOW,
    );
    expect(state?.workers?.map((w) => w.sessionID)).toEqual(["ses_worker_1"]);
  });

  test("a non-array workers value gives no list, and an empty array gives an empty list", () => {
    expect(parseOrchestraMetadata(meta({ workers: "nope" }), NOW)).not.toHaveProperty("workers");
    expect(parseOrchestraMetadata(meta({ workers: [] }), NOW)?.workers).toEqual([]);
  });

  test("missing or malformed fields default: tokens and cost to 0, model and endedAt to null, agent to empty", () => {
    const state = parseOrchestraMetadata(
      meta({
        workers: [{ sessionID: "ses_w", startedAt: NOW, state: "completed", tokens: { input: -4, output: "x" }, cost: NaN, model: { providerID: 3 }, endedAt: "later", activity: "   ", context: { used: -1 } }],
      }),
      NOW,
    );
    expect(state?.workers).toEqual([
      {
        sessionID: "ses_w",
        parentID: "",
        agent: "",
        model: null,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        cost: 0,
        startedAt: NOW,
        endedAt: null,
        state: "completed",
      },
    ]);
  });

  test("tokens.total falls back to the sum of the four parts when it is absent", () => {
    const state = parseOrchestraMetadata(
      meta({ workers: [{ ...RUNNING, tokens: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 } }] }),
      NOW,
    );
    expect(state?.workers?.[0].tokens.total).toBe(20);
  });
});
