import { describe, expect, test } from "bun:test";
import { RagnartWatcher, parseRagnartOutput, type RagnartExec } from "./ragnart-watch.ts";

const RENDERER = "/opt/placeholder/ragnart-statusline.sh";

type Call = { file: string; args: string[]; timeoutMs: number };

// Injected exec: records each call and answers with the next queued response.
// A response is a string (stdout) or an Error (process failure).
function fakeExec(responses: Array<string | Error>): { exec: RagnartExec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: RagnartExec = async (file, args, opts) => {
    calls.push({ file, args, timeoutMs: opts.timeoutMs });
    const next = responses.length > 1 ? responses.shift()! : responses[0];
    if (next instanceof Error) throw next;
    return next;
  };
  return { exec, calls };
}

// Lets queued promise callbacks run (the fake exec resolves without real I/O).
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function json(lines: unknown[]): string {
  return JSON.stringify({ mode: "notebook", grounding: "ok", lines });
}

function watcherWith(exec: RagnartExec, rendererPath: string | undefined = RENDERER): RagnartWatcher {
  return new RagnartWatcher({ rendererPath, cwd: "/work/dir", exec });
}

function collect(w: RagnartWatcher): Array<unknown> {
  const emitted: unknown[] = [];
  w.on("changed", (badge) => emitted.push(badge));
  return emitted;
}

describe("parseRagnartOutput", () => {
  test("returns the lines of a good payload", () => {
    expect(parseRagnartOutput(json(["RAGNART ▸ notebook", "  2 open"]))).toEqual({
      lines: ["RAGNART ▸ notebook", "  2 open"],
    });
  });

  test("returns null for empty or whitespace-only stdout", () => {
    expect(parseRagnartOutput("")).toBeNull();
    expect(parseRagnartOutput("  \n")).toBeNull();
  });

  test("returns null for bad JSON", () => {
    expect(parseRagnartOutput("{not json")).toBeNull();
  });

  test("returns null for a non-object root or a missing/non-array lines key", () => {
    expect(parseRagnartOutput("[]")).toBeNull();
    expect(parseRagnartOutput("null")).toBeNull();
    expect(parseRagnartOutput(`{"mode":"notebook"}`)).toBeNull();
    expect(parseRagnartOutput(`{"lines":"text"}`)).toBeNull();
  });

  test("returns null for an empty lines array or non-string entries", () => {
    expect(parseRagnartOutput(json([]))).toBeNull();
    expect(parseRagnartOutput(json(["ok", 3]))).toBeNull();
  });
});

describe("RagnartWatcher refresh", () => {
  test("parses a good renderer run and emits the lines", async () => {
    const { exec, calls } = fakeExec([json(["row one", "row two"])]);
    const w = watcherWith(exec);
    const emitted = collect(w);
    w.setOcSessionID("ses_abc");
    await settle();
    expect(emitted).toEqual([{ lines: ["row one", "row two"] }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe(RENDERER);
    expect(calls[0].args).toEqual(["--cwd", "/work/dir", "--session", "ses_abc", "--format", "json"]);
    expect(calls[0].timeoutMs).toBe(2000);
    w.dispose();
  });

  test("empty stdout, a failed exit, a timeout, and bad JSON all show no badge and do not throw", async () => {
    const failures: Array<string | Error> = [
      "",
      new Error("Command failed: exit 1"),
      Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }),
      "{oops",
    ];
    for (const failure of failures) {
      const { exec } = fakeExec([failure]);
      const w = watcherWith(exec);
      const emitted = collect(w);
      w.setOcSessionID("ses_abc");
      await settle();
      expect(emitted).toEqual([]);
      w.dispose();
    }
  });

  test("a failure after a good run clears the badge and emits null", async () => {
    const { exec } = fakeExec([json(["row"]), new Error("exit 2")]);
    const w = watcherWith(exec);
    const emitted = collect(w);
    w.setOcSessionID("ses_abc");
    await settle();
    await w.refresh();
    expect(emitted).toEqual([{ lines: ["row"] }, null]);
    w.dispose();
  });

  test("emits only when the lines change", async () => {
    const { exec } = fakeExec([json(["a"]), json(["a"]), json(["a", "b"]), json(["a", "b"])]);
    const w = watcherWith(exec);
    const emitted = collect(w);
    w.setOcSessionID("ses_abc");
    await settle();
    await w.refresh();
    await w.refresh();
    await w.refresh();
    expect(emitted).toEqual([{ lines: ["a"] }, { lines: ["a", "b"] }]);
    w.dispose();
  });

  test("with no renderer path the watcher never runs anything", async () => {
    const { exec, calls } = fakeExec([json(["row"])]);
    const w = new RagnartWatcher({ rendererPath: undefined, cwd: "/work/dir", exec });
    const emitted = collect(w);
    w.start();
    w.setOcSessionID("ses_abc");
    await settle();
    expect(calls).toHaveLength(0);
    expect(emitted).toEqual([]);
    w.dispose();
  });

  test("no session id means no run and no badge", async () => {
    const { exec, calls } = fakeExec([json(["row"])]);
    const w = watcherWith(exec);
    const emitted = collect(w);
    w.refresh();
    w.setOcSessionID("");
    await settle();
    expect(calls).toHaveLength(0);
    expect(emitted).toEqual([]);
    w.dispose();
  });
});

describe("RagnartWatcher session changes", () => {
  test("a new session id refreshes at once with the new id", async () => {
    const { exec, calls } = fakeExec([json(["first"]), json(["second"])]);
    const w = watcherWith(exec);
    const emitted = collect(w);
    w.setOcSessionID("ses_one");
    await settle();
    w.setOcSessionID("ses_two");
    await settle();
    expect(calls.map((c) => c.args[3])).toEqual(["ses_one", "ses_two"]);
    expect(emitted).toEqual([{ lines: ["first"] }, { lines: ["second"] }]);
    w.dispose();
  });

  test("setting the same session id again does not run the renderer", async () => {
    const { exec, calls } = fakeExec([json(["row"])]);
    const w = watcherWith(exec);
    w.setOcSessionID("ses_one");
    await settle();
    w.setOcSessionID("ses_one");
    await settle();
    expect(calls).toHaveLength(1);
    w.dispose();
  });

  test("a session change during a run drops the stale answer and reruns for the new session", async () => {
    const calls: string[] = [];
    let release: (() => void) | null = null;
    const exec: RagnartExec = (_file, args) => {
      const session = args[3];
      calls.push(session);
      if (session === "ses_one") {
        return new Promise((resolve) => {
          release = () => resolve(json(["stale for one"]));
        });
      }
      return Promise.resolve(json(["fresh for two"]));
    };
    const w = watcherWith(exec);
    const emitted = collect(w);
    w.setOcSessionID("ses_one");
    w.setOcSessionID("ses_two");
    await settle();
    (release as unknown as () => void)();
    await settle();
    expect(calls).toEqual(["ses_one", "ses_two"]);
    expect(emitted).toEqual([{ lines: ["fresh for two"] }]);
    w.dispose();
  });
});

describe("RagnartWatcher setCwd", () => {
  test("the next renderer run uses the new --cwd", async () => {
    const { exec, calls } = fakeExec([json(["row"])]);
    const w = watcherWith(exec);
    w.setOcSessionID("ses_one");
    await settle();
    w.setCwd("/moved/dir");
    await settle();
    expect(calls.map((c) => c.args[1])).toEqual(["/work/dir", "/moved/dir"]);
    w.dispose();
  });

  test("a change re-renders at once, without waiting for the poll", async () => {
    const { exec, calls } = fakeExec([json(["first"]), json(["second"])]);
    const w = watcherWith(exec);
    const emitted = collect(w);
    w.setOcSessionID("ses_one");
    await settle();
    w.setCwd("/moved/dir");
    await settle();
    expect(calls).toHaveLength(2);
    expect(emitted).toEqual([{ lines: ["first"] }, { lines: ["second"] }]);
    w.dispose();
  });

  test("setting the same directory again does not run the renderer", async () => {
    const { exec, calls } = fakeExec([json(["row"])]);
    const w = watcherWith(exec);
    w.setOcSessionID("ses_one");
    await settle();
    w.setCwd("/moved/dir");
    await settle();
    w.setCwd("/moved/dir");
    await settle();
    expect(calls).toHaveLength(2);
    w.dispose();
  });

  test("setCwd(undefined) restores the construction cwd", async () => {
    const { exec, calls } = fakeExec([json(["row"])]);
    const w = watcherWith(exec);
    w.setOcSessionID("ses_one");
    await settle();
    w.setCwd("/moved/dir");
    await settle();
    w.setCwd(undefined);
    await settle();
    expect(calls.map((c) => c.args[1])).toEqual(["/work/dir", "/moved/dir", "/work/dir"]);
    w.dispose();
  });

  test("setCwd(undefined) before any move does not run the renderer", async () => {
    const { exec, calls } = fakeExec([json(["row"])]);
    const w = watcherWith(exec);
    w.setOcSessionID("ses_one");
    await settle();
    w.setCwd(undefined);
    await settle();
    expect(calls).toHaveLength(1);
    w.dispose();
  });
});
