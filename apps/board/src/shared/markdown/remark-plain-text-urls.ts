import {
  advanceUrlScanState,
  createUrlScanState,
  isSafePlainTextHttpUrl,
  splitPlainTextUrls,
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

function stripGfmAutolinkTransform(extension: unknown): void {
  if (Array.isArray(extension)) {
    for (const item of extension) stripGfmAutolinkTransform(item);
    return;
  }
  if (typeof extension !== "object" || extension === null) return;
  const transforms: unknown = Reflect.get(extension, "transforms");
  if (!Array.isArray(transforms)) return;
  const filtered = transforms.filter(
    (fn: unknown) => typeof fn !== "function" || fn.name !== "transformGfmAutolinkLiterals",
  );
  if (filtered.length !== transforms.length) {
    Reflect.set(extension, "transforms", filtered);
  }
}

function textToFallbackNodes(text: string): MdastNode[] | null {
  const segments = splitPlainTextUrls(text, { allowWww: true });
  if (!segments.some((segment) => segment.kind !== "text")) return null;
  return segments.map((segment): MdastNode => {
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
    return { type: "text", value: segment.value };
  });
}

function transformPlainTextUrlNodes(node: MdastNode): void {
  if (node.children === undefined) return;
  const next: MdastNode[] = [];
  let changed = false;
  for (const child of node.children) {
    if (child.type === REJECTED_URL_TOKEN) {
      child.type = "text";
      next.push(child);
    } else if (child.type === "text" && typeof child.value === "string") {
      const replaced = textToFallbackNodes(child.value);
      if (replaced !== null) {
        next.push(...replaced);
        changed = true;
      } else {
        next.push(child);
      }
    } else {
      if (!SKIP_FALLBACK_TYPES.has(child.type ?? "")) {
        transformPlainTextUrlNodes(child);
      }
      next.push(child);
    }
  }
  if (changed) node.children = next;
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
 * fallback (for unmatched `[` labels). Disables GFM's built-in protocolAutolink,
 * wwwAutolink, and post-parse transformGfmAutolinkLiterals.
 */
export function remarkPlainTextUrls(this: ProcessorLike): (tree: MdastNode) => void {
  const data = this.data();
  const fromMarkdownExtensions: unknown = Reflect.get(data, "fromMarkdownExtensions");
  stripGfmAutolinkTransform(fromMarkdownExtensions);
  pushDataExtension(data, "micromarkExtensions", createPlainTextUrlMicromarkExtension());
  pushDataExtension(data, "fromMarkdownExtensions", createPlainTextUrlFromMarkdownExtension());
  return transformPlainTextUrlNodes;
}
