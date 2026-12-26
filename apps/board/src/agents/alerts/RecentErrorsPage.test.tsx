// @vitest-environment happy-dom
import { RecentErrorIdSchema, type RecentErrorEntry } from "@orca-board/contract";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RecentErrorsPage } from "./RecentErrorsPage.tsx";

const HAN_RE = /\p{Script=Han}/u;

const SAMPLE_ENTRY: RecentErrorEntry = {
  errorId: RecentErrorIdSchema.parse("E-7K9M2Q"),
  step: "conversations.get",
  summary: "burst-1040 process snapshot failed",
  retryable: false,
  count: 10,
  firstSeenAt: "2026-12-20T10:00:00.000Z",
  lastSeenAt: "2026-12-20T10:05:00.000Z",
};

afterEach(() => {
  cleanup();
});

it("renders loading, empty, and highlighted entry states in zh-CN", () => {
  const onRetry = vi.fn();
  const { rerender } = render(
    <RecentErrorsPage locale="zh-CN" state={{ status: "loading" }} onRetry={onRetry} />,
  );
  expect(screen.getByRole("status").textContent).toContain("正在读取出错记录…");

  rerender(
    <RecentErrorsPage
      locale="zh-CN"
      state={{ status: "ready", items: [], isRefreshing: false, refreshErrorCode: null, refreshErrorDetail: null }}
      onRetry={onRetry}
    />,
  );
  expect(screen.getByTestId("recent-errors-page").textContent).toContain("暂无出错记录");

  rerender(
    <RecentErrorsPage
      locale="zh-CN"
      state={{
        status: "ready",
        items: [SAMPLE_ENTRY],
        isRefreshing: false,
        refreshErrorCode: null,
        refreshErrorDetail: null,
      }}
      highlightedErrorId={SAMPLE_ENTRY.errorId}
      onRetry={onRetry}
    />,
  );
  const row = screen.getByTestId("recent-error-row-E-7K9M2Q");
  expect(row.getAttribute("data-highlighted")).toBe("true");
  expect(row.textContent).toContain("读取对话失败");
  expect(row.textContent).toContain("E-7K9M2Q");
  expect(row.textContent).toContain("10 次");
  expect(row.textContent).not.toContain("burst-1040 process snapshot failed");
  const toggle = screen.getByRole("button", { name: "查看原因" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(row.textContent).toContain("burst-1040 process snapshot failed");
});

it("renders English copy without Chinese characters and triggers retry on error", () => {
  const onRetry = vi.fn();
  const { rerender } = render(
    <RecentErrorsPage
      locale="en"
      state={{
        status: "ready",
        items: [SAMPLE_ENTRY],
        isRefreshing: false,
        refreshErrorCode: null,
        refreshErrorDetail: null,
      }}
      onRetry={onRetry}
    />,
  );
  const enPage = screen.getByTestId("recent-errors-page");
  expect(enPage.textContent).toContain("Failed to load conversation");
  expect(enPage.textContent).toContain("10 times");
  expect(HAN_RE.test(enPage.textContent)).toBe(false);

  rerender(
    <RecentErrorsPage
      locale="zh-CN"
      state={{ status: "error", errorCode: "BACKEND_UNAVAILABLE", errorDetail: null, isRefreshing: false }}
      onRetry={onRetry}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(onRetry).toHaveBeenCalledTimes(1);
});

// #1648：带原因码的记录，页面照词典说几个 AI、为什么、怎么办；summary 里那句英文原文不显示。
type ReasonCode = NonNullable<RecentErrorEntry["reason"]>["code"];

const RAW_SUMMARY = "lead-t1 (m1:t1) still has the old orca command: its role directory or the command in it is gone. Restart this role.";
const INTERNAL_WORDS_RE = /\broles?\b|role_cli|roster|角色|花名册/iu;

const REASON_COPY: readonly { readonly code: ReasonCode; readonly zh: string; readonly en: readonly RegExp[] }[] = [
  {
    code: "role_cli_unreachable",
    zh: "还在用旧命令：对应电脑连不上，连上后自动更新",
    en: [/old orca command/iu, /unreachable/iu, /reconnects/iu],
  },
  {
    code: "role_cli_records_unreadable",
    zh: "可能还在用旧命令：编排记录读取失败，稍后自动重试",
    en: [/may still/iu, /old orca command/iu, /records could not be read/iu, /retr(?:y|ied|ies)/iu],
  },
  {
    code: "role_cli_launch_files_missing",
    zh: "还在用旧命令：找不到启动文件，请重启这些 AI",
    en: [/old orca command/iu, /launch files?/iu, /restart these AIs/iu],
  },
  {
    code: "role_cli_write_failed",
    zh: "还在用旧命令：文件写入失败，请重启这些 AI",
    en: [/old orca command/iu, /writ/iu, /failed|could not/iu, /restart these AIs/iu],
  },
  {
    code: "role_cli_disk_full",
    zh: "还在用旧命令：对应电脑磁盘已满，腾出空间后重启后台",
    en: [/old orca command/iu, /disk/iu, /full/iu, /restart the backend/iu],
  },
];

/** 单独渲染一条记录，返回这一行显示出来的全部文字。 */
function rowText(locale: "zh-CN" | "en", entry: RecentErrorEntry): string {
  render(
    <RecentErrorsPage
      locale={locale}
      state={{ status: "ready", items: [entry], isRefreshing: false, refreshErrorCode: null, refreshErrorDetail: null }}
      onRetry={vi.fn()}
    />,
  );
  const text = screen.getByTestId(`recent-error-row-${entry.errorId}`).textContent;
  cleanup();
  return text;
}

function oldCommandEntry(code: ReasonCode, names: string[], count: number = names.length): RecentErrorEntry {
  return { ...SAMPLE_ENTRY, step: "workGroups.refreshRoleCli", summary: RAW_SUMMARY, count: 1, reason: { code, names, count } };
}

it("#1648 每种原因：中文、英文各显示对的那句，看不到英文原文和内部叫法", () => {
  for (const { code, zh, en } of REASON_COPY) {
    const entry = oldCommandEntry(code, ["前端工人", "lead-t2"]);

    const zhText = rowText("zh-CN", entry);
    expect(zhText, code).toContain("更新 AI 的 orca 命令失败");
    expect(zhText, code).toContain("前端工人");
    expect(zhText, code).toContain("lead-t2");
    expect(zhText, code).toContain("等 2 个 AI");
    expect(zhText, code).toContain(zh);
    expect(zhText, code).not.toContain("old orca command");
    expect(zhText, code).not.toMatch(INTERNAL_WORDS_RE);

    const enText = rowText("en", oldCommandEntry(code, ["lead-t1", "lead-t2"]));
    for (const pattern of en) expect(enText, code).toMatch(pattern);
    expect(enText, code).toMatch(/(?<!\d)2 AIs\b/u);
    expect(enText, code).not.toContain(RAW_SUMMARY);
    expect(enText, code).not.toMatch(INTERNAL_WORDS_RE);
    expect(HAN_RE.test(enText), code).toBe(false);
  }
});

it("#1648 只有一个 AI：不写「等 1 个」", () => {
  const zhText = rowText("zh-CN", oldCommandEntry("role_cli_write_failed", ["前端工人"]));
  expect(zhText).toContain("前端工人");
  expect(zhText).toMatch(/还在用旧命令：文件写入失败，请重启(?:这个)? ?AI/u);
  expect(zhText).not.toMatch(/等 ?1 ?个/u);
  expect(zhText).not.toContain("这些");

  const enText = rowText("en", oldCommandEntry("role_cli_write_failed", ["lead-t1"]));
  expect(enText).toContain("lead-t1");
  expect(enText).toMatch(/restart this AI\b/iu);
  expect(enText).not.toMatch(/(?<!\d)1 AIs?\b|these AIs/iu);
});

it("#1648 几个 AI：名字全列，个数对", () => {
  const names = ["前端工人", "审查", "lead-t3"];
  const zhText = rowText("zh-CN", oldCommandEntry("role_cli_unreachable", names));
  expect(names.filter((name) => zhText.includes(name))).toEqual(names);
  expect(zhText).toContain("等 3 个 AI");
  expect(rowText("en", oldCommandEntry("role_cli_unreachable", names))).toMatch(/(?<!\d)3 AIs\b/u);
});

it("#1648 多到放不下：少列几个名字，个数照实写", () => {
  const names = Array.from(Array.from({ length: 30 }).keys(), (i) => `frontend-refactor-worker-${String(101 + i)}`);
  for (const [locale, total] of [["zh-CN", /等 30 个 AI/u], ["en", /(?<!\d)30 AIs\b/u]] as const) {
    const text = rowText(locale, oldCommandEntry("role_cli_launch_files_missing", names));
    const shown = names.filter((name) => text.includes(name));
    expect(shown.length, locale).toBeGreaterThan(0);
    expect(shown.length, locale).toBeLessThan(names.length);
    expect(text, locale).toMatch(total);
  }
  // 后台只给了前几个名字时，个数认 count，不认给了几个名字。
  const partial = rowText("zh-CN", oldCommandEntry("role_cli_launch_files_missing", names.slice(0, 2), 40));
  expect(partial).toContain("等 40 个 AI");
});

it("#1648 没有原因码的老记录照旧显示原文", () => {
  const legacy: RecentErrorEntry = { ...SAMPLE_ENTRY, step: "workGroups.refreshRoleCli", summary: RAW_SUMMARY };
  for (const [entry, expected] of [
    [legacy, RAW_SUMMARY],
    [SAMPLE_ENTRY, "burst-1040 process snapshot failed"],
  ] as const) {
    render(
      <RecentErrorsPage
        locale="zh-CN"
        state={{ status: "ready", items: [entry], isRefreshing: false, refreshErrorCode: null, refreshErrorDetail: null }}
        onRetry={vi.fn()}
      />,
    );
    const row = screen.getByTestId(`recent-error-row-${entry.errorId}`);
    expect(row.textContent).not.toContain(expected);
    const toggle = screen.getByRole("button", { name: "查看原因" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(row.textContent).toContain(expected);
    cleanup();
  }
});
