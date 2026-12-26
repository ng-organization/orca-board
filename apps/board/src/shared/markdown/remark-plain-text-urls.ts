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

interface ProcessorLike {
  data: () => object;
}

const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//iu;
const WWW_PREFIX_RE = /^www\./iu;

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
  rawLength: number;
  trimmedLength: number;
  accepted: boolean;
}

function evaluateCandidate(raw: string, result: CandidateScanResult): boolean {
  if (HTTP_SCHEME_PREFIX_RE.test(raw)) {
    const trimmed = trimTrailingUrlPunctuation(raw);
    result.kind = "http";
    result.rawLength = raw.length;
    result.trimmedLength = trimmed.length;
    result.accepted = isSafePlainTextHttpUrl(trimmed);
    return true;
  }
  if (WWW_PREFIX_RE.test(raw) && raw.length > 4) {
    const trimmed = trimTrailingUrlPunctuation(raw);
    result.kind = "www";
    result.rawLength = raw.length;
    result.trimmedLength = trimmed.length;
    result.accepted = trimmed.length > 4 && isSafePlainTextHttpUrl(`http://${trimmed}`);
    return true;
  }
  return false;
}

function createPrefixScanner(result: CandidateScanResult): MicromarkConstruct {
  return {
    partial: true,
    tokenize(effects, ok, nok) {
      let buffer = "";
      let prefixLen = 0;
      const scanState = createUrlScanState();

      const start: MicromarkState = (code) => {
        if (code === CODE_UPPER_H || code === CODE_LOWER_H || code === CODE_UPPER_W || code === CODE_LOWER_W) {
          buffer = String.fromCodePoint(code);
          effects.consume(code);
          return readPrefix;
        }
        return nok(code);
      };

      const readPrefix: MicromarkState = (code) => {
        if (code === null || code < 0) return nok(code);
        const ch = String.fromCodePoint(code);
        const next = `${buffer}${ch}`;
        if (HTTP_SCHEME_PREFIX_RE.test(next)) {
          buffer = next;
          prefixLen = next.length;
          effects.consume(code);
          return readBody;
        }
        if (WWW_PREFIX_RE.test(next)) {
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
        return nok(code);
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
        if (buffer.length <= prefixLen) return nok(code);
        return evaluateCandidate(buffer, result) ? ok(code) : nok(code);
      };

      return start;
    },
  };
}

function isPartialPrefix(value: string): boolean {
  const lower = value.toLowerCase();
  return "https://".startsWith(lower) || "http://".startsWith(lower) || "www.".startsWith(lower);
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
    rawLength: 0,
    trimmedLength: 0,
    accepted: false,
  };

  const afterCheck: MicromarkState = () => {
    if (!result.accepted) {
      effects.enter("data");
      return consumeExactUtf16Length(effects, result.rawLength, (code) => {
        effects.exit("data");
        return ok(code);
      });
    }
    const tokenType = result.kind === "www" ? "literalAutolinkWww" : "literalAutolinkHttp";
    effects.enter("literalAutolink");
    effects.enter(tokenType);
    return consumeExactUtf16Length(effects, result.trimmedLength, (code) => {
      effects.exit(tokenType);
      effects.exit("literalAutolink");
      return ok(code);
    });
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

/**
 * Remark plugin that parses bare http/https and www URLs directly during micromark
 * tokenization using the shared CJK-aware boundary rules, disabling GFM's built-in
 * protocolAutolink and wwwAutolink constructs.
 */
export function remarkPlainTextUrls(this: ProcessorLike): void {
  const data = this.data();
  const existing: unknown = Reflect.get(data, "micromarkExtensions");
  const extension = createPlainTextUrlMicromarkExtension();
  if (Array.isArray(existing)) {
    existing.push(extension);
  } else {
    Reflect.set(data, "micromarkExtensions", [extension]);
  }
}
