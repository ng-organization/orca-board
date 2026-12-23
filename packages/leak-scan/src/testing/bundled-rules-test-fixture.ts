import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { isExecutableFile } from "../index.ts";

/**
 * 从当前装的 gitleaks 程序里读出它自带的规则，照每条规则的正则现造一批假密钥。
 * 规则名单和样本都不写在仓库里：gitleaks 升级后多一条、改一条，这里跟着变。
 */

/** 自带规则里那段写死的结尾：密钥后面只认引号、反引号、空白、分号、换行转义或文末。 */
const STRICT_ENDING = String.raw`(?:[\x60'"\s;]|\\[nr]|$)`;
const VARIABLE_NAME_PREFIX = String.raw`[\w.-]{0,50}?`;
const CONFIG_START = 'title = "gitleaks config"';

const DIGITS = "0123456789";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const WORD = `${DIGITS}${LOWER}${LOWER.toUpperCase()}_`;
const ESCAPED_SETS: Readonly<Record<string, string>> = { d: DIGITS, w: WORD, s: " \t", n: "\n", r: "\r", t: "\t" };

export interface BundledRule {
  readonly id: string;
  readonly regex: string;
  /** 结尾写死、后面跟别的符号就认不出的那一类。 */
  readonly strictEnding: boolean;
  /** 附近出现其中一个词，gitleaks 才会拿这条规则去查。 */
  readonly keywords: readonly string[];
  /** 只查某类文件名的规则，这里是文件名要对上的正则；不挑文件名的是 null。 */
  readonly pathRegex: string | null;
}

export interface KeySample {
  readonly rule: BundledRule;
  /** 造出来的整串；只在内存里用，不许写进失败提示。 */
  readonly text: string;
  /** 规则挑文件名时，放进这个名字的文件才查得到。 */
  readonly fileName: string | null;
  /** 整串一开头就是密钥；否则前面是变量名和等号之类。 */
  readonly startsWithKey: boolean;
  /** 样本里没带规则要的关键词时，隔着空格放在前面。 */
  readonly lead: string;
  /** 这种密钥自己就会用到的符号。 */
  readonly ownSymbols: ReadonlySet<string>;
}

export async function findGitleaksBin(): Promise<string> {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    const candidate = join(dir, "gitleaks");
    if (dir.length > 0 && (await isExecutableFile(candidate))) return candidate;
  }
  throw new Error("gitleaks not found; run tools/install-gitleaks.sh");
}

export function readBundledRules(gitleaksBin: string): readonly BundledRule[] {
  const program = readFileSync(gitleaksBin);
  const start = program.indexOf(CONFIG_START);
  if (start === -1) throw new Error("bundled rules not found inside the gitleaks binary; update how they are read");
  const text = program.subarray(start, program.indexOf(0, start)).toString("utf8");
  return text.split(/^\[\[rules\]\]$/mu).slice(1).flatMap((block) => {
    const id = /^id = "([^"]+)"$/mu.exec(block)?.[1];
    const regex = /^regex = '''(.*?)'''/msu.exec(block)?.[1];
    if (id === undefined || regex === undefined) return [];
    const keywords = /^keywords = \[(.*?)\]/msu.exec(block)?.[1] ?? "";
    return [{
      id,
      keywords: [...keywords.matchAll(/"([^"]+)"/gu)].map((match) => match[1] ?? ""),
      pathRegex: /^path = '''(.*?)'''/msu.exec(block)?.[1] ?? null,
      regex,
      strictEnding: regex.endsWith(STRICT_ENDING),
    }];
  });
}

interface CharSet {
  readonly plain: string;
  readonly symbols: string;
}

function toCharSet(chars: string): CharSet {
  const unique = [...new Set(chars)];
  return {
    plain: unique.filter((ch) => /[A-Za-z0-9]/u.test(ch)).join(""),
    symbols: unique.filter((ch) => !/[A-Za-z0-9]/u.test(ch)).join(""),
  };
}

function expandRange(from: string, to: string): string {
  const start = from.charCodeAt(0);
  const codes = [...Array(to.charCodeAt(0) - start + 1).keys()];
  return codes.map((offset) => String.fromCharCode(start + offset)).join("");
}

/** 照正则走一遍，走出一串能对上的文字。只支持自带规则用到的写法，别的直接报错。 */
class SampleWriter {
  readonly ownSymbols = new Set<string>();
  maxBranches = 1;
  startsWithKey = true;
  private pos = 0;
  private ticks = 0;
  private readonly source: string;
  private readonly branch: number;
  private readonly innerSymbol: string | null;

  constructor(source: string, branch: number, innerSymbol: string | null) {
    this.source = source;
    this.branch = branch;
    this.innerSymbol = innerSymbol;
  }

  write(): string {
    const text = this.alternation(true);
    if (this.pos !== this.source.length) throw new Error(`unsupported regex syntax at offset ${String(this.pos)}`);
    return text;
  }

  private eat(token: string): boolean {
    if (!this.source.startsWith(token, this.pos)) return false;
    this.pos += token.length;
    return true;
  }

  private alternation(topLevel = false): string {
    const starts = [this.pos];
    const branches = [this.sequence()];
    while (this.eat("|")) {
      starts.push(this.pos);
      branches.push(this.sequence());
    }
    this.maxBranches = Math.max(this.maxBranches, branches.length);
    const chosen = this.branch % branches.length;
    if (topLevel) {
      const rest = this.source.slice(starts[chosen]).replace(/^\(\?i\)/u, "");
      this.startsWithKey = !rest.startsWith(VARIABLE_NAME_PREFIX);
    }
    return branches[chosen] ?? "";
  }

  private sequence(): string {
    let out = "";
    while (this.pos < this.source.length && !"|)".includes(this.source[this.pos] ?? "")) out += this.item();
    return out;
  }

  private item(): string {
    if (this.eat(String.raw`\b`) || this.eat("$") || this.eat("^")) return "";
    if (this.eat("(")) return this.group();
    const set = this.eat("[") ? this.bracket() : this.single();
    return this.repeatSet(set);
  }

  private group(): string {
    const flags = /^\?[a-zA-Z-]*([:)])/u.exec(this.source.slice(this.pos));
    if (flags !== null) {
      this.pos += flags[0].length;
      if (flags[1] === ")") return "";
    }
    const body = this.alternation();
    if (!this.eat(")")) throw new Error("unbalanced group in regex");
    if (this.source[this.pos] === "?") this.maxBranches = Math.max(this.maxBranches, 2);
    const [min, max] = this.quantifier();
    const optional = min === 0 && max === 1;
    return body.repeat(optional ? (this.branch + 1) % 2 : min);
  }

  private quantifier(): readonly [min: number, max: number] {
    const match = /^(?:\{(\d+)(,?)(\d*)\}|([?*+]))\??/u.exec(this.source.slice(this.pos));
    if (match === null) return [1, 1];
    this.pos += match[0].length;
    const [, low, comma, high, mark] = match;
    if (mark !== undefined) return [mark === "+" ? 1 : 0, mark === "?" ? 1 : Infinity];
    const min = Number(low);
    if (comma === "") return [min, min];
    return [min, high === "" ? Infinity : Number(high)];
  }

  private single(): CharSet {
    const ch = this.source[this.pos] ?? "";
    this.pos += 1;
    return toCharSet(ch === "\\" ? this.escaped() : ch);
  }

  private escaped(): string {
    const ch = this.source[this.pos] ?? "";
    this.pos += 1;
    if (ch !== "x") return ESCAPED_SETS[ch] ?? ch;
    const code = this.source.slice(this.pos, this.pos + 2);
    this.pos += 2;
    return String.fromCharCode(Number.parseInt(code, 16));
  }

  private bracket(): CharSet {
    if (this.source[this.pos] === "^" || this.source.startsWith("[:", this.pos)) throw new Error("unsupported character class in regex");
    let chars = "";
    while (!this.eat("]")) {
      const from = this.eat("\\") ? this.escaped() : (this.source[this.pos++] ?? "");
      const isRange = from.length === 1 && this.source[this.pos] === "-" && this.source[this.pos + 1] !== "]";
      if (isRange) this.pos += 1;
      chars += isRange ? expandRange(from, this.source[this.pos++] ?? "") : from;
    }
    const set = toCharSet(chars);
    const isKeyBody = set.plain.length >= 6;
    if (isKeyBody) for (const symbol of set.symbols) this.ownSymbols.add(symbol);
    return set;
  }

  private repeatSet(set: CharSet): string {
    const [min] = this.quantifier();
    return [...Array(min).keys()].map((i) => this.pick(set, i > 0 && i < min - 1)).join("");
  }

  private pick(set: CharSet, inside: boolean): string {
    this.ticks += 1;
    if (set.plain.length === 0) return set.symbols[0] ?? "";
    const symbol = this.innerSymbol;
    if (symbol !== null && inside && this.ticks % 9 === 0 && set.symbols.includes(symbol)) return symbol;
    return set.plain[(this.ticks * 7) % set.plain.length] ?? "";
  }
}

/**
 * 一条规则造出几条样本：每个分支一条，密钥自己能带的符号再各来一条。
 * 靠变量名认的规则，分支多半只是等号的不同写法，带符号的样本轮着用一个分支就够。
 */
export function buildKeySamples(rule: BundledRule): readonly KeySample[] {
  const source = rule.strictEnding ? rule.regex.slice(0, -STRICT_ENDING.length) : rule.regex;
  const fileName = rule.pathRegex === null ? null : `sample${new SampleWriter(rule.pathRegex, 0, null).write()}`;
  const samples = new Map<string, KeySample>();
  const add = (branch: number, innerSymbol: string | null): SampleWriter => {
    const writer = new SampleWriter(source, branch, innerSymbol);
    const text = writer.write();
    const hasKeyword = rule.keywords.some((word) => text.toLowerCase().includes(word));
    const lead = hasKeyword || rule.keywords.length === 0 ? "" : `${rule.keywords[0] ?? ""} `;
    samples.set(text, { rule, text, lead, fileName, startsWithKey: writer.startsWithKey, ownSymbols: writer.ownSymbols });
    return writer;
  };
  for (let branch = 0, count = 1; branch < count; branch += 1) {
    const plain = add(branch, null);
    count = plain.maxBranches;
    for (const [i, symbol] of [...plain.ownSymbols].entries()) {
      if (plain.startsWithKey || i % count === branch) add(branch, symbol);
    }
  }
  return [...samples.values()];
}
