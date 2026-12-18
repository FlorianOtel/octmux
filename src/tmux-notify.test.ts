import { describe, expect, test } from "bun:test";
import { TmuxNotifier, type TmuxExec } from "./tmux-notify.ts";

const PANE = "%7";
const TMUX_ENV = { TMUX: "/tmp/tmux-1000/default,1234,0", TMUX_PANE: PANE };

type Call = { file: string; args: string[] };

// Injected exec: records each call and answers from `focus` for the window_active query,
// and from `fail` for the notice. A failing exec rejects like a non-zero tmux exit.
function fakeTmux(options: { focus?: string; fail?: boolean } = {}): { exec: TmuxExec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: TmuxExec = async (file, args) => {
    calls.push({ file, args });
    if (options.fail) throw new Error("tmux exited 1");
    if (args.includes("#{window_active}")) return `${options.focus ?? "0"}\n`;
    return "";
  };
  return { exec, calls };
}

// Lets the fire-and-forget checks run to completion (the fake exec resolves without real I/O).
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function notices(calls: Call[]): Call[] {
  return calls.filter((c) => c.args.includes("-d"));
}

describe("TmuxNotifier: where it runs", () => {
  test("no tmux call outside tmux (TMUX and TMUX_PANE unset)", async () => {
    const { exec, calls } = fakeTmux();
    new TmuxNotifier({ enabled: true, env: {}, exec }).notifySubagent("general", "completed");
    await settle();
    expect(calls).toEqual([]);
  });

  test("no tmux call when only TMUX is set (no pane)", async () => {
    const { exec, calls } = fakeTmux();
    new TmuxNotifier({ enabled: true, env: { TMUX: TMUX_ENV.TMUX }, exec }).notifySubagent("general", "completed");
    await settle();
    expect(calls).toEqual([]);
  });

  test("no tmux call when the tmux guard is off (--no-tmux-guard)", async () => {
    const { exec, calls } = fakeTmux();
    new TmuxNotifier({ enabled: false, env: TMUX_ENV, exec }).notifySubagent("general", "completed");
    await settle();
    expect(calls).toEqual([]);
  });
});

describe("TmuxNotifier: focus and notice", () => {
  test("no notice when the window is active (window_active=1)", async () => {
    const { exec, calls } = fakeTmux({ focus: "1" });
    new TmuxNotifier({ enabled: true, env: TMUX_ENV, exec }).notifySubagent("general", "completed");
    await settle();
    expect(calls).toEqual([
      { file: "tmux", args: ["display-message", "-p", "-t", PANE, "#{window_active}"] },
    ]);
  });

  test("one notice when the session is idle and the window is not focused", async () => {
    const { exec, calls } = fakeTmux({ focus: "0" });
    new TmuxNotifier({ enabled: true, env: TMUX_ENV, exec }).notifySubagent("general", "completed");
    await settle();
    expect(notices(calls)).toEqual([
      {
        file: "tmux",
        args: ["display-message", "-d", "4000", "-t", PANE, "octmux: subagent general completed"],
      },
    ]);
  });

  test("a literal # in the text is doubled for tmux format expansion", async () => {
    const { exec, calls } = fakeTmux({ focus: "0" });
    new TmuxNotifier({ enabled: true, env: TMUX_ENV, exec }).notifySubagent("#{pane_pid}", undefined);
    await settle();
    expect(notices(calls)[0]!.args.at(-1)).toBe("octmux: subagent ##{pane_pid}");
  });

  test("failures are ignored: no throw, no notice", async () => {
    const { exec, calls } = fakeTmux({ fail: true });
    const notifier = new TmuxNotifier({ enabled: true, env: TMUX_ENV, exec });
    expect(() => notifier.notifySubagent("general", "completed")).not.toThrow();
    await settle();
    expect(calls.length).toBe(1);
    expect(notices(calls)).toEqual([]);
  });
});

describe("TmuxNotifier: rate limit (one notice per 2 s)", () => {
  test("a second notice within 2 s is dropped, one after 2 s is shown", async () => {
    const { exec, calls } = fakeTmux({ focus: "0" });
    let clock = 10_000;
    const notifier = new TmuxNotifier({ enabled: true, env: TMUX_ENV, exec, now: () => clock });
    notifier.notifySubagent("general", "completed");
    await settle();
    clock = 11_500;
    notifier.notifySubagent("explore", "completed");
    await settle();
    expect(notices(calls).length).toBe(1);
    clock = 12_000;
    notifier.notifySubagent("explore", "completed");
    await settle();
    expect(notices(calls).length).toBe(2);
    expect(notices(calls)[1]!.args.at(-1)).toBe("octmux: subagent explore completed");
  });

  test("two calls that arrive together give one notice", async () => {
    const { exec, calls } = fakeTmux({ focus: "0" });
    const notifier = new TmuxNotifier({ enabled: true, env: TMUX_ENV, exec, now: () => 0 });
    notifier.notifySubagent("general", "completed");
    notifier.notifySubagent("general", "completed");
    await settle();
    expect(notices(calls).length).toBe(1);
  });
});
