import { t, type Locale } from "@orca-board/i18n";
import {
  useEffect,
  useRef,
  useState,
  type ReactElement,
} from "react";

const COPIED_RESET_MS = 1_500;
const CODE_ACTION_BTN_CLASS =
  "inline-flex cursor-pointer appearance-none items-center gap-1 rounded-md border-0 bg-bg-raised px-2 py-1 font-sans text-caption leading-tight font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-bg-raised-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

export interface PreCodeMeta {
  readonly language: string;
  readonly codeClassName: string | undefined;
  readonly rawCode: string;
  readonly codeText: string;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function readHastText(node: unknown): string {
  if (!isRecord(node)) return "";
  if (node["type"] === "text" && typeof node["value"] === "string") {
    return node["value"];
  }
  const children = node["children"];
  if (!Array.isArray(children)) return "";
  return children.map(readHastText).join("");
}

function readClassTokens(rawClass: unknown): readonly string[] {
  if (typeof rawClass === "string") {
    return rawClass.split(/\s+/u).filter((item) => item.length > 0);
  }
  if (!Array.isArray(rawClass)) return [];
  const tokens: string[] = [];
  for (const item of rawClass) {
    if (typeof item === "string") {
      tokens.push(...item.split(/\s+/u).filter((part) => part.length > 0));
    }
  }
  return tokens;
}

function findCodeChildClassTokens(children: unknown): readonly string[] {
  if (!Array.isArray(children)) return [];
  for (const child of children) {
    if (!isRecord(child) || child["tagName"] !== "code") continue;
    const props = child["properties"];
    if (isRecord(props)) return readClassTokens(props["className"]);
  }
  return [];
}

export function extractPreCodeMeta(preHastNode: unknown): PreCodeMeta {
  if (!isRecord(preHastNode)) {
    return { language: "", codeClassName: undefined, rawCode: "", codeText: "" };
  }
  const rawCode = readHastText(preHastNode);
  const codeText = rawCode.replace(/\r?\n$/u, "");
  const tokens = findCodeChildClassTokens(preHastNode["children"]);
  let language = "";
  for (const token of tokens) {
    const match = /^language-([A-Za-z0-9_+#.-]+)$/iu.exec(token);
    if (match?.[1] !== undefined) {
      language = match[1];
      break;
    }
  }
  const codeClassName = tokens.length > 0 ? tokens.join(" ") : undefined;
  return { language, codeClassName, rawCode, codeText };
}

function CodeQuoteIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-3 shrink-0 text-text-muted"
    >
      <path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z" />
      <path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z" />
    </svg>
  );
}

function CodeCopyIcon(props: { readonly copied: boolean }): ReactElement {
  if (props.copied) {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.2}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="size-3 shrink-0 text-status-done-fg"
      >
        <polyline points="20 6 9 17 4 12" />
      </svg>
    );
  }
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-3 shrink-0 text-text-muted"
    >
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function readClipboardWriter(): ((text: string) => Promise<void>) | null {
  if (typeof navigator === "undefined") return null;
  const rawClip: unknown = Reflect.get(navigator, "clipboard");
  if (!isRecord(rawClip)) return null;
  const writeFn = rawClip["writeText"];
  if (typeof writeFn !== "function") return null;
  return (text: string) => navigator.clipboard.writeText(text);
}

function useCodeCopyController(codeText: string): {
  readonly copied: boolean;
  readonly copy: () => void;
} {
  const [copied, setCopied] = useState<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = (): void => {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
    };
  }, []);

  const resetCopiedOnFailure = (): void => {
    if (!mountedRef.current) return;
    clearTimer();
    setCopied(false);
  };

  const copy = (): void => {
    const writeClipboard = readClipboardWriter();
    if (writeClipboard === null) return;
    Promise.resolve()
      .then(() => writeClipboard(codeText))
      .then(() => {
        if (!mountedRef.current) return;
        setCopied(true);
        clearTimer();
        resetTimerRef.current = setTimeout(() => {
          resetTimerRef.current = null;
          if (mountedRef.current) setCopied(false);
        }, COPIED_RESET_MS);
      })
      .catch(resetCopiedOnFailure);
  };

  return { copied, copy };
}

export interface MarkdownCodeBlockProps {
  readonly locale: Locale;
  readonly preClassName?: string | undefined;
  readonly preHastNode?: unknown;
  readonly onQuoteCode?: ((codeText: string) => void) | undefined;
}

export function MarkdownCodeBlock(props: MarkdownCodeBlockProps): ReactElement {
  const { locale, preClassName, preHastNode, onQuoteCode } = props;
  const meta = extractPreCodeMeta(preHastNode);
  const { copied, copy } = useCodeCopyController(meta.codeText);
  const canQuote = onQuoteCode !== undefined && meta.codeText.trim().length > 0;
  const copyLabel = copied ? t(locale, "conversation.copy_code_copied") : t(locale, "conversation.copy_code");
  const copyAria = copied ? t(locale, "conversation.copy_code_copied") : t(locale, "conversation.copy_code_aria");

  return (
    <div className="safe-markdown-code-block flex w-full max-w-full min-w-0 flex-col overflow-hidden rounded-xl border border-solid border-border-subtle bg-bg-subtle">
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-solid border-border-subtle px-3 py-1.5 select-none">
        <span className="min-w-0 truncate font-mono text-caption leading-tight text-text-muted">
          {meta.language.length > 0 ? t(locale, "conversation.raw_text", { text: meta.language }) : null}
        </span>
        <div className="inline-flex shrink-0 items-center gap-1.5">
          {canQuote ? (
            <button
              type="button"
              data-testid="code-block-quote-button"
              aria-label={t(locale, "conversation.quote_code_block_aria")}
              className={CODE_ACTION_BTN_CLASS}
              onClick={() => { onQuoteCode(meta.codeText); }}
            >
              <CodeQuoteIcon />
              <span>{t(locale, "conversation.quote_selection")}</span>
            </button>
          ) : null}
          <button
            type="button"
            data-testid="code-block-copy-button"
            aria-label={copyAria}
            className={CODE_ACTION_BTN_CLASS}
            onClick={copy}
          >
            <CodeCopyIcon copied={copied} />
            <span>{copyLabel}</span>
          </button>
        </div>
      </div>
      <pre className={preClassName}>
        <code className={meta.codeClassName}>
          {t(locale, "conversation.raw_text", { text: meta.rawCode })}
        </code>
      </pre>
    </div>
  );
}
