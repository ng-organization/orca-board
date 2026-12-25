import { expect, it } from "vitest";
import { readTextFile } from "./board-files-test-fixture.ts";
import { parseCss } from "./css-declarations-test-fixture.ts";
import {
  loadStylesCascadeDeclarations,
  resolveCascadePropertyValue,
} from "./standalone-dvh-test-fixture.ts";

const STYLES_URL = new URL("../../styles.css", import.meta.url);
const STYLES_CSS = readTextFile(STYLES_URL);

it("标准 5（电脑宽度 1280px）：子页面与工单详情页滚动区底部留出安全区，手机宽度不重复让", () => {
  const parsed = parseCss(STYLES_CSS);
  const subpageUtility = parsed.declarations.find(
    (d) =>
      d.property === "padding-bottom" &&
      d.atRules.length === 1 &&
      d.atRules[0] === "@utility main-subpage-scroll",
  );
  expect(subpageUtility?.value, "电脑宽度下子页面滚动区基础规则留出底部安全区").toContain("--space-safe-bottom");

  const cascade = loadStylesCascadeDeclarations(STYLES_CSS, STYLES_URL);
  for (const displayMode of ["browser", "standalone", "fullscreen"] as const) {
    const desktopOverride = resolveCascadePropertyValue(
      cascade,
      { viewportWidthPx: 1280, displayMode },
      [".main-subpage-scroll"],
      "padding-bottom",
    );
    const mobileOverride = resolveCascadePropertyValue(
      cascade,
      { viewportWidthPx: 390, displayMode },
      [".main-subpage-scroll"],
      "padding-bottom",
    );
    expect(desktopOverride, `电脑宽度 ${displayMode} 不覆盖掉子页面滚动区底部安全区`).toBeUndefined();
    expect(mobileOverride?.value, `手机宽度 ${displayMode} 子页面滚动区覆盖成不重复让安全区`).toBeDefined();
    expect(mobileOverride?.value ?? "", `手机宽度 ${displayMode} 子页面滚动区不重复让安全区`).not.toContain("--space-safe-bottom");
  }

  const issueDetailSource = readTextFile(new URL("../../gh/issues/IssueDetailView.tsx", import.meta.url));
  const scrollContainerMatch = /className="([^"]*overflow-y-auto[^"]*)"/u.exec(issueDetailSource);
  const tokens = new Set((scrollContainerMatch?.[1] ?? "").trim().split(/\s+/u));
  expect(tokens.has("lg:pb-(--space-safe-bottom)"), "工单详情滚动区只在电脑宽度留出底部安全区").toBe(true);
  expect(tokens.has("pb-(--space-safe-bottom)"), "工单详情滚动区不在手机宽度重复留安全区").toBe(false);
});
