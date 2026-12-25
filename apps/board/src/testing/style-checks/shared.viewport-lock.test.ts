import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { formatBoardShellClassName } from "../../shared/shell/visual-viewport.ts";
import { readTextFile } from "./board-files-test-fixture.ts";
import {
  DVH_VALUE_RE,
  loadStylesCascadeDeclarations,
  resolveCascadePropertyValue,
  type CascadeDeclarationEntry,
  type ViewportMediaContext,
} from "./standalone-dvh-test-fixture.ts";

// 手机上开着对话时，整页（html、body）锁在视口里，不能被推动或回弹（#613）。
// .board-shell 自己的高度和视口级联由 shared.narrow-mobile.test.ts 与真浏览器测试守，这里只看 html 和 body。
const STYLES_URL = new URL("../../styles.css", import.meta.url);
const PHONE_WIDTH_PX = 390;
const ROOT_FONT_PX = 16;
const LAYER_AT_RULE_RE = /^@layer\b/iu;
const REM_IN_MEDIA_RE = /\d+(?:\.\d+)?rem\b/gu;
// 只借夹具判断 @media 成不成立：选择器都换成同一个占位，选没选中元素另用 el.matches 判断。
const ANY_SELECTOR = "*";

type DomElement = ReturnType<Window["document"]["createElement"]>;

function normalizeAtRules(atRules: readonly string[]): readonly string[] {
  return atRules
    .filter((rule) => !LAYER_AT_RULE_RE.test(rule.trim()))
    .map((rule) => rule.replace(REM_IN_MEDIA_RE, (rem) => `${String(Number.parseFloat(rem) * ROOT_FONT_PX)}px`));
}

function appliesAt({ filePath, declaration }: CascadeDeclarationEntry, context: ViewportMediaContext): boolean {
  const probe = { ...declaration, selector: ANY_SELECTOR, atRules: normalizeAtRules(declaration.atRules) };
  return resolveCascadePropertyValue([{ filePath, declaration: probe }], context, [ANY_SELECTOR], declaration.property) !== undefined;
}

// @keyframes 里的 "50%" 这类选择器会让 el.matches 抛错，所以先用 appliesAt 滤掉。
function lastAppliedValue(cascade: readonly CascadeDeclarationEntry[], el: DomElement, context: ViewportMediaContext, property: string): string {
  const applied = cascade.filter(
    (entry) => entry.declaration.property === property && appliesAt(entry, context) && el.matches(entry.declaration.selector),
  );
  return applied.at(-1)?.declaration.value ?? "";
}

async function withDetailOpenPage(run: (elements: readonly (readonly [string, DomElement])[]) => void): Promise<void> {
  const win = new Window();
  try {
    const doc = win.document;
    const shell = doc.createElement("div");
    shell.className = formatBoardShellClassName({ detailOpen: true, keyboardOpen: false, offline: false });
    doc.body.appendChild(shell);
    run([["html", doc.documentElement], ["body", doc.body]]);
  } finally {
    await win.happyDOM.abort();
  }
}

describe("phone viewport lock on html and body while a conversation is open (#613)", () => {
  const cascade = loadStylesCascadeDeclarations(readTextFile(STYLES_URL), STYLES_URL);

  it("fills the viewport without overflow or overscroll in the browser", async () => {
    const context: ViewportMediaContext = { viewportWidthPx: PHONE_WIDTH_PX, displayMode: "browser" };
    await withDetailOpenPage((elements) => {
      for (const [label, el] of elements) {
        expect(lastAppliedValue(cascade, el, context, "height"), `${label} height`).toBe("100%");
        expect(lastAppliedValue(cascade, el, context, "overflow"), `${label} overflow`).toBe("hidden");
        expect(lastAppliedValue(cascade, el, context, "overscroll-behavior"), `${label} overscroll-behavior`).toBe("none");
      }
    });
  });

  it.each(["standalone", "fullscreen"] as const)("locks html and body without dvh in %s mode", async (displayMode) => {
    const context: ViewportMediaContext = { viewportWidthPx: PHONE_WIDTH_PX, displayMode };
    await withDetailOpenPage((elements) => {
      for (const [label, el] of elements) {
        expect(lastAppliedValue(cascade, el, context, "height"), `${label} height`).not.toBe("");
        for (const property of ["height", "max-height"] as const) {
          const value = lastAppliedValue(cascade, el, context, property);
          expect(value, `${label} ${property}`).not.toMatch(DVH_VALUE_RE);
          expect(value, `${label} ${property}`).not.toMatch(/^100vh\b/u);
        }
      }
    });
  });
});

async function withBottomBarPage(run: (elements: readonly (readonly [string, DomElement])[]) => void): Promise<void> {
  const win = new Window();
  try {
    const doc = win.document;
    const shell = doc.createElement("div");
    shell.className = formatBoardShellClassName({ detailOpen: false, keyboardOpen: false, offline: false });
    const bar = doc.createElement("div");
    bar.className = "board-phone-bar";
    shell.appendChild(bar);
    doc.body.appendChild(shell);
    run([["html", doc.documentElement], ["body", doc.body]]);
  } finally {
    await win.happyDOM.abort();
  }
}

// iOS 27.3 模拟器加到主屏幕实测：带底栏的页（对话列表、设备页）没锁整页时，手指一拖整页连底栏被拖出一百多点再弹回。
// 电脑浏览器里复现不出这个回弹，所以守在样式级联上。
describe("phone pages with a bottom bar: a Home Screen app cannot be dragged, browsers stay as they were (#1842)", () => {
  const cascade = loadStylesCascadeDeclarations(readTextFile(STYLES_URL), STYLES_URL);

  it.each(["standalone", "fullscreen"] as const)("locks html and body without overflow or overscroll in %s mode", async (displayMode) => {
    const context: ViewportMediaContext = { viewportWidthPx: PHONE_WIDTH_PX, displayMode };
    await withBottomBarPage((elements) => {
      for (const [label, el] of elements) {
        expect(lastAppliedValue(cascade, el, context, "overflow"), `${label} overflow`).toBe("hidden");
        expect(lastAppliedValue(cascade, el, context, "overscroll-behavior"), `${label} overscroll-behavior`).toBe("none");
      }
    });
  });

  it("does not lock html or body in the browser", async () => {
    const context: ViewportMediaContext = { viewportWidthPx: PHONE_WIDTH_PX, displayMode: "browser" };
    await withBottomBarPage((elements) => {
      for (const [label, el] of elements) {
        expect(lastAppliedValue(cascade, el, context, "overflow"), `${label} overflow`).toBe("");
        expect(lastAppliedValue(cascade, el, context, "overscroll-behavior"), `${label} overscroll-behavior`).toBe("");
      }
    });
  });
});
