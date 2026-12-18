import { describe, expect, test } from "bun:test";
import { OrchestraWatcher, activityForTool, type OrchestraBadge } from "./orchestra-watch.ts";
import type { Backend, OrchestraState, WorkerInfo } from "./backend/types.ts";

// Stage 15.15 (B2): the badge's rows come from the run state (`metadata.orchestra`: the workers list, startedAt,
// the harness tokens and latest tool step). These tests feed the state in and never call the notifySubagent* methods.
// Synthetic IDs only.

type State = Awaited<ReturnType<Backend["getOrchestraState"]>>;

const NOW = Date.now();

function worker(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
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
    ...overrides,
  };
}

const ACTIVE: NonNullable<State> = {
  active: true,
  mode: "brain",
  title: "orchestra full - task",
  parserWarnings: [],
  model: { providerID: "amazon-bedrock-eu", id: "claude-opus-5-5" },
};

/** A backend whose state per session can be changed between refreshes. Limits: 1M for the 5.x IDs, 200K otherwise. */
function backendWith(states: Record<string, State>): { backend: Backend; states: Record<string, State> } {
  const backend: any = {
    getOrchestraState: async (sessionID: string) => states[sessionID] ?? null,
    listProviders: async () => ({
      data: {
        all: [
          {
            id: "amazon-bedrock-eu",
            models: {
              "claude-sonnet-5-5": { id: "claude-sonnet-5-5", name: "Sonnet 5.5", limit: { context: 1_000_000 } },
              "claude-opus-5-5": { id: "claude-opus-5-5", name: "Opus 5.5", limit: { context: 1_000_000 } },
            },
          },
        ],
        connected: ["amazon-bedrock-eu"],
      },
    }),
  };
  return { backend: backend as Backend, states };
}

/**
 * Sets the watcher's session and reads its state once more. `setOcSessionID` starts a refresh of its own, and a refresh
 * that overlaps an in-flight one returns at once (`refreshInFlight`), so the wait comes first.
 */
async function openSession(w: OrchestraWatcher, sessionID: string): Promise<void> {
  w.setOcSessionID(sessionID);
  while ((w as any).refreshInFlight) await new Promise((resolve) => setTimeout(resolve, 0));
  await w.refresh();
}

function badgeOf(w: OrchestraWatcher): NonNullable<OrchestraBadge> {
  const badge = w.getBadge();
  if (badge === null) throw new Error("expected a badge");
  return badge;
}

describe("activityForTool (the main row's activity, as oconona synthesises it)", () => {
  test("reads, edits, shell, search and dispatch name the file or command", () => {
    expect(activityForTool("read", { filePath: "/x/y/oc-db.py" })).toBe("Reading oc-db.py");
    expect(activityForTool("edit", { file_path: "/x/app.ts" })).toBe("Editing app.ts");
    expect(activityForTool("bash", { command: "ls   -la\n/tmp" })).toBe("Running ls -la");
    expect(activityForTool("grep", { pattern: "needle" })).toBe("Searching needle");
    expect(activityForTool("subagent", { agent: "actor" })).toBe("Dispatching actor");
  });

  test("a shell step shows its first command, without leading cd or env assignments", () => {
    expect(activityForTool("shell", { command: "cd /srv/project-a && git status" })).toBe("Running git status");
    expect(activityForTool("bash", { command: 'cd "/a b" ; ls -la src' })).toBe("Running ls -la src");
    expect(activityForTool("bash", { command: "cd /x &&\ncd /y && npm test" })).toBe("Running npm test");
    expect(activityForTool("bash", { command: 'FOO=1 BAR="x y" npm test' })).toBe("Running npm test");
    expect(activityForTool("bash", { command: "cd /x &&" })).toBe("Running command");
    expect(activityForTool("bash", { command: "" })).toBe("Running command");
  });

  test("a long shell command is cut at a word boundary to at most 40 characters, ending with an ellipsis", () => {
    const text = activityForTool("bash", { command: "git log --oneline --decorate --graph --all --since=2020-01-01" });
    expect(text).toBe("Running git log --oneline --decorate --graph…");
    expect(Array.from(text.slice("Running ".length)).length).toBeLessThanOrEqual(40);
    // The first word is kept whole when the cut would land on a separator right after it.
    const word = "x".repeat(34);
    expect(activityForTool("bash", { command: `${word} && yyyy zzzz wwww qqqq rrrr` })).toBe(`Running ${word}…`);
    // A first word longer than the limit is cut.
    expect(activityForTool("bash", { command: "y".repeat(60) })).toBe(`Running ${"y".repeat(39)}…`);
  });

  test("a shell command never ends with a dangling separator", () => {
    expect(activityForTool("bash", { command: "git add -A &&\n  git commit -m x" })).toBe("Running git add -A");
    expect(activityForTool("bash", { command: "make |" })).toBe("Running make");
  });

  test("a missing input falls back to the bare verb, and an unknown tool is title-cased", () => {
    expect(activityForTool("read", {})).toBe("Reading file");
    expect(activityForTool("lsp_hover", {})).toBe("Lsp Hover");
    expect(activityForTool("todowrite", {})).toBe("Updating plan");
  });
});

describe("OrchestraWatcher badge rows from the run state", () => {
  test("the badge has a main row from the harness state, and one row per running worker", async () => {
    const { backend, states } = backendWith({
      ses_a: {
        ...ACTIVE,
        startedAt: NOW - 10 * 60_000,
        tokens: 206_000,
        latestTool: { name: "subagent", input: { agent: "planner" } },
        workers: [worker()],
      },
    });
    const w = new OrchestraWatcher(backend);
    await openSession(w, "ses_a");
    const badge = badgeOf(w);
    expect(badge.mode).toBe("brain");
    expect(badge.model).toEqual({ providerID: "amazon-bedrock-eu", id: "claude-opus-5-5" });
    expect(badge.main).toEqual({ activity: "Dispatching planner", startedAt: NOW - 10 * 60_000, tokens: 206_000 });
    expect(badge.workers).toHaveLength(1);
    expect(badge.workers[0]).toMatchObject({
      sessionID: "ses_worker_1",
      role: "planner",
      model: { providerID: "amazon-bedrock-eu", id: "claude-sonnet-5-5" },
      activity: "Reading oc-db.py script",
      used: 88_000,
      limit: 1_000_000,
      tokens: 154,
    });
    expect(states.ses_a).toBeDefined();
  });

  test("completed and failed workers are not shown", async () => {
    const { backend } = backendWith({
      ses_a: {
        ...ACTIVE,
        workers: [
          worker({ sessionID: "ses_done", state: "completed", endedAt: NOW }),
          worker({ sessionID: "ses_failed", state: "failed", endedAt: NOW }),
          worker({ sessionID: "ses_live", state: "running" }),
        ],
      },
    });
    const w = new OrchestraWatcher(backend);
    await openSession(w, "ses_a");
    expect(badgeOf(w).workers.map((r) => r.sessionID)).toEqual(["ses_live"]);
  });

  test("a worker without a model gets no limit; a worker without context gets no used figure", async () => {
    const { backend } = backendWith({
      ses_a: { ...ACTIVE, workers: [worker({ model: null, context: undefined, activity: undefined })] },
    });
    const w = new OrchestraWatcher(backend);
    await openSession(w, "ses_a");
    const row = badgeOf(w).workers[0];
    expect(row.limit).toBeUndefined();
    expect(row.used).toBeUndefined();
    expect(row.activity).toBeUndefined();
    expect(row.model).toBeNull();
  });

  test("a grandchild worker (parent is another worker) is shown like any running worker", async () => {
    const { backend } = backendWith({
      ses_a: { ...ACTIVE, workers: [worker({ sessionID: "ses_grand", parentID: "ses_worker_1", agent: "researcher" })] },
    });
    const w = new OrchestraWatcher(backend);
    await openSession(w, "ses_a");
    expect(badgeOf(w).workers.map((r) => r.role)).toEqual(["researcher"]);
  });

  test("a null state clears the badge", async () => {
    const { backend, states } = backendWith({ ses_a: { ...ACTIVE, workers: [worker()] } });
    const w = new OrchestraWatcher(backend);
    await openSession(w, "ses_a");
    expect(w.getBadge()).not.toBeNull();
    states.ses_a = null;
    await w.refresh();
    expect(w.getBadge()).toBeNull();
  });

  test("the rows follow each poll: a worker that finishes leaves the next badge", async () => {
    const { backend, states } = backendWith({ ses_a: { ...ACTIVE, workers: [worker()] } });
    const w = new OrchestraWatcher(backend);
    await openSession(w, "ses_a");
    expect(badgeOf(w).workers).toHaveLength(1);
    states.ses_a = { ...ACTIVE, workers: [worker({ state: "completed", endedAt: NOW })] };
    await w.refresh();
    expect(badgeOf(w).workers).toHaveLength(0);
  });

  test("the subagent events do not add or remove rows: the rows come from the state alone", async () => {
    const { backend } = backendWith({ ses_a: { ...ACTIVE, workers: [] } });
    const w = new OrchestraWatcher(backend);
    await openSession(w, "ses_a");
    w.notifySubagentStarted("ses_event_child", "explore", "p/m", "scan");
    w.notifySubagentActivity("ses_event_child", NOW);
    w.notifySubagentEnded("ses_event_child");
    expect(badgeOf(w).workers).toEqual([]);
  });

  test("a state with no workers list shows the main row only", async () => {
    const { backend } = backendWith({ ses_a: { ...ACTIVE } });
    const w = new OrchestraWatcher(backend);
    await openSession(w, "ses_a");
    expect(badgeOf(w).workers).toEqual([]);
    expect(badgeOf(w).main).toEqual({});
  });
});

describe("OrchestraWatcher change detection", () => {
  test("a refresh with the same content does not emit, even when the timestamps differ", async () => {
    const { backend } = backendWith({ ses_a: { ...ACTIVE, workers: [worker()] } });
    const w = new OrchestraWatcher(backend);
    let changed = 0;
    w.on("changed", () => { changed += 1; });
    await openSession(w, "ses_a");
    const first = changed;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await w.refresh();
    expect(first).toBe(1);
    expect(changed).toBe(1);
  });

  test("a worker's activity text change emits", async () => {
    const { backend, states } = backendWith({ ses_a: { ...ACTIVE, workers: [worker()] } });
    const w = new OrchestraWatcher(backend);
    let changed = 0;
    w.on("changed", () => { changed += 1; });
    await openSession(w, "ses_a");
    states.ses_a = { ...ACTIVE, workers: [worker({ activity: "Editing app.ts" })] };
    await w.refresh();
    expect(changed).toBe(2);
    expect(badgeOf(w).workers[0].activity).toBe("Editing app.ts");
  });

  test("notifyParentActivity bumps the main row's timestamp and emits a new object", async () => {
    const { backend } = backendWith({ ses_a: { ...ACTIVE } });
    const w = new OrchestraWatcher(backend);
    await openSession(w, "ses_a");
    const before = w.getBadge();
    let emitted: OrchestraBadge = null;
    w.on("changed", (b) => { emitted = b; });
    w.notifyParentActivity(12345);
    expect(badgeOf(w).lastActivityAt).toBe(12345);
    expect(emitted).not.toBe(before);
  });
});

describe("OrchestraWatcher.refresh (backend-driven state)", () => {
  test("builds the badge from the backend state, with the display name for the parent label", async () => {
    const { backend } = backendWith({ ses_a: { ...ACTIVE, model: { providerID: "sohoai", id: "glm-5.3-flash" } } });
    const w = new OrchestraWatcher(backend);
    await openSession(w, "ses_a");
    const badge = badgeOf(w);
    expect(badge.title).toBe("orchestra full - task");
    expect(badge.parentModelRaw).toBe("sohoai/glm-5.3-flash");
  });

  test("a result for a session the REPL has left is dropped", async () => {
    let release!: (s: State) => void;
    const { backend } = backendWith({});
    backend.getOrchestraState = (sessionID: string) =>
      sessionID === "ses_old" ? new Promise<State>((r) => { release = r; }) : Promise.resolve(null);
    const w = new OrchestraWatcher(backend);
    w.setOcSessionID("ses_old");
    const pending = w.refresh();
    (w as any).refreshInFlight = false; // let the switch's own refresh run
    w.setOcSessionID("ses_new");
    release(ACTIVE);
    await pending;
    expect(w.getBadge()).toBeNull();
  });
});

describe("OrchestraWatcher run-ended (A5: final state of a finished run)", () => {
  function watcherWith(states: Record<string, State>): { w: OrchestraWatcher; ended: unknown[] } {
    const backend: any = { getOrchestraState: async (id: string) => states[id] ?? null, listProviders: async () => ({}) };
    const w = new OrchestraWatcher(backend);
    const ended: unknown[] = [];
    w.on("run-ended", (e) => ended.push(e));
    return { w, ended };
  }

  test("active then inactive emits one run-ended with outcome and warnings, and clears the badge", async () => {
    const states: Record<string, State> = { ses_a: { ...ACTIVE, workers: [] } };
    const { w, ended } = watcherWith(states);
    await openSession(w, "ses_a");
    expect(w.getBadge()).not.toBeNull();
    states.ses_a = { ...ACTIVE, active: false, outcome: "pass", parserWarnings: [{ code: "c", message: "m" }] };
    await w.refresh();
    await w.refresh();
    expect(w.getBadge()).toBeNull();
    expect(ended).toEqual([{ mode: "brain", outcome: "pass", parserWarnings: [{ code: "c", message: "m" }] }]);
  });

  test("an inactive state never preceded by an active one emits nothing", async () => {
    const { w, ended } = watcherWith({ ses_a: { ...ACTIVE, active: false, outcome: "pass" } });
    await openSession(w, "ses_a");
    expect(ended).toEqual([]);
    expect(w.getBadge()).toBeNull();
  });

  test("an active run in one session and an inactive state in another emit nothing", async () => {
    const { w, ended } = watcherWith({ ses_a: ACTIVE, ses_b: { ...ACTIVE, active: false } });
    await openSession(w, "ses_a");
    w.setOcSessionID("ses_b");
    await w.refresh();
    expect(ended).toEqual([]);
  });
});
