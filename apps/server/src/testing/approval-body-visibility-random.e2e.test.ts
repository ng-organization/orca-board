import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import type { ResolvedBoardDist } from "../board-browser-test-fixture.ts";
import {
  resolveObservedBoardDist,
  withObservedBoard,
} from "../board-observed-question-keys-test-fixture.ts";
import {
  DESKTOP_NORMAL,
  PHONE_LANDSCAPE,
  PHONE_PORTRAIT,
  PHONE_SE_PORTRAIT,
  applyViewportPreset,
  buildHookApprovalPayload,
  makeHookWaitingAi,
  withApprovalBoardPage,
  type HookApprovalPayloadOptions,
  type ViewportPreset,
} from "./approval-body-visibility-test-fixture.ts";
import { pullUntil, reportByHook } from "./stale-question-card-test-fixture.ts";

const SEED = 201613;

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pickItem<T>(rng: () => number, items: readonly T[]): T {
  const idx = pickInt(rng, 0, items.length - 1);
  const item = items[idx];
  if (item === undefined) throw new Error("empty list");
  return item;
}

interface RandomCase {
  readonly id: number;
  readonly kind: string;
  readonly payload: HookApprovalPayloadOptions;
}

function buildRandomInput(rng: () => number, kind: string): {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
} {
  const shortPath = "/workspace/release/deploy.ts";
  const longPath = `/workspace/${"pkg-segment-".repeat(pickInt(rng, 6, 14))}index.ts`;
  const longKey = `extra_${"very_long_field_name_".repeat(pickInt(rng, 3, 5))}${String(pickInt(rng, 1, 99))}`;
  const newlines = "\n".repeat(pickInt(rng, 2, 7));
  const shortLine = `const v${String(pickInt(rng, 1, 99))} = "ok";`;
  const multiLines = [...Array(pickInt(rng, 5, 10)).keys()]
    .map((idx) => `export const step_${String(idx + 1)} = ${String(idx + 1)};`)
    .join("\n");

  if (kind === "empty_write") {
    return { toolName: "Write", input: { file_path: shortPath, content: "" } };
  }
  if (kind === "delete_to_empty") {
    return { toolName: "Edit", input: { file_path: shortPath, old_string: shortLine, new_string: "" } };
  }
  if (kind === "long_path") {
    return { toolName: "Write", input: { file_path: longPath, content: pickItem(rng, ["", shortLine, multiLines]) } };
  }
  if (kind === "many_fields") {
    const input: Record<string, unknown> = { file_path: shortPath, old_string: "", new_string: "" };
    const extraCount = pickInt(rng, 4, 8);
    for (let i = 0; i < extraCount; i += 1) {
      input[`field_${String(i + 1)}`] = pickItem(rng, ["", shortLine, "\n"]);
    }
    return { toolName: "Edit", input };
  }
  if (kind === "long_key") {
    return {
      toolName: "Edit",
      input: { file_path: shortPath, old_string: shortLine, [longKey]: pickItem(rng, ["", shortLine, newlines]) },
    };
  }
  if (kind === "only_newlines") {
    return { toolName: "Write", input: { file_path: shortPath, content: newlines } };
  }
  const mixed: Record<string, unknown> = {
    file_path: rng() < 0.5 ? longPath : shortPath,
    old_string: pickItem(rng, ["", shortLine, newlines]),
    new_string: pickItem(rng, ["", shortLine, multiLines, newlines]),
  };
  if (rng() < 0.7) {
    mixed[longKey] = pickItem(rng, ["", shortLine, "\n\n"]);
  }
  return { toolName: "Edit", input: mixed };
}

function generateCases(seed: number): readonly RandomCase[] {
  const rng = createRng(seed);
  const kinds = [
    "empty_write",
    "delete_to_empty",
    "long_path",
    "many_fields",
    "long_key",
    "only_newlines",
    "mixed",
    "mixed",
  ] as const;
  return kinds.map((kind, idx) => {
    const built = buildRandomInput(rng, kind);
    return {
      id: idx + 1,
      kind,
      payload: {
        toolName: built.toolName,
        summary: `random-case-${String(idx + 1)}-${kind}`,
        command: null,
        inputPreview: JSON.stringify(built.input),
        suggestionLabel: null,
      },
    };
  });
}

const VIEWPORTS: readonly { readonly name: string; readonly preset: ViewportPreset }[] = [
  { name: "desktop-800", preset: DESKTOP_NORMAL },
  { name: "desktop-410", preset: { ...DESKTOP_NORMAL, height: 410 } },
  { name: "desktop-340", preset: { ...DESKTOP_NORMAL, height: 340 } },
  { name: "phone-portrait", preset: PHONE_PORTRAIT },
  { name: "phone-portrait-short", preset: { ...PHONE_PORTRAIT, height: 500 } },
  { name: "phone-se", preset: PHONE_SE_PORTRAIT },
  { name: "phone-landscape", preset: PHONE_LANDSCAPE },
];

const CheckResultSchema = z.object({
  allowEnabled: z.boolean(),
  requiredBottomInView: z.boolean(),
  reason: z.string(),
});

const INDEPENDENT_CHECK_JS = String.raw`((questionId) => {
  const card = document.querySelector('[data-testid="approval-dock-' + questionId + '"]');
  if (!card) return { allowEnabled: false, requiredBottomInView: true, reason: "no-card" };
  const allowButtons = [
    ...card.querySelectorAll('[data-testid^="question-allow-once-"], [data-testid^="question-allow-suggestion-"]'),
  ].filter((el) => {
    if (el.disabled || el.closest('[aria-hidden="true"], [hidden]')) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0.5 && r.height > 0.5 && st.display !== "none" && st.visibility !== "hidden";
  });
  if (allowButtons.length === 0) {
    return { allowEnabled: false, requiredBottomInView: true, reason: "blocked" };
  }

  const box = card.querySelector('[data-fields-box="true"]');
  if (!box) {
    return { allowEnabled: true, requiredBottomInView: true, reason: "non-fields-box" };
  }

  const viewBottom = window.visualViewport ? window.visualViewport.offsetTop + window.visualViewport.height : window.innerHeight;
  const viewTop = window.visualViewport ? window.visualViewport.offsetTop : 0;
  const boxRect = box.getBoundingClientRect();
  const boxSt = getComputedStyle(box);
  const borderTop = Number.parseFloat(boxSt.borderTopWidth) || 0;
  const borderBottom = Number.parseFloat(boxSt.borderBottomWidth) || 0;
  const padTop = Number.parseFloat(boxSt.paddingTop) || 0;
  const padBottom = Number.parseFloat(boxSt.paddingBottom) || 0;
  const contentTop = boxRect.top + borderTop + padTop;
  const innerH = box.clientHeight > 0 ? box.clientHeight : Math.max(0, boxRect.height - borderTop - borderBottom);
  let clipTop = Math.max(viewTop, contentTop);
  let clipBottom = Math.min(viewBottom, boxRect.top + borderTop + innerH - padBottom);
  for (let cur = box.parentElement; cur && cur !== document.body; cur = cur.parentElement) {
    const oy = getComputedStyle(cur).overflowY;
    if (oy === "auto" || oy === "scroll" || oy === "hidden" || oy === "clip") {
      const r = cur.getBoundingClientRect();
      clipTop = Math.max(clipTop, r.top + cur.clientTop);
      clipBottom = Math.min(clipBottom, r.top + cur.clientTop + cur.clientHeight);
    }
  }

  const bodyFields = [...box.querySelectorAll(':scope > [data-field-key]')].filter(
    (el) => el.getAttribute("data-field-key") !== "file_path",
  );
  if (bodyFields.length === 0) {
    return { allowEnabled: true, requiredBottomInView: true, reason: "file-path-only" };
  }

  const scrollTop = box.scrollTop;
  let lineCount = 0;
  let targetBottom = null;
  let uncountable = false;

  const expandBottom = (top, bottom, lh) => {
    const glyphH = Math.max(0, bottom - top);
    return bottom + Math.max(0, (lh - glyphH) / 2);
  };

  for (const field of bodyFields) {
    const valueEl = field.querySelector('[data-field-value="true"]');
    if (!valueEl) {
      return { allowEnabled: true, requiredBottomInView: false, reason: "missing-value-el" };
    }
    if (uncountable) continue;
    const fullText = valueEl.textContent || "";
    if (fullText.length === 0) continue;
    const valueLh = Number.parseFloat(getComputedStyle(valueEl).lineHeight) || 20.8;
    const hasNewline = fullText.includes("\n");
    const spans = [...valueEl.children].filter((child) => child.tagName === "SPAN");
    const targets = spans.length > 0 ? spans : [valueEl];
    for (const part of targets) {
      const partText = part.textContent || "";
      if (partText.length === 0) {
        if (!hasNewline) continue;
        lineCount += 1;
        if (lineCount >= 4) {
          const r = part.getBoundingClientRect();
          if (r.height > 0) {
            targetBottom = expandBottom(r.top, r.bottom, valueLh) + scrollTop;
          } else {
            uncountable = true;
          }
          break;
        }
        continue;
      }
      const range = document.createRange();
      range.selectNodeContents(part);
      const rects = [...range.getClientRects()].filter((rect) => rect.height > 0);
      if (rects.length === 0) {
        uncountable = true;
        break;
      }
      let lineTop = Infinity;
      let lineBottom = -Infinity;
      for (const rect of rects) {
        if (lineBottom === -Infinity || rect.top >= lineBottom - 1) {
          lineCount += 1;
          lineTop = rect.top;
          lineBottom = rect.bottom;
          if (lineCount >= 4) {
            targetBottom = expandBottom(lineTop, lineBottom, valueLh) + scrollTop;
            break;
          }
        } else {
          lineTop = Math.min(lineTop, rect.top);
          lineBottom = Math.max(lineBottom, rect.bottom);
        }
      }
      if (targetBottom !== null) break;
    }
    if (targetBottom !== null) break;
  }

  if (targetBottom === null || uncountable) {
    targetBottom = bodyFields[bodyFields.length - 1].getBoundingClientRect().bottom + scrollTop;
  }

  const requiredEnd = targetBottom - scrollTop;
  const topOk = clipTop <= contentTop + 1;
  const bottomOk = clipBottom >= requiredEnd - 1;
  return {
    allowEnabled: true,
    requiredBottomInView: topOk && bottomOk,
    reason: topOk && bottomOk
      ? "ok"
      : "clipTop=" + clipTop.toFixed(1) + ",contentTop=" + contentTop.toFixed(1) + ",clipBottom=" + clipBottom.toFixed(1) + ",requiredEnd=" + requiredEnd.toFixed(1) + ",lines=" + String(lineCount),
  };
})`;

async function checkVisibleInvariant(page: Page, questionId: string): Promise<z.infer<typeof CheckResultSchema>> {
  const raw: unknown = await page.evaluate(`(${INDEPENDENT_CHECK_JS})(${JSON.stringify(questionId)})`);
  return CheckResultSchema.parse(raw);
}

let boardDist: ResolvedBoardDist | null = null;

beforeAll(async () => {
  boardDist = await resolveObservedBoardDist();
});

afterAll(async () => {
  await boardDist?.cleanup();
});

const GENERATED_CASES = generateCases(SEED);

it.each(GENERATED_CASES)("固定种子随机分项批准内容 × 多视口（用例 $id：$kind）：只要允许能点，必须露到的位置都在可见范围里", async (item) => {
  const failures: string[] = [];
  let checkedAllowStates = 0;
  const ai = makeHookWaitingAi("t2", `random-${String(item.id)}`, 190_000 + item.id);
  await withObservedBoard([ai], boardDist?.distDir ?? "", async (board) => {
    await reportByHook(board, "m1:t2", buildHookApprovalPayload(item.payload));
    const card = await pullUntil(board, "m1:t2");
    await withApprovalBoardPage(
      board.server,
      {
        boardToken: board.boardToken,
        preset: DESKTOP_NORMAL,
        agentId: "m1:t2",
        agentName: ai.name,
        questionId: card.id,
      },
      async ({ page }) => {
        for (const vp of VIEWPORTS) {
          await applyViewportPreset(page, vp.preset);
          const result = await checkVisibleInvariant(page, card.id);
          if (result.allowEnabled) checkedAllowStates += 1;
          if (result.allowEnabled && !result.requiredBottomInView) {
            failures.push(
              `seed=${String(SEED)} case=${String(item.id)}(${item.kind}) vp=${vp.name} ${result.reason} input=${item.payload.inputPreview ?? ""}`,
            );
          }
        }
      },
    );
  });

  expect(checkedAllowStates > 0, "前提：除了项太多、框里放不下的那种，至少有一种屏幕给点允许").toBe(item.kind !== "many_fields");
  expect(failures, failures.join("\n")).toEqual([]);
});

it("卡外层先不显示再显示、内容露不够：显示后从第一帧起都没有可见可点的允许", async () => {
  const ai = makeHookWaitingAi("t2", "random-hidden-reveal", 190_099);
  const input = JSON.stringify({
    file_path: "/workspace/release/deploy.ts",
    content: [...Array(10).keys()].map((idx) => `export const line_${String(idx + 1)} = ${String(idx + 1)};`).join("\n"),
  });
  await withObservedBoard([ai], boardDist?.distDir ?? "", async (board) => {
    await reportByHook(
      board,
      "m1:t2",
      buildHookApprovalPayload({
        toolName: "Write",
        summary: "写入发布脚本",
        command: null,
        inputPreview: input,
        suggestionLabel: null,
      }),
    );
    const card = await pullUntil(board, "m1:t2");
    await withApprovalBoardPage(
      board.server,
      {
        boardToken: board.boardToken,
        preset: { ...DESKTOP_NORMAL, height: 320 },
        agentId: "m1:t2",
        agentName: ai.name,
        questionId: card.id,
      },
      async ({ page }) => {
        const leaksRaw: unknown = await page.evaluate(`(async (questionId) => {
          const dock = document.querySelector('[data-testid="approval-dock"]');
          if (!dock) throw new Error("missing approval dock");
          const prevDisplay = dock.style.display;
          dock.style.display = "none";
          await new Promise((r) => requestAnimationFrame(r));
          await new Promise((r) => requestAnimationFrame(r));

          const inspectAllowButtons = (stage, frame) => {
            const cardEl = document.querySelector('[data-testid="approval-dock-' + questionId + '"]');
            if (!cardEl) return [];
            const boxEl = cardEl.querySelector('[data-fields-box="true"], [data-testid="question-command-text"], [data-testid="question-input-preview"]');
            const dockH = Math.round(dock.getBoundingClientRect().height * 10) / 10;
            const cardH = Math.round(cardEl.getBoundingClientRect().height * 10) / 10;
            const boxH = boxEl ? Math.round(boxEl.getBoundingClientRect().height * 10) / 10 : -1;
            const hits = [];
            for (const el of cardEl.querySelectorAll('[data-testid^="question-allow-once-"], [data-testid^="question-allow-suggestion-"]')) {
              if (el.disabled || el.closest('[aria-hidden="true"], [hidden]')) continue;
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              if (r.width > 0.5 && r.height > 0.5 && st.display !== "none" && st.visibility !== "hidden") {
                hits.push(
                  stage + " frame=" + String(frame)
                    + " btn=" + (el.getAttribute("data-testid") || "unknown")
                    + " hidden=" + String(el.hasAttribute("hidden"))
                    + " display=" + st.display
                    + " disabled=" + String(Boolean(el.disabled))
                    + " dockH=" + String(dockH)
                    + " cardH=" + String(cardH)
                    + " boxH=" + String(boxH),
                );
              }
            }
            return hits;
          };

          const leaks = [];
          let firstIoChecked = false;
          const io = new IntersectionObserver(() => {
            if (!firstIoChecked) {
              firstIoChecked = true;
              leaks.push(...inspectAllowButtons("before-paint", 1));
            }
          });
          io.observe(dock);
          dock.style.display = prevDisplay;
          await new Promise((r) => requestAnimationFrame(r));
          for (let frame = 2; frame <= 7; frame += 1) {
            await new Promise((r) => requestAnimationFrame(r));
            leaks.push(...inspectAllowButtons("after-paint", frame));
          }
          io.disconnect();
          return leaks;
        })(${JSON.stringify(card.id)})`);
        const leaks = z.array(z.string()).parse(leaksRaw);
        expect(leaks, leaks.join("\n")).toEqual([]);
      },
    );
  });
});
