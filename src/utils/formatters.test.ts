import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveProjectName, abandonHint, formatRunEnded, resolveSendModel } from "./formatters.ts";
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
    subagents: [],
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
