import { test, expect, describe } from "bun:test";
import { parseImagePaste, buildPromptFiles, MAX_ATTACHMENT_BYTES } from "./image-paste.ts";

// Every path "exists and is readable" unless the test says otherwise.
const HOME = "/Users/tester";
const allReadable = () => ({ exists: true, readable: true });
const deps = (existing: string[] = []) => ({
  homedir: () => HOME,
  checkFile: (p: string) =>
    existing.length === 0 || existing.includes(p)
      ? { exists: true, readable: true }
      : { exists: false, readable: false },
});

describe("parseImagePaste", () => {
  test("absolute image path → one matched image with png mime", () => {
    const r = parseImagePaste("/Users/tester/Desktop/shot.png", { homedir: () => HOME, checkFile: allReadable });
    expect(r).toEqual({ matched: true, images: [{ path: "/Users/tester/Desktop/shot.png", mime: "image/png" }] });
  });

  test("~ expands via injected homedir", () => {
    const r = parseImagePaste("~/Desktop/shot.jpg", { homedir: () => HOME, checkFile: allReadable });
    expect(r).toEqual({ matched: true, images: [{ path: "/Users/tester/Desktop/shot.jpg", mime: "image/jpeg" }] });
  });

  test("escaped spaces (iTerm drag) are unescaped into the path", () => {
    const r = parseImagePaste("/Users/tester/Desktop/Screen\\ Shot\\ 1.png", { homedir: () => HOME, checkFile: allReadable });
    expect(r).toEqual({ matched: true, images: [{ path: "/Users/tester/Desktop/Screen Shot 1.png", mime: "image/png" }] });
  });

  test("single- and double-quoted paths keep their inner spaces", () => {
    const sq = parseImagePaste("'/tmp/my pic.webp'", { homedir: () => HOME, checkFile: allReadable });
    expect(sq).toEqual({ matched: true, images: [{ path: "/tmp/my pic.webp", mime: "image/webp" }] });
    const dq = parseImagePaste('"/tmp/my pic.GIF"', { homedir: () => HOME, checkFile: allReadable });
    expect(dq).toEqual({ matched: true, images: [{ path: "/tmp/my pic.GIF", mime: "image/gif" }] });
  });

  test("file:// URI with %20 is percent-decoded; localhost host is accepted", () => {
    const r = parseImagePaste("file:///home/u/My%20Pic.jpeg", { homedir: () => HOME, checkFile: allReadable });
    expect(r).toEqual({ matched: true, images: [{ path: "/home/u/My Pic.jpeg", mime: "image/jpeg" }] });
    const lh = parseImagePaste("file://localhost/tmp/a.png", { homedir: () => HOME, checkFile: allReadable });
    expect(lh).toEqual({ matched: true, images: [{ path: "/tmp/a.png", mime: "image/png" }] });
  });

  test("multiple valid paths, space separated, all returned", () => {
    const r = parseImagePaste("/tmp/a.png /tmp/b.jpg", { homedir: () => HOME, checkFile: allReadable });
    expect(r).toEqual({
      matched: true,
      images: [
        { path: "/tmp/a.png", mime: "image/png" },
        { path: "/tmp/b.jpg", mime: "image/jpeg" },
      ],
    });
  });

  test("one invalid path among many → matched false (all-or-nothing)", () => {
    const r = parseImagePaste("/tmp/a.png /tmp/missing.png", { homedir: () => HOME, checkFile: (p) => ({ exists: p === "/tmp/a.png", readable: p === "/tmp/a.png" }) });
    expect(r).toEqual({ matched: false });
  });

  test("non-image extension → matched false", () => {
    expect(parseImagePaste("/tmp/doc.pdf", { homedir: () => HOME, checkFile: allReadable })).toEqual({ matched: false });
  });

  test("mixed prose and path → matched false", () => {
    expect(parseImagePaste("look at /tmp/a.png please", { homedir: () => HOME, checkFile: allReadable })).toEqual({ matched: false });
  });

  test("newline-separated paths → all matched", () => {
    const r = parseImagePaste("/tmp/a.png\n/tmp/b.gif\r\n", { homedir: () => HOME, checkFile: allReadable });
    expect(r).toEqual({
      matched: true,
      images: [
        { path: "/tmp/a.png", mime: "image/png" },
        { path: "/tmp/b.gif", mime: "image/gif" },
      ],
    });
  });

  test("relative path → matched false", () => {
    expect(parseImagePaste("pics/a.png", { homedir: () => HOME, checkFile: allReadable })).toEqual({ matched: false });
  });

  test("empty and whitespace-only text → matched false", () => {
    expect(parseImagePaste("", deps())).toEqual({ matched: false });
    expect(parseImagePaste("  \n\t ", deps())).toEqual({ matched: false });
  });

  test("unterminated quote → matched false", () => {
    expect(parseImagePaste("'/tmp/a.png", { homedir: () => HOME, checkFile: allReadable })).toEqual({ matched: false });
  });

  test("path that exists but is not readable → matched false", () => {
    const r = parseImagePaste("/tmp/a.png", { homedir: () => HOME, checkFile: () => ({ exists: true, readable: false }) });
    expect(r).toEqual({ matched: false });
  });
});

describe("buildPromptFiles", () => {
  const att = [
    { path: "/tmp/a.png", mime: "image/png", name: "a.png" },
    { path: "/tmp/big.png", mime: "image/png", name: "big.png" },
    { path: "/tmp/gone.jpg", mime: "image/jpeg", name: "gone.jpg" },
  ];

  test("success: small file becomes a data: URI with base64 body", async () => {
    const skipped: string[] = [];
    const files = await buildPromptFiles(
      [att[0]],
      (n) => skipped.push(n),
      {
        stat: async () => ({ size: 3, isFile: true }),
        readFile: async () => new Uint8Array([0x89, 0x50, 0x4e]),
      },
    );
    expect(skipped).toEqual([]);
    expect(files).toEqual([{ uri: "data:image/png;base64,iVBO", name: "a.png" }]);
  });

  test("skip: oversize file and missing file each call onSkip(name); the good one still goes", async () => {
    const skipped: string[] = [];
    const files = await buildPromptFiles(
      att,
      (n) => skipped.push(n),
      {
        stat: async (p) => {
          if (p === "/tmp/gone.jpg") throw new Error("ENOENT");
          return { size: p === "/tmp/big.png" ? MAX_ATTACHMENT_BYTES + 1 : 3, isFile: true };
        },
        readFile: async () => new Uint8Array([1, 2, 3]),
      },
    );
    expect(skipped).toEqual(["big.png", "gone.jpg"]);
    expect(files).toEqual([{ uri: "data:image/png;base64,AQID", name: "a.png" }]);
  });

  test("skip: a file exactly at the 15 MB limit is kept; read failure is skipped", async () => {
    const skipped: string[] = [];
    const files = await buildPromptFiles(
      [att[0], att[1]],
      (n) => skipped.push(n),
      {
        stat: async () => ({ size: MAX_ATTACHMENT_BYTES, isFile: true }),
        readFile: async (p) => {
          if (p === "/tmp/big.png") throw new Error("EACCES");
          return new Uint8Array([1]);
        },
      },
    );
    expect(skipped).toEqual(["big.png"]);
    expect(files.map((f) => f.name)).toEqual(["a.png"]);
  });
});
