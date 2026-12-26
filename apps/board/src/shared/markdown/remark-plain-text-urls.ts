import {
  advanceUrlScanState,
  createUrlScanState,
  isSafePlainTextHttpUrl,
  trimTrailingUrlPunctuation,
} from "./plain-text-http-urls.ts";

type MicromarkCode = number | null;
type MicromarkState = (code: MicromarkCode) => MicromarkState | undefined;

interface MicromarkToken {
  readonly type: string;
  _balanced?: boolean;
  _plainTextUrlWalkedInto?: boolean;
}

type MicromarkEvent = readonly ["enter" | "exit", MicromarkToken, unknown];

interface MicromarkEffects {
  enter: (type: string) => MicromarkToken;
  exit: (type: string) => MicromarkToken;
  consume: (code: MicromarkCode) => void;
  check: (
    construct: MicromarkConstruct,
    ok: MicromarkState,
    nok: MicromarkState,
  ) => MicromarkState;
}

interface MicromarkTokenizeContext {
  readonly previous: MicromarkCode;
  readonly events: readonly MicromarkEvent[];
}

type MicromarkTokenizer = (
  this: MicromarkTokenizeContext,
  effects: MicromarkEffects,
  ok: MicromarkState,
  nok: MicromarkState,
) => MicromarkState;

interface MicromarkConstruct {
  readonly name?: string;
  readonly tokenize: MicromarkTokenizer;
  readonly previous?: (code: MicromarkCode) => boolean;
  readonly partial?: boolean;
}

interface MicromarkExtension {
  readonly disable?: {
    readonly null?: readonly string[];
  };
  readonly text?: Readonly<Record<number, MicromarkConstruct | readonly MicromarkConstruct[]>>;
}

interface MdastNode {
  type?: string;
  title?: string | null;
  url?: string;
  value?: string;
  data?: {
    readonly hProperties?: Readonly<Record<string, unknown>>;
  };
  children?: MdastNode[];
}

interface FromMarkdownContext {
  readonly stack: MdastNode[];
  enter: (node: MdastNode, token: MicromarkToken) => void;
  exit: (token: MicromarkToken) => void;
  sliceSerialize: (token: MicromarkToken) => string;
}

interface FromMarkdownExtension {
  readonly enter?: Readonly<Record<string, (this: FromMarkdownContext, token: MicromarkToken) => void>>;
  readonly exit?: Readonly<Record<string, (this: FromMarkdownContext, token: MicromarkToken) => void>>;
}

interface ProcessorLike {
  data: () => object;
}

const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//iu;
const WWW_PREFIX_RE = /^www\./iu;

const REJECTED_URL_TOKEN = "plainTextRejectedUrl";
const HTTP_URL_TOKEN = "plainTextHttpUrl";
const SCAN_TOKEN = "plainTextUrlScan";

const SKIP_FALLBACK_TYPES: ReadonlySet<string> = new Set([
  "link",
  "linkReference",
  "code",
  "inlineCode",
  "html",
  "yaml",
  "definition",
]);

const CODE_UPPER_H = 72;
const CODE_LOWER_H = 104;
const CODE_UPPER_W = 87;
const CODE_LOWER_W = 119;

function isAsciiAlphanumeric(code: MicromarkCode): boolean {
  if (code === null || code < 0) return false;
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function previousAllowed(code: MicromarkCode): boolean {
  return !isAsciiAlphanumeric(code);
}

function hasUnbalancedLabel(events: readonly MicromarkEvent[]): boolean {
  let index = events.length;
  let result = false;
  while (index > 0) {
    index -= 1;
    const event = events[index];
    if (event === undefined) continue;
    const token = event[1];
    if ((token.type === "labelLink" || token.type === "labelImage") && token._balanced !== true) {
      result = true;
      break;
    }
    if (token._plainTextUrlWalkedInto === true) {
      result = false;
      break;
    }
  }
  const lastEvent = events.at(-1);
  if (lastEvent !== undefined && !result) {
    lastEvent[1]._plainTextUrlWalkedInto = true;
  }
  return result;
}

interface CandidateScanResult {
  kind: "http" | "www";
  trimmedLength: number;
  accepted: boolean;
}

function evaluateCandidate(raw: string, result: CandidateScanResult): boolean {
  if (HTTP_SCHEME_PREFIX_RE.test(raw)) {
    const trimmed = trimTrailingUrlPunctuation(raw);
    result.kind = "http";
    result.trimmedLength = trimmed.length;
    result.accepted = isSafePlainTextHttpUrl(trimmed);
    return true;
  }
  if (WWW_PREFIX_RE.test(raw) && raw.length > 4) {
    const trimmed = trimTrailingUrlPunctuation(raw);
    result.kind = "www";
    result.trimmedLength = trimmed.length;
    result.accepted = trimmed.length > 4 && isSafePlainTextHttpUrl(`http://${trimmed}`);
    return true;
  }
  return false;
}

function isPartialPrefix(value: string): boolean {
  const lower = value.toLowerCase();
  return "https://".startsWith(lower) || "http://".startsWith(lower) || "www.".startsWith(lower);
}

function createPrefixScanner(result: CandidateScanResult): MicromarkConstruct {
  return {
    partial: true,
    tokenize(effects, ok, nok) {
      let buffer = "";
      let prefixLen = 0;
      const scanState = createUrlScanState();

      const reject: MicromarkState = (code) => {
        effects.exit(SCAN_TOKEN);
        return nok(code);
      };

      const start: MicromarkState = (code) => {
        if (code === CODE_UPPER_H || code === CODE_LOWER_H || code === CODE_UPPER_W || code === CODE_LOWER_W) {
          effects.enter(SCAN_TOKEN);
          buffer = String.fromCodePoint(code);
          effects.consume(code);
          return readPrefix;
        }
        return nok(code);
      };

      const readPrefix: MicromarkState = (code) => {
        if (code === null || code < 0) return reject(code);
        const ch = String.fromCodePoint(code);
        const next = `${buffer}${ch}`;
        if (HTTP_SCHEME_PREFIX_RE.test(next) || WWW_PREFIX_RE.test(next)) {
          buffer = next;
          prefixLen = next.length;
          effects.consume(code);
          return readBody;
        }
        if (isPartialPrefix(next)) {
          buffer = next;
          effects.consume(code);
          return readPrefix;
        }
        return reject(code);
      };

      const readBody: MicromarkState = (code) => {
        if (code === null || code < 0) return finish(code);
        const ch = String.fromCodePoint(code);
        if (!advanceUrlScanState(scanState, ch)) return finish(code);
        buffer += ch;
        effects.consume(code);
        return readBody;
      };

      const finish: MicromarkState = (code) => {
        if (buffer.length <= prefixLen || !evaluateCandidate(buffer, result)) {
          return reject(code);
        }
        effects.exit(SCAN_TOKEN);
        return ok(code);
      };

      return start;
    },
  };
}

function consumeExactUtf16Length(
  effects: MicromarkEffects,
  targetLength: number,
  done: MicromarkState,
): MicromarkState {
  let consumed = 0;
  const step: MicromarkState = (code) => {
    if (consumed >= targetLength || code === null || code < 0) return done(code);
    consumed += code > 0xffff ? 2 : 1;
    effects.consume(code);
    return consumed >= targetLength ? done : step;
  };
  return step;
}

const tokenizePlainTextUrl: MicromarkTokenizer = function tokenizePlainTextUrl(effects, ok, nok) {
  const result: CandidateScanResult = {
    kind: "http",
    trimmedLength: 0,
    accepted: false,
  };

  const afterCheck: MicromarkState = (code) => {
    if (!result.accepted) {
      effects.enter(REJECTED_URL_TOKEN);
      return consumeExactUtf16Length(effects, result.trimmedLength, (nextCode) => {
        effects.exit(REJECTED_URL_TOKEN);
        return ok(nextCode);
      })(code);
    }
    if (result.kind === "http") {
      effects.enter(HTTP_URL_TOKEN);
      return consumeExactUtf16Length(effects, result.trimmedLength, (nextCode) => {
        effects.exit(HTTP_URL_TOKEN);
        return ok(nextCode);
      })(code);
    }
    effects.enter("literalAutolink");
    effects.enter("literalAutolinkWww");
    return consumeExactUtf16Length(effects, result.trimmedLength, (nextCode) => {
      effects.exit("literalAutolinkWww");
      effects.exit("literalAutolink");
      return ok(nextCode);
    })(code);
  };

  return (code) => {
    if (!previousAllowed(this.previous) || hasUnbalancedLabel(this.events)) {
      return nok(code);
    }
    return effects.check(createPrefixScanner(result), afterCheck, nok)(code);
  };
};

const plainTextUrlConstruct: MicromarkConstruct = {
  name: "plainTextUrl",
  tokenize: tokenizePlainTextUrl,
  previous: previousAllowed,
};

function createPlainTextUrlMicromarkExtension(): MicromarkExtension {
  return {
    disable: { null: ["protocolAutolink", "wwwAutolink"] },
    text: {
      [CODE_UPPER_H]: plainTextUrlConstruct,
      [CODE_LOWER_H]: plainTextUrlConstruct,
      [CODE_UPPER_W]: plainTextUrlConstruct,
      [CODE_LOWER_W]: plainTextUrlConstruct,
    },
  };
}

function createPlainTextUrlFromMarkdownExtension(): FromMarkdownExtension {
  return {
    enter: {
      [REJECTED_URL_TOKEN](token) {
        this.enter({ type: REJECTED_URL_TOKEN, value: "" }, token);
      },
      [HTTP_URL_TOKEN](token) {
        this.enter({ type: "link", title: null, url: "", children: [] }, token);
      },
    },
    exit: {
      [REJECTED_URL_TOKEN](token) {
        const node = this.stack.at(-1);
        if (node !== undefined) {
          node.value = this.sliceSerialize(token);
        }
        this.exit(token);
      },
      [HTTP_URL_TOKEN](token) {
        const raw = this.sliceSerialize(token);
        const node = this.stack.at(-1);
        if (node !== undefined) {
          node.url = raw;
          node.data = { hProperties: { href: raw } };
          node.children = [{ type: "text", value: raw }];
        }
        this.exit(token);
      },
    },
  };
}

type MdastTransform = (tree: MdastNode) => void;

const HTTP_OR_WWW_START_RE = /https?:\/\/|www\./giu;

function collectGfmAutolinkExtensions(extension: unknown, matches: object[]): void {
  if (Array.isArray(extension)) {
    for (const item of extension) collectGfmAutolinkExtensions(item, matches);
    return;
  }
  if (typeof extension !== "object" || extension === null) return;
  const enter: unknown = Reflect.get(extension, "enter");
  if (typeof enter === "object" && enter !== null && Object.hasOwn(enter, "literalAutolink")) {
    matches.push(extension);
  }
}

function extractGfmAutolinkTransform(extensions: unknown): MdastTransform {
  const matches: object[] = [];
  collectGfmAutolinkExtensions(extensions, matches);
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly 1 GFM literalAutolink extension in fromMarkdownExtensions, found ${String(matches.length)}`,
    );
  }
  const target = matches[0];
  if (target === undefined) {
    throw new Error("GFM literalAutolink extension missing");
  }
  const transforms: unknown = Reflect.get(target, "transforms");
  if (!Array.isArray(transforms) || transforms.length !== 1 || typeof transforms[0] !== "function") {
    const count = Array.isArray(transforms) ? String(transforms.length) : "none";
    throw new Error(
      `Expected exactly 1 transform function on GFM literalAutolink extension, found ${count}`,
    );
  }
  const transformFn: unknown = transforms[0];
  if (typeof transformFn !== "function") {
    throw new Error("Expected GFM literalAutolink transform to be a function");
  }
  Reflect.set(target, "transforms", []);
  return (tree: MdastNode): void => {
    Reflect.apply(transformFn, undefined, [tree]);
  };
}

interface FallbackSegment {
  readonly kind: "text" | "http" | "www" | "rejected";
  readonly value: string;
}

function scanFallbackCandidateEnd(text: string, schemeEnd: number): number {
  const scanState = createUrlScanState();
  let index = schemeEnd;
  while (index < text.length) {
    const ch = String.fromCodePoint(text.codePointAt(index) ?? 0);
    if (!advanceUrlScanState(scanState, ch)) break;
    index += ch.length;
  }
  return index;
}

function resolveFallbackSegment(
  text: string,
  start: number,
  prefix: string,
): { readonly segment: FallbackSegment; readonly end: number } | null {
  const prevCode = start > 0 ? (text.codePointAt(start - 1) ?? null) : null;
  if (!previousAllowed(prevCode)) return null;
  const schemeEnd = start + prefix.length;
  const rawEnd = scanFallbackCandidateEnd(text, schemeEnd);
  if (rawEnd <= schemeEnd) {
    return { segment: { kind: "rejected", value: prefix }, end: schemeEnd };
  }
  const raw = text.slice(start, rawEnd);
  const result: CandidateScanResult = { kind: "http", trimmedLength: 0, accepted: false };
  if (!evaluateCandidate(raw, result) || !result.accepted) {
    return { segment: { kind: "rejected", value: raw }, end: rawEnd };
  }
  const accepted = raw.slice(0, result.trimmedLength);
  return { segment: { kind: result.kind, value: accepted }, end: start + accepted.length };
}

function splitFallbackText(text: string): FallbackSegment[] | null {
  const segments: FallbackSegment[] = [];
  let cursor = 0;
  let foundUrl = false;
  for (const match of text.matchAll(HTTP_OR_WWW_START_RE)) {
    const start = match.index;
    if (start < cursor) continue;
    const resolved = resolveFallbackSegment(text, start, match[0]);
    if (resolved === null) continue;
    foundUrl = true;
    if (start > cursor) {
      segments.push({ kind: "text", value: text.slice(cursor, start) });
    }
    segments.push(resolved.segment);
    cursor = resolved.end;
  }
  if (!foundUrl) return null;
  if (cursor < text.length) {
    segments.push({ kind: "text", value: text.slice(cursor) });
  }
  return segments;
}

function fallbackSegmentToNode(segment: FallbackSegment): MdastNode {
  if (segment.kind === "http") {
    return {
      type: "link",
      title: null,
      url: segment.value,
      data: { hProperties: { href: segment.value } },
      children: [{ type: "text", value: segment.value }],
    };
  }
  if (segment.kind === "www") {
    return {
      type: "link",
      title: null,
      url: `http://${segment.value}`,
      children: [{ type: "text", value: segment.value }],
    };
  }
  if (segment.kind === "rejected") {
    return { type: REJECTED_URL_TOKEN, value: segment.value };
  }
  return { type: "text", value: segment.value };
}

function replaceAndProtectUrlNodes(node: MdastNode): void {
  if (node.children === undefined) return;
  const next: MdastNode[] = [];
  let changed = false;
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string") {
      const segments = splitFallbackText(child.value);
      if (segments !== null) {
        next.push(...segments.map(fallbackSegmentToNode));
        changed = true;
        continue;
      }
    } else if (child.type !== REJECTED_URL_TOKEN && !SKIP_FALLBACK_TYPES.has(child.type ?? "")) {
      replaceAndProtectUrlNodes(child);
    }
    next.push(child);
  }
  if (changed) node.children = next;
}

function restoreRejectedUrlNodes(node: MdastNode): void {
  if (node.children === undefined) return;
  for (const child of node.children) {
    if (child.type === REJECTED_URL_TOKEN) {
      child.type = "text";
    } else if (!SKIP_FALLBACK_TYPES.has(child.type ?? "")) {
      restoreRejectedUrlNodes(child);
    }
  }
}

function pushDataExtension(data: object, key: string, extension: unknown): void {
  const existing: unknown = Reflect.get(data, key);
  if (Array.isArray(existing)) {
    existing.push(extension);
  } else {
    Reflect.set(data, key, [extension]);
  }
}

/**
 * Remark plugin that parses bare http/https and www URLs using one shared
 * CJK-aware boundary rule across both micromark tokenization and mdast text
 * fallback (for unmatched `[` labels). Extracts GFM's built-in autolink
 * transform by its `enter.literalAutolink` key (never function name), protects
 * rejected URL candidates as placeholder nodes while running GFM's transform on
 * the remaining text (preserving email/mailto autolinks), and restores
 * rejected URLs back to literal text afterward.
 */
export function remarkPlainTextUrls(this: ProcessorLike): (tree: MdastNode) => void {
  const data = this.data();
  const fromMarkdownExtensions: unknown = Reflect.get(data, "fromMarkdownExtensions");
  const gfmAutolinkTransform = extractGfmAutolinkTransform(fromMarkdownExtensions);
  pushDataExtension(data, "micromarkExtensions", createPlainTextUrlMicromarkExtension());
  pushDataExtension(data, "fromMarkdownExtensions", createPlainTextUrlFromMarkdownExtension());
  return (tree: MdastNode): void => {
    replaceAndProtectUrlNodes(tree);
    gfmAutolinkTransform(tree);
    restoreRejectedUrlNodes(tree);
  };
}
