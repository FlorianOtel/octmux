import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deriveProjectName,
  abandonHint,
  formatRunEnded,
  resolveSendModel,
  pickSendModel,
  prettyModelName,
  formatElapsedHuman,
  formatTokensCompact,
  formatOrchestraRowDetail,
} from "./formatters.ts";
import type { OrchestraBadge } from "../orchestra-watch.ts";
import type { Backend } from "../backend/types.ts";

// fetchGitBranch runs while Ink is mounted. Any stderr the git child writes
// reaches the real terminal, so the contract is: no stderr output at all.
//
// The check runs in a child bun process whose cwd is a fresh non-git temp dir.
// The child's stderr is a pipe owned by this test, so git's "fatal: not a git
// repository" line (if it were leaked) is captured here instead of the runner's
// terminal. The child gets an isolated HOME and a GIT_CEILING_DIRECTORIES that
// stops git searching above the temp dir, so no real repo or $HOME config leaks in.

const formattersPath = join(import.meta.dir, "formatters.ts");

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("fetchGitBranch", () => {
  test("outside a git repo returns empty string and writes nothing to stderr", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "octmux-fetchgitbranch-"));
    tempDirs.push(tmpRoot);
    const nonGitDir = join(tmpRoot, "not-a-repo");
    const isolatedHome = join(tmpRoot, "home");
    // mkdtemp above creates tmpRoot; create the two subdirs the child uses.
    await Bun.write(join(nonGitDir, ".keep"), "");
    await Bun.write(join(isolatedHome, ".keep"), "");

    const script =
      `import { fetchGitBranch } from ${JSON.stringify(formattersPath)};` +
      `const branch = await fetchGitBranch();` +
      `process.stdout.write(JSON.stringify(branch));`;

    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: nonGitDir,
      env: {
        ...process.env,
        HOME: isolatedHome,
        GIT_CEILING_DIRECTORIES: tmpRoot,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(exitCode).toBe(0);
    expect(stdout).toBe('""');
    expect(stderr).toBe("");
  });
});

describe("deriveProjectName", () => {
  test("returns the last segment of a normal path", () => {
    expect(deriveProjectName("/home/u/projects/octmux")).toBe("octmux");
  });

  test("ignores a trailing slash", () => {
    expect(deriveProjectName("/home/u/projects/octmux/")).toBe("octmux");
  });

  test("returns empty string for the filesystem root", () => {
    expect(deriveProjectName("/")).toBe("");
  });
});

describe("abandonHint", () => {
  // Minimal OrchestraBadge fixture: only the required fields of the type in src/orchestra-watch.ts.
  const badgeFor = (mode: "brain" | "duo"): OrchestraBadge => ({
    mode,
    title: "fixture",
    lastActivityAt: 0,
    main: {},
    workers: [],
  });

  test("returns empty string when no orchestra run is active", () => {
    expect(abandonHint(null)).toBe("");
  });

  test("brain badge names /brain-abandon with the exact v1 wording", () => {
    expect(abandonHint(badgeFor("brain"))).toBe(" — run /brain-abandon to clean up the session");
  });

  test("duo badge names /duo-abandon", () => {
    expect(abandonHint(badgeFor("duo"))).toBe(" — run /duo-abandon to clean up the session");
  });
});

// ─── Stage 15.15 (B3): orchestra row formatters ───

describe("prettyModelName (Stage 15.15 additions)", () => {
  test("the 5.x orchestra IDs get their short names", () => {
    expect(prettyModelName("claude-opus-5-5")).toBe("Opus 5.5");
    expect(prettyModelName("claude-sonnet-5-5")).toBe("Sonnet 5.5");
    expect(prettyModelName("claude-haiku-5-5")).toBe("Haiku 5.5");
    expect(prettyModelName("claude-opus-5")).toBe("Opus 5");
    expect(prettyModelName("claude-sonnet-5")).toBe("Sonnet 5");
    expect(prettyModelName("claude-fable-5-1")).toBe("Fable 5.1");
  });

  test("a regional or global inference-profile prefix names the same model", () => {
    expect(prettyModelName("eu.claude-opus-5-5")).toBe("Opus 5.5");
    expect(prettyModelName("us.claude-sonnet-5-5")).toBe("Sonnet 5.5");
    expect(prettyModelName("global.claude-haiku-5-5")).toBe("Haiku 5.5");
  });

  test("the existing entries are unchanged, and an unknown ID is returned as-is", () => {
    expect(prettyModelName("claude-sonnet-4-6")).toBe("Sonnet 4.6");
    expect(prettyModelName("claude-fable-5")).toBe("Fable 5");
    expect(prettyModelName("glm-5.3-flash")).toBe("glm-5.3-flash");
  });
});

describe("prettyModelName (Bedrock IDs: regional prefix, vendor segment, version suffix)", () => {
  test("eu. with the anthropic. vendor segment renders the short name", () => {
    expect(prettyModelName("eu.anthropic.claude-opus-5-5")).toBe("Opus 5.5");
    expect(prettyModelName("eu.anthropic.claude-haiku-5-5")).toBe("Haiku 5.5");
    expect(prettyModelName("eu.anthropic.claude-sonnet-5-5")).toBe("Sonnet 5.5");
  });

  test("us., global. and apac. prefixes with the vendor segment", () => {
    expect(prettyModelName("us.anthropic.claude-sonnet-5-5")).toBe("Sonnet 5.5");
    expect(prettyModelName("global.anthropic.claude-opus-5-5")).toBe("Opus 5.5");
    expect(prettyModelName("apac.anthropic.claude-haiku-5-5")).toBe("Haiku 5.5");
  });

  test("a plain anthropic. vendor segment without a region", () => {
    expect(prettyModelName("anthropic.claude-opus-5-5")).toBe("Opus 5.5");
    expect(prettyModelName("anthropic.claude-sonnet-4-6")).toBe("Sonnet 4.6");
  });

  test("a trailing Bedrock version suffix (-v1:0 or :0) is dropped before lookup", () => {
    expect(prettyModelName("eu.anthropic.claude-opus-5-5-v1:0")).toBe("Opus 5.5");
    expect(prettyModelName("global.anthropic.claude-haiku-5-5-v1:0")).toBe("Haiku 5.5");
    expect(prettyModelName("claude-sonnet-5-5:0")).toBe("Sonnet 5.5");
  });

  test("an unknown Bedrock ID still falls back to the input as-is", () => {
    expect(prettyModelName("eu.anthropic.claude-unknown-9-9")).toBe("eu.anthropic.claude-unknown-9-9");
  });
});

describe("formatElapsedHuman", () => {
  test("seconds under a minute, minutes and seconds under an hour, hours and minutes from an hour on", () => {
    expect(formatElapsedHuman(45_000)).toBe("45s");
    expect(formatElapsedHuman(589_000)).toBe("9m 49s");
    expect(formatElapsedHuman(9 * 60_000 + 5_000)).toBe("9m 05s");
    expect(formatElapsedHuman(3_900_000)).toBe("1h 05m");
  });

  test("zero and negative input read as 0s", () => {
    expect(formatElapsedHuman(0)).toBe("0s");
    expect(formatElapsedHuman(-500)).toBe("0s");
  });
});

describe("formatTokensCompact", () => {
  test("lower-case, one decimal for thousands and millions, integers below 1000", () => {
    expect(formatTokensCompact(950)).toBe("950");
    expect(formatTokensCompact(206_000)).toBe("206.0k");
    expect(formatTokensCompact(1_800_000)).toBe("1.8m");
    expect(formatTokensCompact(1_234)).toBe("1.2k");
  });

  test("a value that would round up to 1000.0k reads as millions", () => {
    expect(formatTokensCompact(999_960)).toBe("1.0m");
  });
});

describe("formatOrchestraRowDetail", () => {
  const NOW = 1_800_000_000_000;

  test("all parts, in the final order, joined with ' · '", () => {
    expect(
      formatOrchestraRowDetail(
        {
          model: { providerID: "amazon-bedrock-eu", id: "claude-sonnet-5-5" },
          activity: "Reading oc-db.py script",
          used: 88_000,
          limit: 1_000_000,
          startedAt: NOW - 589_000,
          tokens: 206_000,
        },
        NOW,
      ),
    ).toBe("amazon-bedrock-eu/Sonnet 5.5 · Reading oc-db.py script · ctx 88K/1M (9%) · 9m 49s · 206.0k tok");
  });

  test("a missing part is left out cleanly, with no dangling separator", () => {
    expect(formatOrchestraRowDetail({ model: null }, NOW)).toBe("Working…");
    expect(formatOrchestraRowDetail({ activity: "   ", startedAt: NOW - 45_000 }, NOW)).toBe("Working… · 45s");
    expect(formatOrchestraRowDetail({ used: 500 }, NOW)).toBe("Working… · ctx 500");
    expect(formatOrchestraRowDetail({ used: 500, limit: 0 }, NOW)).toBe("Working… · ctx 500");
  });

  test("a worker with no tokens yet still shows its ctx when the limit is known", () => {
    expect(formatOrchestraRowDetail({ limit: 1_000_000 }, NOW)).toBe("Working… · ctx 0/1M (0%)");
    expect(formatOrchestraRowDetail({ used: 0, limit: 1_000_000, tokens: 0 }, NOW)).toBe(
      "Working… · ctx 0/1M (0%) · 0 tok",
    );
  });

  test("the percentage is rounded, and a usage above the window reads above 100%", () => {
    expect(formatOrchestraRowDetail({ used: 130_700, limit: 1_000_000 }, NOW)).toBe("Working… · ctx 130.7K/1M (13%)");
    expect(formatOrchestraRowDetail({ used: 1_500_000, limit: 1_000_000 }, NOW)).toBe("Working… · ctx 1.5M/1M (150%)");
  });
});

describe("formatRunEnded", () => {
  test("mode and outcome", () => {
    expect(formatRunEnded({ mode: "brain", outcome: "pass", parserWarnings: [] })).toBe("orchestra brain run ended: pass");
  });
  test("no outcome", () => {
    expect(formatRunEnded({ mode: "duo", parserWarnings: [] })).toBe("orchestra duo run ended");
  });
  test("warnings: count, distinct codes, at most three listed", () => {
    const w = (code: string) => ({ code, message: "m" });
    expect(formatRunEnded({ mode: "brain", outcome: "block", parserWarnings: [w("a")] }))
      .toBe("orchestra brain run ended: block · 1 parser warning (a)");
    expect(formatRunEnded({ mode: "brain", parserWarnings: [w("a"), w("a"), w("b"), w("c"), w("d")] }))
      .toBe("orchestra brain run ended · 5 parser warnings (a, b, c, …)");
  });
});

describe("resolveSendModel (OpenCode 2.6.4 cold start: lazy server default on send)", () => {
  const DEFAULT = { providerID: "amazon-bedrock-eu", modelID: "eu.anthropic.claude-opus-5-5" };
  const ACTIVE = { providerID: "sohoai", modelID: "glm-5.1" };

  /** A backend whose getDefaultModelConfig answers `answers` in order; the count is recorded. */
  function backendWith(answers: Array<{ data?: { model?: string } }>) {
    const state = { calls: 0 };
    const backend = {
      getDefaultModelConfig: async () => {
        state.calls++;
        return answers.shift() ?? {};
      },
    } as unknown as Backend;
    return { backend, state };
  }

  test("with no active model, sends with the server default that the lazy fetch finds", async () => {
    const { backend, state } = backendWith([{ data: { model: "amazon-bedrock-eu/eu.anthropic.claude-opus-5-5" } }]);
    expect(await resolveSendModel(null, backend)).toEqual(DEFAULT);
    expect(state.calls).toBe(1);
  });

  test("with no active model and no server default, returns null so the send goes out as before", async () => {
    const { backend, state } = backendWith([{}]);
    expect(await resolveSendModel(null, backend)).toBeNull();
    expect(state.calls).toBe(1);
  });

  test("with an active model, uses it and does not ask the server", async () => {
    const { backend, state } = backendWith([{ data: { model: "amazon-bedrock-eu/eu.anthropic.claude-opus-5-5" } }]);
    expect(await resolveSendModel(ACTIVE, backend)).toEqual(ACTIVE);
    expect(state.calls).toBe(0);
  });
});

describe("pickSendModel (Stage 15.9: send with the checked model, not the stale one)", () => {
  const DEFAULT = { providerID: "amazon-bedrock-eu", modelID: "eu.anthropic.claude-opus-5-5" };
  const BLOCKED = { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" };

  /** Connected: amazon-bedrock-eu with the default model only. `opencode` is listed but not connected. */
  function backendWith(defaultAnswer: { data?: { model?: string } }) {
    const state = { defaultCalls: 0 };
    const backend = {
      getDefaultModelConfig: async () => {
        state.defaultCalls++;
        return defaultAnswer;
      },
      listProviders: async () => ({
        data: {
          all: [
            { id: "amazon-bedrock-eu", models: { "eu.anthropic.claude-opus-5-5": { id: "eu.anthropic.claude-opus-5-5" } } },
            { id: "opencode", models: { "deepseek-v4.1-flash-free": { id: "deepseek-v4.1-flash-free" } } },
          ],
          connected: ["amazon-bedrock-eu"],
        },
      }),
    } as unknown as Backend;
    return { backend, state };
  }
  const RESOLVED = { data: { model: "amazon-bedrock-eu/eu.anthropic.claude-opus-5-5" } };

  test("an unavailable active model is replaced by the server default, and flagged", async () => {
    const { backend } = backendWith(RESOLVED);
    expect(await pickSendModel(BLOCKED, backend)).toEqual({ model: DEFAULT, unavailable: true });
  });

  test("an available active model is kept and the default is not asked for", async () => {
    const { backend, state } = backendWith(RESOLVED);
    expect(await pickSendModel(DEFAULT, backend)).toEqual({ model: DEFAULT, unavailable: false });
    expect(state.defaultCalls).toBe(0);
  });

  test("no active model: the server default, not flagged", async () => {
    const { backend } = backendWith(RESOLVED);
    expect(await pickSendModel(null, backend)).toEqual({ model: DEFAULT, unavailable: false });
  });

  test("unavailable active model and no server default: null model, flagged", async () => {
    const { backend } = backendWith({});
    expect(await pickSendModel(BLOCKED, backend)).toEqual({ model: null, unavailable: true });
  });
});
