---
title: "Stage 16 — RAGNART notebook badge in the status line"
created_at: 2026-12-02--22-28
created_by: Claude Code (Claude Haiku 5.5)
updated_by: Claude Code (Claude Haiku 5.5)
updated_at: 2026-12-02--23-01
context: >
  Operator decision (2026-12-02, Option A): octmux runs the shared RAGNART renderer itself,
  shown as rows under the status line when the session is inside a RAGNART notebook. No
  renderer in the OpenCode plugin, no Backend method, no metadata publishing. The badge is
  shown in octmux only; the OpenCode Desktop app has no status-line hook. The work is one
  branch (ragnart-badge) in the octmux repo. The RAGNART side (skill, OpenCode plugin,
  permissions) is a separate plan in the RAGNART repo. The renderer is ragnart-statusline.sh,
  which prints {mode, grounding, lines} for --format json.
---

### 2026-12-02--22-28 — Stage 16 — RAGNART notebook badge in the status line

**Implemented by:** Claude Code (Claude Haiku 5.5) — 2026-12-02--22-28
**Commit(s):** `4faefd4`, `pending`

- **`src/ragnart-watch.ts` (new):** `RagnartWatcher`, modelled on `OrchestraWatcher`. Every 5 s, and at once when the OpenCode session id changes, it runs `<renderer> --cwd <local cwd> --session <session id> --format json` through `execFile` with a 2 s timeout. It parses `lines` and emits "changed" only when the lines differ. Empty stdout, a non-zero exit, a timeout, bad JSON, or a wrong shape gives no badge (null) and never throws. A session change during a run drops that run's answer and reruns for the new session. With no renderer path the watcher does nothing. `parseRagnartOutput` is exported for tests.
- **`src/octmux-config.ts`:** optional `ragnart.statusline` key in `~/.config/octmux/octmux.json`. `~/` expands to the home directory, and a relative path resolves against the config file's directory. The key is absent by default, and then the feature is off. Unknown `ragnart.*` keys fail loudly like the other keys.
- **`src/index.tsx`, `src/app.tsx`:** the loaded `ragnart.statusline` path is passed to `App` as `ragnartStatusline`. `App` starts a `RagnartWatcher` in its own one-shot effect and forwards session-id changes, the same way as the orchestra watcher.
- **`src/components/StatusLine.tsx`:** new `ragnartBadge` prop. Each renderer line becomes one plain `<Text>` row below the orchestra rows. Nothing renders when the badge is null.
- **`src/ragnart-watch.test.ts` (new):** 14 tests with an injected exec. They cover good output, empty/failed/timed-out/bad output, change detection, the feature-off case, and session-id refresh, including a session change during a run.
- **`src/octmux-config.test.ts`:** the expected "allowed keys" text now lists `ragnart.statusline`.
- **`config/octmux.example.json`:** a commented `ragnart` block with a placeholder path.
- **Tests:** `bun test src/`: 712 pass, 1 fail. The failure is `C1.4 commit-on-end byte-equal invariant` (ENOENT on `/var/tmp/render-this-as-markdown.md`), the same pre-existing failure as in Stage 15.7.
- **Build:** `BUN=/opt/homebrew/bin/bun bash scripts/build.sh`. `dist/octmux` is Mach-O arm64 and is copied to `~/.local/bin/octmux`. The previous binary is kept as `~/.local/bin/octmux.pre-ragnart`.
- **Activation:** the badge stays off until the operator adds `ragnart.statusline` to `~/.config/octmux/octmux.json`. Pointing it at the renderer of the RAGNART test worktree is a manual, operator-applied change.
- **Review fix (Stage 16 review, Claude Code (Claude Haiku 5.5), 2026-12-02--23-01):** `src/octmux-config.test.ts` gains a `loadOctmuxConfig ragnart.statusline` block with 7 tests: `~/` expansion, relative path against the config directory, absolute pass-through, unknown `ragnart.<key>` rejected with the exact message, non-object `ragnart` rejected, non-string `statusline` rejected, and no `ragnart` key when absent. `src/octmux-config.ts` gets a comment marking the "must resolve to an absolute path" check after `resolveFileTokenPath` as a defensive guard (unreachable today, kept). `bun test src/`: 719 pass, 1 fail (the same pre-existing `C1.4` failure).
