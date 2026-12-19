// IMPORTANT: set FORCE_COLOR before any module-level chalk consumer constructs.
// The BlockBufferRenderer constructor runs `_setupChalkLevel()` which inspects
// `process.env.FORCE_COLOR` and `process.stdout.isTTY` — under `bun test` there
// is no TTY, so without FORCE_COLOR the renderer would fall back to chalk.level=0
// and the markdown-construct tests below (which check for specific ANSI codes)
// would fail. Setting FORCE_COLOR=1 here forces the colored path uniformly.
process.env.FORCE_COLOR = "1";

import { test, expect, describe } from "bun:test";
import { EventEmitter } from "node:events";
import stringWidth from "string-width";
import { formatLine, formatExitMarker } from "../blocks.ts";
import { Visibility } from "./visibility.ts";
import type { CommittedLine } from "./types.ts";
import { StdoutRenderer } from "./stdout.ts";
import { BlockBufferRenderer } from "./block-buffer.ts";
import { Marked, marked } from "marked";
import { markedTerminal } from "marked-terminal";
import chalk from "chalk";

// Pin chalk.level for determinism (C1.4 invariant test relies on byte-equal ANSI).
chalk.level = 3;

// Build a fresh Marked instance with the SAME aesthetic config as
// BlockBufferRenderer's `_makeMarkedInstance` — this is the "commit path"
// reference renderer for the C1.4 byte-equal invariant test.
function makeCommitPathMarked(): Marked {
  const m = new Marked();
  m.use(markedTerminal({
    heading: chalk.cyan.bold,
    firstHeading: chalk.cyan.bold,
    codespan: chalk.rgb(147, 161, 199),
    code: chalk.reset,
    listitem: chalk.reset,
    blockquote: chalk.gray.italic,
    hr: chalk.dim,
    link: chalk.reset,
    href: chalk.blue.underline,
    strong: chalk.bold,
    em: chalk.italic,
    del: chalk.strikethrough,
    reflowText: false,
    tab: 2,
    unescape: true,
    emoji: true,
  }) as any);
  // Stage 10.8.3 — mirror the marked-terminal text-token override from
  // BlockBufferRenderer's _makeMarkedInstance to preserve C1.4 byte-equality.
  m.use({
    renderer: {
      text(token: any) {
        if (token && typeof token === "object" && "tokens" in token && token.tokens) {
          return (this as any).parser.parseInline(token.tokens);
        }
        return typeof token === "object" ? token.text : token;
      },
    },
  } as any);
  return m;
}

describe("BlockBufferRenderer", () => {
  describe("Step 1.1 — Interface + scaffold", () => {
    test("appendToBlock for text role buffers full multi-line text (not just trailing partial)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "test-part-1";
      
      // First beginBlock, then append
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, "line1\nline2\npart");
      
      // The FULL buffer should be preserved, not just "part"
      expect(renderer.getActiveBlock()).toEqual({
        role: "text" as const,
        text: "line1\nline2\npart",
      });
      
      // Nothing should be committed yet — only endBlock commits
      expect(renderer.getCommitted()).toEqual([]);
    });

    test("endBlock commits the multi-line block (text role goes through marked)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "test-part-2";

      // First beginBlock, then append, then endBlock
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, "line1\nline2\npart");
      // Capture the live ANSI BEFORE endBlock — C1.4 says the commit uses
      // the SAME stored _activeBlockAnsi (no re-render at commit time).
      const liveAnsi = renderer.getActiveBlockAnsi();
      renderer.endBlock(partID, "ok");

      const committed = renderer.getCommitted();
      expect(renderer.getActiveBlock()).toBeNull();
      // C1.4: committed lines, joined on \n, must equal the stored live ANSI.
      const joined = committed.map(l => l.ansi).join("\n");
      expect(joined).toBe(liveAnsi);
      // Plain text without markdown syntax still flows through marked
      // (rendered as a single paragraph) so the line content is preserved.
      expect(joined).toContain("line1");
      expect(joined).toContain("line2");
      expect(joined).toContain("part");
    });

    test("getActiveBlockAnsi returns joined multi-line formatted text during appendToBlock", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "test-part-3";
      
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, "line1\nline2\npart");
      
      const active = renderer.getActiveBlockAnsi();
      expect(active).toContain(formatLine("text", "line1", false));
      expect(active).toContain(formatLine("text", "line2", false));
      expect(active).toContain(formatLine("text", "part", false));
    });

    test("subsequent text block after clean endBlock has no leftover state", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID1 = "test-part-4a";
      const partID2 = "test-part-4b";
      
      // First block
      renderer.beginBlock(partID1, "text");
      renderer.appendToBlock(partID1, "hello");
      renderer.endBlock(partID1, "ok");
      
      // Second block after first is clean
      renderer.beginBlock(partID2, "text");
      renderer.appendToBlock(partID2, "world");
      
      expect(renderer.getActiveBlock()).toEqual({
        role: "text" as const,
        text: "world",
      });
    });

    test("non-text role appendToBlock produces committed lines and empty active block", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "test-part-5";
      
      renderer.beginBlock(partID, "thinking");
      renderer.appendToBlock(partID, "foo\nbar");

      // Non-text role: only the COMPLETE line "foo" is committed. "bar" has no
      // trailing "\n", so it is held as this block's partial tail (Stage 15.2 F-b)
      // and committed when the block closes. Previously both lines committed here.
      expect(renderer.getCommitted()).toHaveLength(1);
      expect(renderer.getActiveBlock()).toBeNull();
      expect(renderer.getActiveBlockAnsi()).toBe("");

      renderer.endBlock(partID);
      expect(renderer.getCommitted()).toHaveLength(2);
    });

    test("commitTurnEnd flushes active text block", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "test-part-6";
      
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, "flush-me");
      
      renderer.commitTurnEnd();
      
      // Should have 1 committed line (the text) + 2 blank separator lines
      expect(renderer.getCommitted()).toHaveLength(3);
      expect(renderer.getActiveBlock()).toBeNull();
    });

    test("setWidth updates _width", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      expect(renderer._width).toBe(80);
      
      renderer.setWidth(120);
      expect(renderer._width).toBe(120);
    });

    test("StdoutRenderer and BlockBufferRenderer have DIFFERENT text-role rendering (1.2 contract change)", () => {
      // 10.1's "byte-identical reference" test asserted that the new
      // BlockBufferRenderer matched StdoutRenderer's per-line formatLine for
      // text role. 10.2 deliberately diverges: text-role now flows through
      // marked + marked-terminal. The two renderers MUST differ for the text
      // role — and that's a feature, not a bug.
      const stdoutRenderer = new StdoutRenderer(new Visibility());
      const blockBufferRenderer = new BlockBufferRenderer(new Visibility());

      stdoutRenderer.beginBlock("std-part", "text");
      stdoutRenderer.appendToBlock("std-part", "Hello\nWorld\nTest");
      const stdActive = stdoutRenderer.getActiveBlock();
      stdoutRenderer.endBlock("std-part", "ok");
      const stdCommit = stdoutRenderer.getCommitted();

      blockBufferRenderer.beginBlock("bb-part", "text");
      blockBufferRenderer.appendToBlock("bb-part", "Hello\nWorld\nTest");
      const bbActive = blockBufferRenderer.getActiveBlock();
      blockBufferRenderer.endBlock("bb-part", "ok");
      const bbCommit = blockBufferRenderer.getCommitted();

      // Both contain the content; the buffering contract still differs:
      //   - StdoutRenderer's active is the trailing partial only
      //   - BlockBufferRenderer's active is the FULL multi-line buffer
      expect(stdActive?.text).toBe("Test");
      expect(bbActive?.text).toBe("Hello\nWorld\nTest");

      // Both must surface the content somewhere in their committed ANSI.
      const stdJoined = stdCommit.map(l => l.ansi).join("\n");
      const bbJoined = bbCommit.map(l => l.ansi).join("\n");
      expect(stdJoined).toContain("Hello");
      expect(bbJoined).toContain("Hello");
    });
});

 describe("Step 1.2 — Markdown construct ANSI wiring", () => {
    // chalk@5 emits ANSI codes like "\x1b[36m" for cyan, "\x1b[1m" for bold.
    // We assert presence of the expected ANSI marker in the rendered output —
    // this proves the aesthetic config is wired through marked-terminal.

    test("heading renders with cyan-bold ANSI (chalk.cyan.bold)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("h-part", "text");
      // Stage 10.4: include trailing \n to trigger flush-on-\n (debounce
      // would otherwise hold the render for ~100 ms). The markdown construct
      // (heading) is unchanged.
      renderer.appendToBlock("h-part", "# Heading One\n");
      const ansi = renderer.getActiveBlockAnsi();
      // chalk.cyan = \x1b[36m, chalk.bold = \x1b[1m
      expect(ansi).toContain("\x1b[36m");
      expect(ansi).toContain("\x1b[1m");
      expect(ansi).toContain("Heading One");
      renderer.endBlock("h-part", "ok");
    });

    test("fenced code block renders with reset ANSI (chalk.reset, no color on body)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("code-part", "text");
      renderer.appendToBlock("code-part", "```js\nconst x = 1;\n```");
      const ansi = renderer.getActiveBlockAnsi();
      // code body should appear; with chalk.reset wrapping it should NOT have
      // a color escape applied around the body itself (no \x1b[33m yellow which
      // is marked-terminal's DEFAULT we explicitly overrode with chalk.reset).
      expect(ansi).toContain("const x = 1;");
      expect(ansi).not.toContain("\x1b[33m");
      renderer.endBlock("code-part", "ok");
    });

    test("bulleted list renders with listitem ANSI (chalk.reset wrapper, \\x1b[0m)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("list-part", "text");
      renderer.appendToBlock("list-part", "- Item 1\n- Item 2");
      const ansi = renderer.getActiveBlockAnsi();
      // listitem = chalk.reset → \x1b[0m wrapper
      expect(ansi).toContain("\x1b[0m");
      expect(ansi).toContain("Item 1");
      expect(ansi).toContain("Item 2");
      // bullet marker present (marked-terminal uses "*" for ul by default)
      expect(ansi).toMatch(/\*\s+\x1b\[0mItem 1/);
      renderer.endBlock("list-part", "ok");
    });

    test("blockquote renders with gray-italic ANSI (chalk.gray.italic)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("quote-part", "text");
      // Stage 10.4: include trailing \n to trigger flush-on-\n (debounce
      // would otherwise hold the render for ~100 ms). Markdown unchanged.
      renderer.appendToBlock("quote-part", "> A quoted line\n");
      const ansi = renderer.getActiveBlockAnsi();
      // chalk.gray = \x1b[90m, chalk.italic = \x1b[3m
      expect(ansi).toContain("\x1b[90m");
      expect(ansi).toContain("\x1b[3m");
      expect(ansi).toContain("quoted line");
      renderer.endBlock("quote-part", "ok");
    });
  });

  describe("Step 1.4 — Debounce", () => {
    test("100 ms trailing-edge debounce: non-newline delta defers emit until timer fires", async () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "debounce-part-1";
      // Stage 10.7: getActiveBlockAnsi() lazy-flushes on read, so we
      // can't use it as a probe for "no automatic render happened yet".
      // Count `changed` emits instead — the underlying contract.
      let emitCount = 0;
      renderer.on("changed", () => { emitCount++; });
      try {
        renderer.beginBlock(partID, "text");

        // (a) append a non-newline delta — should NOT trigger an immediate emit.
        renderer.appendToBlock(partID, "hello");

        // (b) no emit yet — debounce holds it.
        expect(emitCount).toBe(0);
        // Sanity: the active block buffer DOES contain the text.
        expect(renderer.getActiveBlock()?.text).toBe("hello");

        // (c) wait 110 ms for the trailing-edge timer to fire.
        await new Promise(r => setTimeout(r, 110));

        // (d) the timer has fired exactly once, emitting one `changed`.
        //     Live ANSI now contains the formatted "hello".
        expect(emitCount).toBe(1);
        const ansiAfterFirst = renderer.getActiveBlockAnsi();
        expect(ansiAfterFirst).not.toBe("");
        expect(ansiAfterFirst).toContain("hello");

        // (e) fire two rapid non-newline appends. The first call's timer
        //     should be cancelled by the second call's reset, so still
        //     only one PENDING timer (and no extra emits in the meantime).
        const emitCountBefore = emitCount;
        renderer.appendToBlock(partID, " world");
        renderer.appendToBlock(partID, "!");
        expect(emitCount).toBe(emitCountBefore); // no extra emit yet

        // (f) wait 110 ms for the second timer to fire.
        await new Promise(r => setTimeout(r, 110));

        // (g) exactly one more emit fired (the second timer); live ANSI
        //     now contains the full "hello world!" — the interleaved
        //     appends did NOT cause two extra renders.
        expect(emitCount).toBe(emitCountBefore + 1);
        const ansiAfterSecond = renderer.getActiveBlockAnsi();
        expect(ansiAfterSecond).toContain("hello world!");
        expect(renderer.getActiveBlock()?.text).toBe("hello world!");
      } finally {
        // Test-isolation cleanup: cancel any leftover timer so a failing
        // assertion above doesn't leak a timer into the next test.
        if (renderer._textDebounce !== null) {
          clearTimeout(renderer._textDebounce);
          renderer._textDebounce = null;
        }
      }
    });

    test("flush-on-newline: a delta containing \\n triggers immediate render", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "debounce-part-2";
      try {
        renderer.beginBlock(partID, "text");
        // A delta WITH a newline must render immediately (no wait needed).
        renderer.appendToBlock(partID, "first line\n");
        const ansi = renderer.getActiveBlockAnsi();
        expect(ansi).not.toBe("");
        expect(ansi).toContain("first line");
      } finally {
        if (renderer._textDebounce !== null) {
          clearTimeout(renderer._textDebounce);
          renderer._textDebounce = null;
        }
      }
    });

    test("endBlock pre-flush captures latest live ANSI even mid-debounce (C1.4 preserved)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "debounce-part-3";
      try {
        renderer.beginBlock(partID, "text");
        // Non-newline delta — internal `_activeBlockAnsi` is held by the
        // debounce timer (no automatic flush-on-\n, no timer fire yet).
        renderer.appendToBlock(partID, "mid-debounce content");

        // Stage 10.7: getActiveBlockAnsi() lazy-flushes on read, so a
        // consumer that calls it mid-debounce sees the up-to-date ANSI
        // (NOT "" as it returned pre-Stage-11.1). This is the explicit
        // call-time C1.4 freshness property.
        expect(renderer.getActiveBlockAnsi()).toContain("mid-debounce content");

        // Re-arm the debounce path for the endBlock pre-flush assertion:
        // the lazy flush above cleared the timer; a fresh delta schedules
        // a new one so we can verify endBlock pre-flushes it.
        renderer.appendToBlock(partID, " trailing");

        // endBlock arrives within the 100 ms window — pre-flush must
        // synchronously render so the commit captures the latest ANSI.
        const committedBefore = renderer.getCommitted().length;
        renderer.endBlock(partID, "ok");
        const committedAfter = renderer.getCommitted();
        const newlyCommitted = committedAfter.slice(committedBefore);
        const joined = newlyCommitted.map(l => l.ansi).join("\n");

        // The committed ANSI must contain BOTH the original delta and
        // the trailing delta — proving the pre-flush fired and
        // `_commitActiveText` split a non-stale string.
        expect(joined).toContain("mid-debounce content");
        expect(joined).toContain("trailing");
        // No leftover timer (pre-flush clears it).
        expect(renderer._textDebounce).toBeNull();
        // Active block is gone.
        expect(renderer.getActiveBlock()).toBeNull();
      } finally {
        if (renderer._textDebounce !== null) {
          clearTimeout(renderer._textDebounce);
          renderer._textDebounce = null;
        }
      }
    });
  });

  describe("Stage 10.6 — getActiveBlock identity stability (streaming-freeze regression)", () => {
    test("consecutive calls with no appends return the same object reference", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "identity-part-1";
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, "hello");
      const first = renderer.getActiveBlock();
      const second = renderer.getActiveBlock();
      expect(first).not.toBeNull();
      expect(first === second).toBe(true);
    });

    test("reference changes after appendToBlock (new string identity = cache invalidation)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "identity-part-2";
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, "first");
      const before = renderer.getActiveBlock();
      expect(before!.text).toBe("first");
      renderer.appendToBlock(partID, " second");
      const after = renderer.getActiveBlock();
      expect(after!.text).toBe("first second");
      expect(before === after).toBe(false);
    });

    test("returns null after endBlock (lifecycle guard)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "identity-part-3";
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, "some text");
      const cached = renderer.getActiveBlock();
      expect(cached).not.toBeNull();
      renderer.endBlock(partID, "ok");
      expect(renderer.getActiveBlock()).toBeNull();
    });

    test("multiple appends: each new append returns a new reference, same-append calls return same reference", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "identity-part-4";
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, "a");
      const ref1a = renderer.getActiveBlock();
      const ref1b = renderer.getActiveBlock();
      expect(ref1a === ref1b).toBe(true);
      renderer.appendToBlock(partID, "b");
      const ref2a = renderer.getActiveBlock();
      const ref2b = renderer.getActiveBlock();
      expect(ref2a === ref2b).toBe(true);
      expect(ref1a === ref2a).toBe(false);
    });
  });

  describe("Step 1.2 — C1.4 byte-equal invariant", () => {
    test("C1.4 commit-on-end byte-equal invariant: live == committed for /var/tmp/render-this-as-markdown.md", async () => {
      // (a) chalk.level pinned at top of file.
      // (b) read source from /var/tmp/render-this-as-markdown.md
      const source = await Bun.file("/var/tmp/render-this-as-markdown.md").text();

      // (c) construct a BlockBufferRenderer
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "c14-part";
      renderer.beginBlock(partID, "text");

      // (d) feed source via incremental appendToBlock — ~64-byte chunks,
      // with 1ms gaps simulating SSE deltas.
      const chunkSize = 64;
      for (let i = 0; i < source.length; i += chunkSize) {
        renderer.appendToBlock(partID, source.slice(i, i + chunkSize));
        await new Promise(r => setTimeout(r, 1));
      }

      // (e) capture final live ANSI
      const liveAnsi = renderer.getActiveBlockAnsi();

      // (f) endBlock and capture the committed lines for this block
      const committedBefore = renderer.getCommitted().length;
      renderer.endBlock(partID, "ok");
      const committedAfter = renderer.getCommitted();
      const newlyCommitted = committedAfter.slice(committedBefore);
      const committedAnsiJoined = newlyCommitted.map(l => l.ansi).join("\n");

      // (g) re-render via the "commit path" — fresh Marked instance with the
      // same aesthetic config, parsing the full source in one shot. Apply the
      // same trailing-newline strip as `_renderActiveTextAnsi` does.
      const commitPathAnsiRaw = makeCommitPathMarked().parse(source) as string;
      const commitPathAnsi = commitPathAnsiRaw.replace(/\n+$/, "");

      // (h) byte-equal assertions:
      //   liveAnsi === commitPathAnsi  AND  committedAnsiJoined === liveAnsi
      expect(liveAnsi).toBe(commitPathAnsi);
      expect(committedAnsiJoined).toBe(liveAnsi);
    });
  });

  describe("Stage 10.7 — _commitActiveText array-replace", () => {
    test("getCommitted() reference changes after _commitActiveText (array-replace identity)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("p", "text");
      renderer.appendToBlock("p", "hello\n");
      const before = renderer.getCommitted();
      expect(before).toHaveLength(0);
      renderer.endBlock("p", "ok");
      const after = renderer.getCommitted();
      expect(after === before).toBe(false);
      expect(after.length).toBeGreaterThan(0);
    });

    test("C1.4 invariant still holds: committed contains the rendered content", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("p", "text");
      renderer.appendToBlock("p", "# Heading\n\nsome paragraph text");
      renderer.endBlock("p", "ok");
      const committed = renderer.getCommitted();
      const joined = committed.map(l => l.ansi).join("\n");
      expect(joined).toContain("Heading");
      expect(joined).toContain("paragraph text");
      expect(committed.length).toBeGreaterThan(0);
    });
  });

  describe("Stage 10.8 — Inter-message demarcation", () => {
    test("messageID transition: two text blocks with different messageIDs inject one blank CommittedLine between them", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("part-1", "text", { messageID: "msg-1" });
      renderer.appendToBlock("part-1", "hello\n");
      renderer.endBlock("part-1");
      const afterFirst = renderer.getCommitted().length;

      renderer.beginBlock("part-2", "text", { messageID: "msg-2" });
      renderer.appendToBlock("part-2", "world\n");
      renderer.endBlock("part-2");
      const afterSecond = renderer.getCommitted();

      // Stage 10.8.1: 3-line demarcation block — empty / dim-timestamp / empty.
      const emptyTop = afterSecond[afterFirst];
      const tsLine   = afterSecond[afterFirst + 1];
      const emptyBot = afterSecond[afterFirst + 2];
      expect(emptyTop).toBeDefined();
      expect(emptyTop.ansi).toBe("");
      expect(emptyTop.role).toBe("text");
      expect(tsLine).toBeDefined();
      // Timestamp wrapped in dim ANSI (\x1b[2m ... \x1b[22m); content matches
      // YYYY-MM-DD HH:MM (space-separated, single colon).
      expect(tsLine.ansi).toMatch(/^\x1b\[2m\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]\x1b\[22m$/);
      expect(tsLine.role).toBe("text");
      expect(emptyBot).toBeDefined();
      expect(emptyBot.ansi).toBe("");
    });

    test("same messageID across consecutive beginBlocks does NOT inject a blank CommittedLine", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("part-1", "text", { messageID: "msg-1" });
      renderer.appendToBlock("part-1", "hello\n");
      renderer.endBlock("part-1");
      const afterFirst = renderer.getCommitted().length;

      renderer.beginBlock("part-2", "text", { messageID: "msg-1" });
      renderer.appendToBlock("part-2", "world\n");
      renderer.endBlock("part-2");
      const afterSecond = renderer.getCommitted();

      const firstNewLine = afterSecond[afterFirst];
      expect(firstNewLine).toBeDefined();
      // Stage 10.8.1: same messageID → NO 3-line demarcation block.
      // First new line is part-2's content (not the dim-timestamp pattern).
      expect(firstNewLine.ansi).not.toMatch(/^\x1b\[2m\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]\x1b\[22m$/);
    });
  });

  describe("Stage 10.8.3 — Tight-list bold rendering", () => {
    test("Test A: tight list with **bold** renders ANSI bold (\\x1b[1m), zero literal **", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "tight-list-bold";
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, "- **a:** x\n- **b:** y\n- **c:** z\n");
      const ansi = renderer.getActiveBlockAnsi();
      // Must contain at least one ANSI bold marker (\x1b[1m)
      expect(ansi).toContain("\x1b[1m");
      // Must NOT contain literal ** (the bug symptom)
      expect(ansi).not.toContain("**");
      renderer.endBlock(partID, "ok");
    });

    test("Test B: loose list with **bold** also renders ANSI bold, zero literal **", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "loose-list-bold";
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, "- **a**\n\n- **b**\n");
      const ansi = renderer.getActiveBlockAnsi();
      // Must contain at least one ANSI bold marker (\x1b[1m)
      expect(ansi).toContain("\x1b[1m");
      // Must NOT contain literal ** (regression guard)
      expect(ansi).not.toContain("**");
      renderer.endBlock(partID, "ok");
    });
  });

  describe("Stage 10.8.4 — commitCompactionDivider + retagBlock", () => {
    test("commitCompactionDivider(false) pushes 2 lines: divider + spacer", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const beforeLength = renderer.getCommitted().length;
      renderer.commitCompactionDivider(false);
      const afterLength = renderer.getCommitted().length;

      expect(afterLength).toBe(beforeLength + 2);
      const committed = renderer.getCommitted();
      const dividerLine = committed[beforeLength];
      const spacerLine = committed[beforeLength + 1];

      expect(dividerLine.ansi).toBe("\x1b[2m── compaction ──\x1b[0m");
      expect(dividerLine.role).toBe("text");
      expect(spacerLine.ansi).toBe(formatLine("text", " ", true));
      expect(spacerLine.role).toBe("text");
    });

    test("commitCompactionDivider(true) includes '(auto)' in divider text", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const beforeLength = renderer.getCommitted().length;
      renderer.commitCompactionDivider(true);

      const committed = renderer.getCommitted();
      const dividerLine = committed[beforeLength];
      expect(dividerLine.ansi).toBe("\x1b[2m── compaction (auto) ──\x1b[0m");
    });

    test("retagBlock updates active block's role and invalidates memoised wrapper", async () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "retag-part-1";

      renderer.beginBlock(partID, "text", { messageID: "m1" });
      renderer.appendToBlock(partID, "some content\n");

      // Wait briefly for debounce if needed (or we can check that getActiveBlock works)
      const activeBefore = renderer.getActiveBlock();
      expect(activeBefore).not.toBeNull();
      expect(activeBefore!.role).toBe("text");

      // Call retagBlock to change role
      renderer.retagBlock(partID, "summary");

      // After retag, getActiveBlock must return a NEW object (cache invalidated)
      // with the new role.
      const activeAfter = renderer.getActiveBlock();
      expect(activeAfter).not.toBeNull();
      expect(activeAfter!.role).toBe("summary");
      // The wrapper object must be different (cache was invalidated)
      expect(activeBefore === activeAfter).toBe(false);

      renderer.endBlock(partID, "ok");
    });

    test("retagBlock on nonexistent partID is no-op (no exception, no changes)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());

      // Call retagBlock on a partID that was never beginBlock'd — should be no-op.
      expect(() => {
        renderer.retagBlock("nonexistent", "summary");
      }).not.toThrow();

      // State should be unchanged.
      expect(renderer.getCommitted()).toHaveLength(0);
      expect(renderer.getActiveBlock()).toBeNull();
    });
  });

  describe("table wrapping", () => {
    test("content preservation: long no-space token in table wraps fully without truncation", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "table-content-preservation";

      // A 100-character token with no spaces that will FORCE wrapping in the Value column
      // At width 60 with 2 columns, each gets ~27 chars of content, so the 100-char token
      // MUST wrap across multiple visual rows.
      const longToken = "x".repeat(100);
      const tableMarkdown = `| Name | Value |
|------|-------|
| A    | ${longToken} |`;

      // Test at width 60
      renderer.setWidth(60);
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, tableMarkdown);
      renderer.endBlock(partID, "ok");

      const committed60 = renderer.getCommitted();
      const lines60 = committed60.map(l => l.ansi);

      // (a) assert every committed table line fits within 60
      for (const line of lines60) {
        const visibleWidth = stringWidth(line.replace(/\x1b\[[0-9;]*m/g, ""));
        expect(visibleWidth).toBeLessThanOrEqual(60);
      }

      // (b) assert the full token is preserved: join lines, strip ANSI and table chars,
      // and verify all 100 x's are present (possibly across wrapped lines)
      const joined = lines60.join("\n");
      const stripped = joined
        .replace(/\x1b\[[0-9;]*m/g, "")  // strip ANSI
        .replace(/[│┌─┐┘└├┤┬┴┼─]/g, "")    // strip table border chars
        .replace(/\n/g, "")                // remove newlines
        .replace(/\s/g, "");               // remove all whitespace
      expect(stripped).toContain(longToken);
      expect(joined).not.toContain("…");  // no ellipsis truncation

      // (d) NEW: assert that wrapping actually occurred — the 100-char token
      // must occupy multiple visual rows. Count lines containing "x" characters
      // and verify at least 2 (evidence that the token spilled across rows).
      const xLines = lines60.filter(line => line.includes("x")).length;
      expect(xLines).toBeGreaterThanOrEqual(2);
    });

    test("Stage 15.18: colons in header and body cells render literally, no #COLON placeholder", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "table-colon-cells";

      // marked-terminal swaps each colon inside inline code for a placeholder and only
      // undoes it in paragraph and table-body transforms. The octmux table override must
      // undo it in both header and body cells. Note: `:shortcodes:` stay literal in table
      // cells (pre-existing; emoji is not applied in cells, out of scope for 15.18).
      const tableMarkdown = `| File:Line | Notes |
|-----------|-------|
| \`notes.txt:1\` | ok:done |`;

      renderer.setWidth(120);
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, tableMarkdown);
      renderer.endBlock(partID, "ok");

      const plain = renderer.getCommitted()
        .map(l => l.ansi)
        .join("\n")
        .replace(/\x1b\[[0-9;]*m/g, "");
      expect(plain).not.toContain("#COLON");
      expect(plain).toContain("File:Line");       // header cell
      expect(plain).toContain("notes.txt:1");     // body cell, inline code
      expect(plain).toContain("ok:done");         // body cell, plain text
    });

    test("content preservation at width 120 also preserves long token without truncation", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      const partID = "table-content-preservation-120";

      const longToken = "x".repeat(100);
      const tableMarkdown = `| Name | Value |
|------|-------|
| A    | ${longToken} |`;

      renderer.setWidth(120);
      renderer.beginBlock(partID, "text");
      renderer.appendToBlock(partID, tableMarkdown);
      renderer.endBlock(partID, "ok");

      const committed = renderer.getCommitted();
      const lines = committed.map(l => l.ansi);

      // (a) every line fits within 120
      for (const line of lines) {
        const visibleWidth = stringWidth(line.replace(/\x1b\[[0-9;]*m/g, ""));
        expect(visibleWidth).toBeLessThanOrEqual(120);
      }

      // (b) full token preserved, no truncation (at width 120, the 100-char token fits on one line,
      // so no wrapping is needed or expected; this test verifies no "…" truncation occurs)
      const joined = lines.join("\n");
      const stripped = joined
        .replace(/\x1b\[[0-9;]*m/g, "")
        .replace(/[│┌─┐┘└├┤┬┴┼─]/g, "")
        .replace(/\n/g, "")
        .replace(/\s/g, "");
      expect(stripped).toContain(longToken);
      expect(joined).not.toContain("…");
    });
  });

  // Stage 15.2 (C2.6b): a v2 shell tool that exits non-zero shows a marker line after its block. The tool is
  // still a completed block (status ok), so no error styling and no turn logic is involved.
  describe("Stage 15.2 C2.6b — non-zero shell exit marker", () => {
    test("endBlock with exitCode commits a red 'exit N' marker line after the tool-call block", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("call_1", "tool-call", { toolName: "shell" });
      renderer.endBlock("call_1", "ok", 1);
      const lines = renderer.getCommitted().map(l => l.ansi.replace(/\x1b\[[0-9;]*m/g, ""));
      expect(lines.at(-1)).toBe("  ✗ exit 1");
    });

    test("endBlock without exitCode commits no marker (v1 output unchanged)", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("call_1", "tool-call", { toolName: "shell" });
      const before = renderer.getCommitted().length;
      renderer.endBlock("call_1", "ok");
      expect(renderer.getCommitted().length).toBe(before);
    });

    test("the marker is suppressed when the tools gate is off", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.setOutputEnabled("tools", false);
      renderer.beginBlock("call_1", "tool-call", { toolName: "shell" });
      const before = renderer.getCommitted().length;
      renderer.endBlock("call_1", "ok", 2);
      expect(renderer.getCommitted().length).toBe(before);
    });

    test("the marker is styling only: no [error] line is committed for a completed tool", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("call_1", "tool-call", { toolName: "shell" });
      renderer.endBlock("call_1", "ok", 1);
      const text = renderer.getCommitted().map(l => l.ansi).join("\n");
      expect(text).not.toContain("[error]");
    });
  });

  describe("Stage 15.2 F-b — non-text partial-line tail", () => {
    // Strip SGR escapes so prefix counts are checked against visible text.
    const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

    test("summary deltas split mid-line commit whole lines, one prefix each", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("sum-1", "summary");
      renderer.appendToBlock("sum-1", "## Go");
      renderer.appendToBlock("sum-1", "al\n- Re");
      renderer.appendToBlock("sum-1", "spond\n");

      const committed = renderer.getCommitted().map(l => l.ansi);
      expect(committed).toEqual([
        formatLine("summary", "## Goal", false),
        formatLine("summary", "- Respond", false),
      ]);
      // Exactly one "[compacted summary]" prefix per committed line (the old code
      // emitted a fresh prefix per delta fragment).
      for (const line of committed) {
        expect(strip(line).split("[compacted summary]").length - 1).toBe(1);
      }
      // Nothing held once the last delta ended on "\n": endBlock adds no line.
      renderer.endBlock("sum-1", "ok");
      expect(renderer.getCommitted()).toHaveLength(2);
    });

    test("a partial tail is held until endBlock, then committed as one final line", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("sum-2", "summary");
      renderer.appendToBlock("sum-2", "## Go");
      renderer.appendToBlock("sum-2", "al");
      expect(renderer.getCommitted()).toHaveLength(0);

      renderer.endBlock("sum-2", "ok");
      const committed = renderer.getCommitted().map(l => l.ansi);
      expect(committed).toEqual([formatLine("summary", "## Goal", false)]);
    });

    test("hidden role commits nothing, including when hidden mid-block", () => {
      // Hidden before the block starts: beginBlock/appendToBlock never register it.
      const hiddenFromStart = new Visibility();
      hiddenFromStart.set("thinking", false);
      const r1 = new BlockBufferRenderer(hiddenFromStart);
      r1.beginBlock("th-1", "thinking");
      r1.appendToBlock("th-1", "a\nb");
      r1.endBlock("th-1", "ok");
      expect(r1.getCommitted()).toHaveLength(0);

      // Hidden after a partial tail was held: endBlock must discard it, not commit it.
      const visibility = new Visibility();
      const r2 = new BlockBufferRenderer(visibility);
      r2.beginBlock("th-2", "thinking");
      r2.appendToBlock("th-2", "abc");
      visibility.set("thinking", false);
      r2.endBlock("th-2", "ok");
      expect(r2.getCommitted()).toHaveLength(0);
    });

    test("gate turned off mid-block discards the held tail at endBlock", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("tr-g", "tool-result");
      renderer.appendToBlock("tr-g", "half");
      renderer.setOutputEnabled("tools", false);
      renderer.endBlock("tr-g", "ok");
      expect(renderer.getCommitted()).toHaveLength(0);
    });

    test("two interleaved non-text blocks keep separate tails", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("s", "summary");
      renderer.beginBlock("t", "tool-result");
      renderer.appendToBlock("s", "foo");
      renderer.appendToBlock("t", "bar");
      renderer.appendToBlock("s", "baz\n");
      // "foo"+"baz" completes for summary; tool-result "bar" must NOT leak into it.
      expect(renderer.getCommitted().map(l => l.ansi)).toEqual([
        formatLine("summary", "foobaz", false),
      ]);

      renderer.appendToBlock("t", "qux\n");
      renderer.appendToBlock("t", "end");
      expect(renderer.getCommitted().map(l => l.ansi)).toEqual([
        formatLine("summary", "foobaz", false),
        formatLine("tool-result", "barqux", false),
      ]);

      // Closing tool-result flushes its own "end" tail with its own role; summary has none left.
      renderer.endBlock("t", "ok");
      renderer.endBlock("s", "ok");
      expect(renderer.getCommitted().map(l => l.ansi)).toEqual([
        formatLine("summary", "foobaz", false),
        formatLine("tool-result", "barqux", false),
        formatLine("tool-result", "end", false),
      ]);
    });

    test("the exit marker follows the flushed tail", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("c-1", "tool-result");
      renderer.appendToBlock("c-1", "out");
      renderer.endBlock("c-1", "ok", 2);
      const committed = renderer.getCommitted().map(l => l.ansi);
      expect(committed).toEqual([
        formatLine("tool-result", "out", false),
        formatExitMarker(2),
      ]);
    });

    test("retagBlock commits the held tail under the OLD role before the new role applies", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("rt-1", "tool-result");
      renderer.appendToBlock("rt-1", "half");
      renderer.retagBlock("rt-1", "summary");
      expect(renderer.getCommitted().map(l => l.ansi)).toEqual([
        formatLine("tool-result", "half", false),
      ]);

      // Deltas after the retag start a fresh tail under the new role.
      renderer.appendToBlock("rt-1", "rest\n");
      expect(renderer.getCommitted().map(l => l.ansi)).toEqual([
        formatLine("tool-result", "half", false),
        formatLine("summary", "rest", false),
      ]);
    });

    test("clearAll drops held tails so a later endBlock commits nothing", () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("cl-1", "summary");
      renderer.appendToBlock("cl-1", "stale");
      renderer.clearAll();
      renderer.endBlock("cl-1", "ok");
      expect(renderer.getCommitted()).toHaveLength(0);
    });

    test("dispose commits held tails of still-open non-text blocks", async () => {
      const renderer = new BlockBufferRenderer(new Visibility());
      renderer.beginBlock("d-1", "summary");
      renderer.appendToBlock("d-1", "last words");
      await renderer.dispose();
      expect(renderer.getCommitted().map(l => l.ansi)).toEqual([
        formatLine("summary", "last words", false),
      ]);
    });
  });

});

// ─── Stage 15.2 D-B: v2 reasoning tail with no trailing newline ───
//
// The v2 translator (src/backend/v2-events.ts `startStreamPart` / `endStreamPart`) does NOT close a reasoning block
// when a text block starts. Its `session.reasoning.ended` can arrive after `session.text.started` (capture 2, capture
// 3b overlap, §4.1 and §4.2). So a reasoning block's held partial line stays open across the text block's start.
// The tests below use the exact ReplEvent order the translator emits for that SSE order, applied through the same
// renderer calls `app.tsx` `applyReplEvents` makes (block-start → beginBlock, block-delta → appendToBlock,
// block-end → endBlock, session-idle → commitTurnEnd).

/** Strips SGR colour codes so assertions compare the visible text of each committed line. */
function visibleLines(r: BlockBufferRenderer): string[] {
  return r.getCommitted().map(l => l.ansi.replace(/\x1b\[[0-9;]*m/g, ""));
}

describe("Stage 15.2 D-B: reasoning tail with no trailing newline (v2 overlap order)", () => {
  test("a reasoning tail is committed when its block ends, even after a text block started", () => {
    // SSE: reasoning.started, reasoning.delta("Let me think"), text.started, text.delta("Answer\n"),
    // reasoning.ended, text.ended. The tail must reach the scrollback once reasoning.ended arrives.
    const r = new BlockBufferRenderer(new Visibility());
    r.setOutputEnabled("thinking", true);
    r.beginBlock("P-think", "thinking");
    r.appendToBlock("P-think", "Let me think");
    r.beginBlock("P-text", "text", { messageID: "msg-1" });
    r.appendToBlock("P-text", "Answer\n");
    r.endBlock("P-think", "ok");
    r.endBlock("P-text", "ok");
    r.commitTurnEnd();

    const lines = visibleLines(r);
    expect(lines.some(l => l.includes("│ Let me think"))).toBe(true);
    // The answer is committed as well, so the reasoning line is not the only output.
    expect(lines.some(l => l.includes("Answer"))).toBe(true);
  });

  test("a reasoning tail held across a new message's text start commits before that message's timestamp separator", () => {
    // Message 1 answers first. Message 2 then has reasoning with a newline and a final tail with no newline.
    // Before the fix, the tail "Let me think" was committed at reasoning.ended, after the separator that the
    // text.started of message 2 injected. It must come before the separator, after "Step one".
    const r = new BlockBufferRenderer(new Visibility());
    r.setOutputEnabled("thinking", true);
    r.beginBlock("P-text-1", "text", { messageID: "msg-1" });
    r.appendToBlock("P-text-1", "First answer\n");
    r.endBlock("P-text-1", "ok");
    r.beginBlock("P-think-2", "thinking");
    r.appendToBlock("P-think-2", "Step one\nLet me think");
    r.beginBlock("P-text-2", "text", { messageID: "msg-2" });
    r.appendToBlock("P-text-2", "Second answer\n");
    r.endBlock("P-think-2", "ok");
    r.endBlock("P-text-2", "ok");
    r.commitTurnEnd();

    const lines = visibleLines(r);
    const stepOne = lines.findIndex(l => l.includes("│ Step one"));
    const tail = lines.findIndex(l => l.includes("│ Let me think"));
    const separator = lines.findIndex(l => /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]$/.test(l));
    const answer2 = lines.findIndex(l => l.includes("Second answer"));
    expect(stepOne).toBeGreaterThanOrEqual(0);
    expect(tail).toBeGreaterThanOrEqual(0);
    expect(separator).toBeGreaterThanOrEqual(0);
    // Order: reasoning lines, then the separator, then the answer. The tail sits with the reasoning, not after the separator.
    expect(stepOne).toBeLessThan(tail);
    expect(tail).toBeLessThan(separator);
    expect(separator).toBeLessThan(answer2);
  });

  test("a reasoning tail still held at session-idle is committed before the turn-end separator", () => {
    // SSE order where the turn ends before reasoning.ended is seen: the translator emits session-idle (which the
    // renderer answers with commitTurnEnd) and only then the block-end for the still-open reasoning block.
    const r = new BlockBufferRenderer(new Visibility());
    r.setOutputEnabled("thinking", true);
    r.beginBlock("P-think", "thinking");
    r.appendToBlock("P-think", "Let me think");
    r.beginBlock("P-text", "text", { messageID: "msg-1" });
    r.appendToBlock("P-text", "Answer\n");
    r.commitTurnEnd();
    r.endBlock("P-think", "ok");
    r.endBlock("P-text", "ok");

    const lines = visibleLines(r);
    const tail = lines.findIndex(l => l.includes("│ Let me think"));
    const answer = lines.findIndex(l => l.includes("Answer"));
    expect(tail).toBeGreaterThanOrEqual(0);
    // The reasoning tail sits before the answer and before the separator, not after the separator.
    expect(tail).toBeLessThan(answer);
  });

  test("v1 order (reasoning closed before text starts) renders the same lines as before the fix", () => {
    // v1 closes thinking blocks before text starts (src/events.ts, the text-part branch, block-end before block-start).
    // The tail is committed at that block-end, so the flush added for v2 has nothing to do. This pins the output.
    const r = new BlockBufferRenderer(new Visibility());
    r.setOutputEnabled("thinking", true);
    r.beginBlock("P-think", "thinking");
    r.appendToBlock("P-think", "Step one\nLet me think");
    r.endBlock("P-think", "ok");
    r.beginBlock("P-text", "text", { messageID: "msg-1" });
    r.appendToBlock("P-text", "Answer\n");
    r.endBlock("P-text", "ok");
    r.commitTurnEnd();

    expect(visibleLines(r).slice(0, 3)).toEqual(["│ Step one", "│ Let me think", "Answer"]);
  });
});
