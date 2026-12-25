import type { Locale, LocalizedText } from "@orca-board/i18n";
import { createContext, use, useMemo, type ReactElement } from "react";
import Markdown, { type Options as MarkdownOptions, type UrlTransform } from "react-markdown";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkGfmStrikethroughCjkFriendly from "remark-cjk-friendly-gfm-strikethrough/parseOnly";
import remarkGfm from "remark-gfm";
import { MarkdownCodeBlock } from "../markdown/MarkdownCodeBlock.tsx";

export interface HastTreeNode {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastTreeNode[];
}

interface SanitizeContext {
  readonly isRoot: boolean;
  readonly insideAnchor: boolean;
  readonly codeBlockClassName: string | undefined;
}

type TableAlignment = "left" | "center" | "right";

const HTTP_SCHEME_PREFIX = /^https?:\/\//iu;
const ALLOWED_SCHEME_PREFIX = /^(?:https?:\/\/|mailto:)/iu;
const PLAIN_TEXT_HTTP_URL_RE =
  /https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/giu;
const BLOCKED_ELEMENT_TAGS: ReadonlySet<string> = new Set([
  "audio", "embed", "iframe", "image", "object", "picture", "script", "source", "style", "video",
]);
const FORBIDDEN_ATTRIBUTE_NAMES: ReadonlySet<string> = new Set([
  "align", "href", "src", "srcset", "style", "xlink:href", "xlinkhref",
]);

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Checks whether a destination uses an allowlisted http/https protocol with a non-empty hostname. */
function isSafeHttpHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (
    trimmed.length === 0 ||
    hasAsciiControlChar(trimmed) ||
    !HTTP_SCHEME_PREFIX.test(trimmed) ||
    /^https?:\/\/[/?#\\]/iu.test(trimmed)
  ) {
    return false;
  }
  const parsed = URL.parse(trimmed);
  return (
    parsed !== null &&
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    parsed.hostname.length > 0
  );
}

/** Checks whether a Markdown destination uses an allowlisted safe protocol (http, https, mailto). */
export function isSafeMarkdownHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (
    trimmed.length === 0 ||
    hasAsciiControlChar(trimmed) ||
    !ALLOWED_SCHEME_PREFIX.test(trimmed)
  ) {
    return false;
  }
  if (HTTP_SCHEME_PREFIX.test(trimmed)) return isSafeHttpHref(trimmed);
  const parsed = URL.parse(trimmed);
  return parsed !== null && parsed.protocol === "mailto:" && parsed.pathname.length > 0;
}

export interface PlainTextSegment {
  readonly kind: "text" | "url";
  readonly value: string;
}

function countChar(text: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ch) count += 1;
  }
  return count;
}

function trimTrailingUrlPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === "!" || ch === "?") {
      end -= 1;
    } else if (ch === ")" && countChar(raw.slice(0, end), ")") > countChar(raw.slice(0, end), "(")) {
      end -= 1;
    } else if (ch === "]" && countChar(raw.slice(0, end), "]") > countChar(raw.slice(0, end), "[")) {
      end -= 1;
    } else {
      break;
    }
  }
  return raw.slice(0, end);
}

function pushTextSegment(segments: PlainTextSegment[], value: string): void {
  if (value.length === 0) return;
  const last = segments.at(-1);
  if (last?.kind === "text") {
    segments[segments.length - 1] = { kind: "text", value: `${last.value}${value}` };
  } else {
    segments.push({ kind: "text", value });
  }
}

/** Splits plain text into literal text and validated http/https URL segments without parsing Markdown. */
export function splitPlainTextHttpUrls(text: string): readonly PlainTextSegment[] {
  const segments: PlainTextSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(PLAIN_TEXT_HTTP_URL_RE)) {
    const rawMatch = match[0];
    const start = match.index;
    const prevChar = start > 0 ? text.charAt(start - 1) : "";
    if (/[A-Za-z0-9]/u.test(prevChar)) continue;
    const candidate = trimTrailingUrlPunctuation(rawMatch);
    if (!isSafeHttpHref(candidate)) continue;
    pushTextSegment(segments, text.slice(cursor, start));
    segments.push({ kind: "url", value: candidate });
    cursor = start + candidate.length;
  }
  pushTextSegment(segments, text.slice(cursor));
  return segments;
}

/** Strict URL filter passed to react-markdown as defense-in-depth behind HAST sanitization. */
export const safeUrlTransform: UrlTransform = (url, key) => {
  if (key !== "href") return "";
  const trimmed = url.trim();
  return isSafeMarkdownHref(trimmed) ? trimmed : "";
};

function readStringProp(
  properties: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string {
  const raw = properties?.[key];
  return typeof raw === "string" ? raw : "";
}

function parseAlignmentToken(raw: string): TableAlignment | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "left" || lower === "center" || lower === "right") return lower;
  return null;
}

function extractTableAlign(
  properties: Readonly<Record<string, unknown>> | undefined,
): TableAlignment | null {
  if (properties === undefined) return null;
  const alignProp = readStringProp(properties, "align");
  if (alignProp.length > 0) {
    const parsed = parseAlignmentToken(alignProp);
    if (parsed !== null) return parsed;
  }
  const styleProp = readStringProp(properties, "style");
  if (styleProp.length > 0) {
    const match = /text-align\s*:\s*(left|center|right)\b/iu.exec(styleProp);
    if (match?.[1] !== undefined) return parseAlignmentToken(match[1]);
  }
  return null;
}

function mergeClassName(existing: unknown, extra: string): string[] {
  const list: string[] = [];
  if (typeof existing === "string" && existing.length > 0) {
    list.push(existing);
  } else if (Array.isArray(existing)) {
    for (const item of existing) {
      if (typeof item === "string" && item.length > 0) list.push(item);
    }
  }
  if (!list.includes(extra)) list.push(extra);
  return list;
}

function sanitizeElementProperties(
  tag: string,
  properties: Readonly<Record<string, unknown>> | undefined,
  codeBlockClassName: string | undefined,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  if (properties !== undefined) {
    for (const [key, value] of Object.entries(properties)) {
      const lower = key.toLowerCase();
      if (!FORBIDDEN_ATTRIBUTE_NAMES.has(lower) && !lower.startsWith("on")) {
        clean[key] = value;
      }
    }
  }
  if (tag === "th" || tag === "td") {
    const align = extractTableAlign(properties);
    if (align !== null) clean["data-align"] = align;
  }
  if (tag === "pre" && codeBlockClassName !== undefined && codeBlockClassName.length > 0) {
    clean["className"] = mergeClassName(clean["className"], codeBlockClassName);
  }
  if (tag === "input") {
    clean["disabled"] = true;
  }
  return clean;
}

function replaceImageNode(node: HastTreeNode, insideAnchor: boolean): HastTreeNode | null {
  const alt = readStringProp(node.properties, "alt");
  const title = readStringProp(node.properties, "title");
  const src = readStringProp(node.properties, "src").trim();
  const safeSrc = isSafeMarkdownHref(src);
  let label = alt;
  if (label.trim().length === 0) {
    label = title.trim().length > 0 ? title : safeSrc ? src : alt;
  }
  if (label.length === 0) return null;
  if (!insideAnchor && safeSrc) {
    return {
      type: "element",
      tagName: "a",
      properties: { href: src, target: "_blank", rel: "noopener noreferrer" },
      children: [{ type: "text", value: label }],
    };
  }
  return {
    type: "element",
    tagName: "span",
    properties: {},
    children: [{ type: "text", value: label }],
  };
}

function transformRawNode(node: HastTreeNode, isRoot: boolean): HastTreeNode {
  const rawValue = typeof node.value === "string" ? node.value : "";
  if (isRoot && rawValue.trim().length > 0) {
    return {
      type: "element",
      tagName: "p",
      properties: {},
      children: [{ type: "text", value: rawValue }],
    };
  }
  return { type: "text", value: rawValue };
}

function transformElementNode(node: HastTreeNode, context: SanitizeContext): readonly HastTreeNode[] {
  const tag = (node.tagName ?? "").toLowerCase();
  if (tag === "img") {
    const replacement = replaceImageNode(node, context.insideAnchor);
    return replacement !== null ? [replacement] : [];
  }
  if (BLOCKED_ELEMENT_TAGS.has(tag)) {
    return sanitizeChildList(node.children, { ...context, isRoot: false });
  }
  if (tag === "a") {
    const rawHref = readStringProp(node.properties, "href").trim();
    const safeHref = isSafeMarkdownHref(rawHref);
    const children = sanitizeChildList(node.children, {
      ...context,
      isRoot: false,
      insideAnchor: context.insideAnchor || safeHref,
    });
    if (!safeHref || context.insideAnchor) {
      return [{ type: "element", tagName: "span", properties: {}, children }];
    }
    return [{ ...node, properties: { href: rawHref, target: "_blank", rel: "noopener noreferrer" }, children }];
  }
  const sanitized: HastTreeNode = {
    ...node,
    properties: sanitizeElementProperties(tag, node.properties, context.codeBlockClassName),
    children: sanitizeChildList(node.children, { ...context, isRoot: false }),
  };
  if (tag === "table") {
    return [{ type: "element", tagName: "div", properties: { className: ["safe-markdown-table-wrap"] }, children: [sanitized] }];
  }
  return [sanitized];
}

function sanitizeChildList(
  children: readonly HastTreeNode[] | undefined,
  context: SanitizeContext,
): HastTreeNode[] {
  if (children === undefined) return [];
  const next: HastTreeNode[] = [];
  for (const child of children) {
    if (child.type === "raw") {
      next.push(transformRawNode(child, context.isRoot));
    } else if (child.type === "element") {
      next.push(...transformElementNode(child, context));
    } else if (child.type === "text") {
      next.push({ type: "text", value: child.value ?? "" });
    } else if (child.children !== undefined) {
      next.push(...sanitizeChildList(child.children, { ...context, isRoot: false }));
    }
  }
  return next;
}

/** Creates the HAST sanitization plugin enforcing SafeMarkdown element, attribute, and node allowlists. */
export function createRehypeSafeMarkdown(
  codeBlockClassName?: string,
): () => (tree: HastTreeNode) => void {
  return () =>
    (tree: HastTreeNode): void => {
      tree.children = sanitizeChildList(tree.children, {
        isRoot: true,
        insideAnchor: false,
        codeBlockClassName,
      });
    };
}

const REMARK_PLUGINS: NonNullable<MarkdownOptions["remarkPlugins"]> = [
  remarkGfm,
  remarkCjkFriendly,
  remarkGfmStrikethroughCjkFriendly,
];

interface SafeMarkdownCodeContextValue {
  readonly locale: Locale;
  readonly onQuoteCode: ((codeText: string) => void) | undefined;
}

const SafeMarkdownCodeContext = createContext<SafeMarkdownCodeContextValue>({
  locale: "zh-CN",
  onQuoteCode: undefined,
});

function SafeMarkdownPre(props: { readonly node?: unknown; readonly className?: string | undefined }): ReactElement {
  const { locale, onQuoteCode } = use(SafeMarkdownCodeContext);
  return <MarkdownCodeBlock locale={locale} preClassName={props.className} preHastNode={props.node} onQuoteCode={onQuoteCode} />;
}

const MARKDOWN_COMPONENTS: NonNullable<MarkdownOptions["components"]> = { pre: SafeMarkdownPre };

export interface SafeMarkdownProps {
  readonly content: LocalizedText;
  readonly locale?: Locale | undefined;
  readonly className?: string;
  readonly codeBlockClassName?: string;
  readonly onQuoteCode?: ((codeText: string) => void) | undefined;
}

/**
 * Shared untrusted-content Markdown renderer for AI replies and GitHub issues.
 * Preserves raw HTML as literal text, blocks external media requests, enforces an
 * http/https/mailto link allowlist, and strips inline styles to satisfy CSP (ADR 0014).
 */
export function SafeMarkdown(props: SafeMarkdownProps): ReactElement {
  const { content, locale = "zh-CN", className, codeBlockClassName, onQuoteCode } = props;
  const rehypePlugins = useMemo<NonNullable<MarkdownOptions["rehypePlugins"]>>(() => [createRehypeSafeMarkdown(codeBlockClassName)], [codeBlockClassName]);
  const codeContextValue = useMemo<SafeMarkdownCodeContextValue>(() => ({ locale, onQuoteCode }), [locale, onQuoteCode]);
  const wrapperClassName = className !== undefined && className.length > 0 ? `safe-markdown ${className}` : "safe-markdown";
  return (
    <SafeMarkdownCodeContext value={codeContextValue}>
      <div className={wrapperClassName}>
        <Markdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={rehypePlugins} urlTransform={safeUrlTransform} components={MARKDOWN_COMPONENTS}>
          {content}
        </Markdown>
      </div>
    </SafeMarkdownCodeContext>
  );
}
