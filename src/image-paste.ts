import { accessSync, constants, statSync } from "node:fs";
import { stat as fsStat, readFile as fsReadFile } from "node:fs/promises";
import { homedir as osHomedir } from "node:os";
import { extname } from "node:path";

// ---------------------------------------------------------------------------
// Image-path detection for pasted / dragged text (Stage 15.20).
//
// Pure parsing lives here so it can be unit-tested with injected fs/home
// lookups. Nothing in this module touches the editor or the backend.
// ---------------------------------------------------------------------------

export const IMAGE_EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

// Raw file size above which an attachment is skipped at submit time. Base64
// inflates by ~4/3, so 15 MB keeps the payload under the 20 MB server cap.
export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

export type ParsedImage = { path: string; mime: string };

export type ParseImagePasteResult =
  | { matched: true; images: ParsedImage[] }
  | { matched: false };

export type ParseImagePasteDeps = {
  homedir?: () => string;
  checkFile?: (path: string) => { exists: boolean; readable: boolean };
};

function defaultCheckFile(path: string): { exists: boolean; readable: boolean } {
  try {
    if (!statSync(path).isFile()) return { exists: false, readable: false };
  } catch {
    return { exists: false, readable: false };
  }
  try {
    accessSync(path, constants.R_OK);
    return { exists: true, readable: true };
  } catch {
    return { exists: true, readable: false };
  }
}

// Split on unquoted whitespace. Handles backslash escapes (iTerm/Terminal drag
// escapes spaces as "\ "), single quotes (literal), and double quotes (with
// \" and \\ escapes). Returns null on an unterminated quote or a trailing
// backslash, which makes the whole paste non-matching.
function tokenize(input: string): string[] | null {
  const tokens: string[] = [];
  let cur = "";
  let inToken = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (inToken) {
        tokens.push(cur);
        cur = "";
        inToken = false;
      }
      i++;
      continue;
    }
    inToken = true;
    if (ch === "\\") {
      if (i + 1 >= input.length) return null;
      cur += input[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'") {
      const end = input.indexOf("'", i + 1);
      if (end === -1) return null;
      cur += input.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < input.length) {
        const c = input[i];
        if (c === '"') {
          closed = true;
          i++;
          break;
        }
        if (c === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
          cur += input[i + 1];
          i += 2;
          continue;
        }
        cur += c;
        i++;
      }
      if (!closed) return null;
      continue;
    }
    cur += ch;
    i++;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

// Resolve one token to an absolute path, or null if it cannot be an image path.
function resolveToken(token: string, home: () => string): string | null {
  let p: string;
  if (token.startsWith("file://")) {
    let rest = token.slice("file://".length);
    if (rest.startsWith("localhost/")) rest = rest.slice("localhost".length);
    if (!rest.startsWith("/")) return null;
    try {
      p = decodeURIComponent(rest);
    } catch {
      return null;
    }
  } else if (token === "~" || token.startsWith("~/")) {
    p = home().replace(/\/+$/, "") + token.slice(1);
  } else {
    p = token;
  }
  return p.startsWith("/") ? p : null;
}

/**
 * Detect whether pasted text consists entirely of image file paths.
 * All-or-nothing: every whitespace/newline-separated token must resolve to an
 * absolute path with an image extension that exists and is readable.
 */
export function parseImagePaste(
  text: string,
  deps: ParseImagePasteDeps = {},
): ParseImagePasteResult {
  const NO: ParseImagePasteResult = { matched: false };
  const trimmed = text.trim();
  if (!trimmed) return NO;

  const tokens = tokenize(trimmed);
  if (!tokens || tokens.length === 0) return NO;

  const home = deps.homedir ?? osHomedir;
  const check = deps.checkFile ?? defaultCheckFile;

  const images: ParsedImage[] = [];
  for (const token of tokens) {
    const path = resolveToken(token, home);
    if (path === null) return NO;
    const ext = extname(path).slice(1).toLowerCase();
    if (!Object.hasOwn(IMAGE_EXT_MIME, ext)) return NO;
    const st = check(path);
    if (!st.exists || !st.readable) return NO;
    images.push({ path, mime: IMAGE_EXT_MIME[ext] });
  }
  return { matched: true, images };
}

export type PromptFileDeps = {
  stat?: (path: string) => Promise<{ size: number; isFile: boolean }>;
  readFile?: (path: string) => Promise<Uint8Array>;
};

async function defaultStat(path: string): Promise<{ size: number; isFile: boolean }> {
  const s = await fsStat(path);
  return { size: s.size, isFile: s.isFile() };
}

/**
 * Read each attachment and encode it as a data: URI for session.prompt.
 * Attachments that are missing, not regular files, over MAX_ATTACHMENT_BYTES,
 * or unreadable are skipped; onSkip(name) is called once for each.
 */
export async function buildPromptFiles(
  attachments: ReadonlyArray<{ path: string; mime: string; name: string }>,
  onSkip: (name: string) => void,
  deps: PromptFileDeps = {},
): Promise<Array<{ uri: string; name: string }>> {
  const stat = deps.stat ?? defaultStat;
  const readFile = deps.readFile ?? ((p: string) => fsReadFile(p));
  const out: Array<{ uri: string; name: string }> = [];

  for (const a of attachments) {
    let skip = false;
    try {
      const st = await stat(a.path);
      if (!st.isFile || st.size > MAX_ATTACHMENT_BYTES) skip = true;
    } catch {
      skip = true;
    }
    if (!skip) {
      try {
        const data = await readFile(a.path);
        const b64 = Buffer.from(data).toString("base64");
        out.push({ uri: `data:${a.mime};base64,${b64}`, name: a.name });
        continue;
      } catch {
        skip = true;
      }
    }
    if (skip) onSkip(a.name);
  }
  return out;
}
