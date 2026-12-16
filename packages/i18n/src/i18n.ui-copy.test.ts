import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { enMessages, zhCnMessages } from "./index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const AGENTS_MD_PATH = path.join(REPO_ROOT, "AGENTS.md");
const UI_COPY_DOC_PATH = path.join(REPO_ROOT, "docs/ui-copy.md");

const ZH_DICTIONARY: Readonly<Record<string, unknown>> = zhCnMessages;
const EN_DICTIONARY: Readonly<Record<string, unknown>> = enMessages;

function textsOf(value: unknown): readonly string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value).flatMap(textsOf);
  }
  return [];
}

function findMatchingEntries(
  dictionary: Readonly<Record<string, unknown>>,
  pattern: RegExp,
): Record<string, string> {
  const hits: Record<string, string> = {};
  for (const [key, value] of Object.entries(dictionary)) {
    const matched = textsOf(value).find((text) => pattern.test(text));
    if (matched !== undefined) {
      hits[key] = matched;
    }
  }
  return hits;
}

function countGuidelineRules(docText: string): number {
  const lines = docText.split(/\r?\n/u);
  const numbered = lines
    .map((line) => /^(?:\d+)\.\s+\S|^#{2,3}\s*(\d+)[.、]\s*\S/u.exec(line))
    .map((match) => {
      if (match === null) {
        return null;
      }
      const raw = match[1] ?? /^(\d+)\./u.exec(match[0])?.[1];
      return raw === undefined ? null : Number.parseInt(raw, 10);
    })
    .filter((num): num is number => num !== null && Number.isFinite(num));

  if (numbered.length > 0) {
    return Math.max(...numbered);
  }

  let inRuleSection = false;
  let bulletCount = 0;
  for (const line of lines) {
    if (/^##\s+/u.test(line)) {
      if (inRuleSection && bulletCount > 0) {
        break;
      }
      inRuleSection = true;
      continue;
    }
    if (inRuleSection && /^-\s+\S/u.test(line)) {
      bulletCount += 1;
    }
  }
  return bulletCount;
}

it("#675 标准 1 规矩文档与索引：AGENTS.md 指向 docs/ui-copy.md，且规矩文档包含 10 条以内带正反例的核心规则、核心词表与交办人定词优先说明", () => {
  const agentsText = readFileSync(AGENTS_MD_PATH, "utf8");
  expect(agentsText).toContain("docs/ui-copy.md");
  expect(existsSync(UI_COPY_DOC_PATH)).toBe(true);

  const docText = readFileSync(UI_COPY_DOC_PATH, "utf8");
  const ruleCount = countGuidelineRules(docText);
  expect(ruleCount).toBeGreaterThanOrEqual(1);
  expect(ruleCount).toBeLessThanOrEqual(10);
  expect(docText).toMatch(/(?:正例|反例|推荐|避免|正[：:]|反[：:]|对[：:]|错[：:]|别写|不用|不是|✓|✗|✅|❌)/u);
  expect(docText).toMatch(/(?:核心词表|词表|常用词|统一用词|术语)/u);
  expect(docText).toContain("撤掉");
  expect(docText).toContain("这个 AI");
  expect(docText).toMatch(/交办人/u);
  expect(docText).toMatch(/(?:不动|优先|定过|定稿|decisions\.md)/u);
});

it("#675 标准 2 交办人定过的词不动：六个状态词、很久没用、撤掉、排队中均保持原样", () => {
  const preserved = {
    "board.status_working": zhCnMessages["board.status_working"],
    "board.status_new_reply": zhCnMessages["board.status_new_reply"],
    "board.status_idle": zhCnMessages["board.status_idle"],
    "board.status_error": zhCnMessages["board.status_error"],
    "board.status_unreported": zhCnMessages["board.status_unreported"],
    "board.status_waiting_approval": zhCnMessages["board.status_waiting_approval"],
    "board.status_waiting_answer": zhCnMessages["board.status_waiting_answer"],
    "board.status_waiting_login": zhCnMessages["board.status_waiting_login"],
    "board.devices_stale_badge": zhCnMessages["board.devices_stale_badge"],
    "board.devices_revoke_button": zhCnMessages["board.devices_revoke_button"],
    "conversation.delivery_queued": zhCnMessages["conversation.delivery_queued"],
  };

  expect(preserved).toEqual({
    "board.status_working": "处理中",
    "board.status_new_reply": "待查看",
    "board.status_idle": "完成",
    "board.status_error": "出错",
    "board.status_unreported": "未知",
    "board.status_waiting_approval": "等你 · 要批准",
    "board.status_waiting_answer": "等你 · 要回答",
    "board.status_waiting_login": "等你 · 要登录",
    "board.devices_stale_badge": "很久没用",
    "board.devices_revoke_button": "撤掉",
    "conversation.delivery_queued": "排队中",
  });
});

it("#675 标准 3 术语「撤掉」统一：中文词典全库不再出现「撤销」", () => {
  expect(findMatchingEntries(ZH_DICTIONARY, /撤销/u)).toEqual({});
});

it("#675 标准 4 按钮明确动词加对象：board.devices_add_regenerate 不再是「再来一个」", () => {
  const text = zhCnMessages["board.devices_add_regenerate"];
  expect(text.trim().length).toBeGreaterThan(0);
  expect(text).not.toBe("再来一个");
  expect(text).not.toContain("再来一个");
});

it("#675 标准 5 表头词性一致：board.col_provider、board.col_duration、board.col_activity 不再是口语问句", () => {
  expect(zhCnMessages["board.col_provider"].trim().length).toBeGreaterThan(0);
  expect(zhCnMessages["board.col_provider"]).not.toBe("哪家");

  expect(zhCnMessages["board.col_duration"].trim().length).toBeGreaterThan(0);
  expect(zhCnMessages["board.col_duration"]).not.toBe("多久");

  expect(zhCnMessages["board.col_activity"].trim().length).toBeGreaterThan(0);
  expect(zhCnMessages["board.col_activity"]).not.toBe("在干什么");
});

it("#675 标准 6 状态与加载构词一致：CI 分组状态不再使用「正在跑」「最近跑完」", () => {
  expect(zhCnMessages["board.ci_group_in_progress"].trim().length).toBeGreaterThan(0);
  expect(zhCnMessages["board.ci_group_in_progress"]).not.toBe("正在跑");

  expect(zhCnMessages["board.ci_group_completed"].trim().length).toBeGreaterThan(0);
  expect(zhCnMessages["board.ci_group_completed"]).not.toBe("最近跑完");
});

it("#675 标准 6 状态与加载构词一致：全库无宾语短加载提示不混用「正在 X…」和「X 中…」", () => {
  const zhengZaiEntries = findMatchingEntries(
    ZH_DICTIONARY,
    /^正在[\u4e00-\u9fff]{2,3}(?:…|\.\.\.)$/u,
  );
  const zhongEntries = findMatchingEntries(
    ZH_DICTIONARY,
    /^[\u4e00-\u9fff]{2,3}中(?:…|\.\.\.)$/u,
  );

  const mixed =
    Object.keys(zhengZaiEntries).length > 0 && Object.keys(zhongEntries).length > 0
      ? { zhengZai: zhengZaiEntries, zhong: zhongEntries }
      : {};
  expect(mixed).toEqual({});

  const pairing = zhCnMessages["board.pairing_submitting"];
  const uploading = zhCnMessages["conversation.composer_image_uploading"];
  const pairingUsesZhengZai = /^正在/u.test(pairing);
  const uploadingUsesZhengZai = /^正在/u.test(uploading);
  expect(pairingUsesZhengZai).toBe(uploadingUsesZhengZai);
});

it("#675 标准 7 指代统一：中文词典不再出现「该 AI」「那台电脑」，且 conversation.lock_unreported 不再用「它」指代 AI", () => {
  expect(findMatchingEntries(ZH_DICTIONARY, /该\s*AI/u)).toEqual({});
  expect(findMatchingEntries(ZH_DICTIONARY, /那台电脑/u)).toEqual({});
  expect(zhCnMessages["conversation.lock_unreported"]).not.toContain("它");
});

it("#675 标准 8 去除直译腔：board.ci_no_runs 与 cli.help.commands_heading 不再使用直译说法", () => {
  expect(zhCnMessages["board.ci_no_runs"].trim().length).toBeGreaterThan(0);
  expect(zhCnMessages["board.ci_no_runs"]).not.toBe("没有 CI 运行");

  expect(zhCnMessages["cli.help.commands_heading"].trim().length).toBeGreaterThan(0);
  expect(zhCnMessages["cli.help.commands_heading"]).not.toBe("清单生成的命令");
});

it("#675 标准 9 容量单位统一：中英词典图片大小上限统一使用 MiB，不再出现 MB", () => {
  expect(findMatchingEntries(ZH_DICTIONARY, /\bMB\b/u)).toEqual({});
  expect(findMatchingEntries(EN_DICTIONARY, /\bMB\b/u)).toEqual({});

  expect(zhCnMessages["conversation.error_image_too_large"]).toContain("MiB");
  expect(zhCnMessages["errors.hint.shrink_image"]).toContain("MiB");
  expect(enMessages["conversation.error_image_too_large"]).toContain("MiB");
  expect(enMessages["errors.hint.shrink_image"]).toContain("MiB");
});

it("#675 标准 10 省略号规范：中英两份词典全库不再出现三个英文句点 ...", () => {
  expect(findMatchingEntries(ZH_DICTIONARY, /\.\.\./u)).toEqual({});
  expect(findMatchingEntries(EN_DICTIONARY, /\.\.\./u)).toEqual({});
});

it("#675 标准 11 单句短提示与空状态句末句号一致：同类单句短提示和空状态末尾均不加句号", () => {
  const shortHints = {
    "board.unreported_hint": zhCnMessages["board.unreported_hint"],
    "board.devices_empty": zhCnMessages["board.devices_empty"],
    "board.issues_not_found": zhCnMessages["board.issues_not_found"],
    "board.issues_detail_no_body": zhCnMessages["board.issues_detail_no_body"],
    "board.ci_no_runs": zhCnMessages["board.ci_no_runs"],
    "board.ci_no_github_projects": zhCnMessages["board.ci_no_github_projects"],
  };

  const withTrailingPeriod = Object.fromEntries(
    Object.entries(shortHints).filter(([, text]) => /。$/u.test(text)),
  );
  expect(withTrailingPeriod).toEqual({});
});
