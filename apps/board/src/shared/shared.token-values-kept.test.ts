import { expect, it } from "vitest";
import { readTextFile } from "../testing/style-checks/board-files-test-fixture.ts";
import { parseCss } from "../testing/style-checks/css-declarations-test-fixture.ts";

// #397 验收 2：取值表原有的值一个没变（名字和值）。下面是动工前主干 8570ebf 上 tokens.css 的全部取值。
const ORIGINAL_VALUES: Readonly<Record<string, string>> = {
  "--color-bg-page": "#101114",
  "--color-bg-surface": "#17191d",
  "--color-bg-subtle": "#1d2026",
  "--color-bg-raised": "#232730",
  "--color-bg-raised-hover": "#323846",
  "--color-bg-hover": "#232730",
  "--color-bg-selected": "#1a3868",
  "--color-border-subtle": "#2a2e37",
  "--color-border-strong": "#3a404d",
  "--color-border-waiting": "#d99b38",
  "--color-text-primary": "#eeeeef",
  "--color-text-secondary": "#bcc0ca",
  "--color-text-muted": "#9da3b0",
  "--color-text-on-accent": "#0e1014",
  "--color-accent": "#76a8ff",
  "--color-accent-strong": "#5b93f7",
  "--color-accent-bg": "#16253d",
  "--color-accent-bg-hover": "#1d3150",
  "--color-accent-border": "#2d4a7a",
  "--color-accent-ring": "rgba(118, 168, 255, 0.24)",
  "--color-danger-fg": "#f6897e",
  "--color-danger-bg": "#331919",
  "--color-danger-border": "#6b2b2b",
  "--color-danger-solid": "#f0705f",
  "--color-warning-border": "#6e4f1d",
  "--color-warning-ring": "rgba(217, 155, 56, 0.28)",
  "--color-warning-badge-bg": "rgba(243, 189, 99, 0.16)",
  "--color-status-waiting-fg": "#f3bd63",
  "--color-status-waiting-bg": "#2f2310",
  "--color-status-working-fg": "#82b4ff",
  "--color-status-working-bg": "#15253d",
  "--color-status-reply-fg": "#7cdbc5",
  "--color-status-reply-bg": "#122a26",
  "--color-status-error-fg": "#f6897e",
  "--color-status-error-bg": "#331919",
  "--color-status-idle-fg": "#bcc0ca",
  "--color-status-idle-bg": "#22252d",
  "--color-status-unreported-fg": "#9da3b0",
  "--color-status-unreported-bg": "#1d2026",
  "--color-diff-added-fg": "#8be0a4",
  "--color-diff-added-bg": "#12291c",
  "--color-diff-removed-fg": "#f6897e",
  "--color-diff-removed-bg": "#311819",
  "--color-terminal-bg": "#0d0f12",
  "--color-terminal-fg": "#d2d4d9",
  "--color-terminal-selection-bg": "#264f78",
  "--color-terminal-ansi-0": "#1e222a",
  "--color-terminal-ansi-1": "#e06c75",
  "--color-terminal-ansi-2": "#73c991",
  "--color-terminal-ansi-3": "#e5c07b",
  "--color-terminal-ansi-4": "#61afef",
  "--color-terminal-ansi-5": "#c678dd",
  "--color-terminal-ansi-6": "#56b6c2",
  "--color-terminal-ansi-7": "#d2d4d9",
  "--color-terminal-ansi-8": "#5c6370",
  "--color-terminal-ansi-9": "#f4878f",
  "--color-terminal-ansi-10": "#8fe0aa",
  "--color-terminal-ansi-11": "#f2d394",
  "--color-terminal-ansi-12": "#85c7ff",
  "--color-terminal-ansi-13": "#da99ed",
  "--color-terminal-ansi-14": "#7ad3de",
  "--color-terminal-ansi-15": "#f4f5f7",
  "--color-shadow": "rgba(0, 0, 0, 0.45)",
  "--font-sans": "-apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, \"PingFang SC\", \"Microsoft YaHei\", sans-serif",
  "--font-mono": "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  "--font-size-xs": "11px",
  "--font-size-sm": "12px",
  "--font-size-body": "13px",
  "--font-size-md": "14px",
  "--font-size-lg": "15px",
  "--font-size-xl": "16px",
  "--line-height-tight": "1.2",
  "--line-height-body": "1.4",
  "--space-px": "1px",
  "--space-2xs": "2px",
  "--space-xs": "4px",
  "--space-sm": "6px",
  "--space-md": "8px",
  "--space-lg": "12px",
  "--space-xl": "16px",
  "--space-2xl": "24px",
  "--space-3xl": "32px",
  "--space-safe-bottom": "env(safe-area-inset-bottom, 0px)",
  "--radius-none": "0px",
  "--radius-sm": "3px",
  "--radius-md": "6px",
  "--radius-lg": "8px",
  "--radius-full": "9999px",
  "--size-border-width": "1px",
  "--size-tree-guide-width": "12px",
  "--size-tree-guide-stroke": "1px",
  "--size-label-tag-min-width": "18px",
  "--size-label-tag-max-width": "84px",
  "--size-status-dot-slot": "16px",
  "--size-status-dot": "12px",
};

function isTopLevelTokenDecl(selector: string, atRules: readonly string[]): boolean {
  if (atRules.length === 0) return selector === ":root";
  return selector === "" && atRules.length === 1 && /^@theme(?:\s+static)?$/u.test(atRules[0] ?? "");
}

it("#397 验收 2：tokens.css 原有的 95 个取值，名字一个不少、值一个没变", () => {
  const css = readTextFile(new URL("./tokens.css", import.meta.url));
  const now = new Map(
    parseCss(css)
      .declarations.filter(
        (d) =>
          isTopLevelTokenDecl(d.selector, d.atRules) &&
          d.property.startsWith("--") &&
          !d.property.includes("*"),
      )
      .map((d) => [d.property, d.value]),
  );
  const kept = Object.fromEntries(Object.keys(ORIGINAL_VALUES).map((name) => [name, now.get(name)]));
  expect(kept).toEqual(ORIGINAL_VALUES);
});
