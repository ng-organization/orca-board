import type { Page } from "playwright-core";
import { z } from "zod";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { CLIPPED_NOTICE_TEST_ID } from "./approval-body-visibility-test-fixture.ts";

const FABRICATED_FILE_PATH = "/home/dev/demo-app/src/queue/packet-writer.ts";
export const FABRICATED_LAST_LINE_MARKER = "// END_OF_FABRICATED_WRITE_FILE_LINE_60";
export const FABRICATED_EDIT_PATH = "/home/dev/demo-app/src/queue/retry-policy.ts";
export const FABRICATED_OLD_LINE = "  return attempt * 100;";
export const FABRICATED_NEW_LINE = "  return Math.pow(2, Math.min(attempt, 6)) * 100;";
export const FABRICATED_UNKNOWN_KEY = "custom_extra_flag";
export const FABRICATED_UNKNOWN_VALUE =
  "unrecognized_value_segment_alpha_beta_gamma_delta_epsilon_zeta_eta_theta_0123456789";

export function buildSixtyLineWriteJson(): {
  readonly filePath: string;
  readonly content: string;
  readonly inputPreview: string;
} {
  const lines: string[] = [
    "import { open, rename } from \"node:fs/promises\";",
    "import { dirname, join } from \"node:path\";",
    "",
    "export interface PacketEntry {",
    "  readonly id: string;",
    "  readonly payload: string;",
    "}",
    "",
    "const LONG_CONFIG = \"flush_bytes=65536;batch_limit=32;fsync_mode=strict;retry_backoff=exponential;temp_suffix=.part\";",
    "",
  ];
  for (let i = 1; i <= 47; i += 1) {
    const n = String(i).padStart(2, "0");
    lines.push(
      i % 2 === 1
        ? `export function formatEntry${n}(entry: PacketEntry): string {`
        : `  return \`row-${n}:\${entry.id}:\${entry.payload.length}:\${LONG_CONFIG}\`;`,
    );
  }
  lines.push("  return \"packet-writer-final-line-marker\";");
  lines.push("}");
  lines.push(FABRICATED_LAST_LINE_MARKER);
  const content = lines.join("\n");
  return {
    filePath: FABRICATED_FILE_PATH,
    content,
    inputPreview: JSON.stringify({ file_path: FABRICATED_FILE_PATH, content }),
  };
}

export function buildEditWithUnknownJson(): string {
  return JSON.stringify({
    file_path: FABRICATED_EDIT_PATH,
    old_string: `export function nextDelayMs(attempt: number): number {\n${FABRICATED_OLD_LINE}\n}`,
    new_string: `export function nextDelayMs(attempt: number): number {\n${FABRICATED_NEW_LINE}\n}`,
    [FABRICATED_UNKNOWN_KEY]: FABRICATED_UNKNOWN_VALUE,
  });
}

const FieldCardLayoutSchema = z.object({
  explanationLineHeight: z.number(),
  explanationClientHeight: z.number(),
  explanationScrollHeight: z.number(),
  explanationVisualLines: z.number(),
  explanationOverflowY: z.string(),
  bodyText: z.string(),
  bodyScrollWidth: z.number(),
  bodyClientWidth: z.number(),
  bodyScrollHeight: z.number(),
  bodyClientHeight: z.number(),
  hasDivider: z.boolean(),
  scrolledToBottom: z.boolean(),
  lastMarkerVisibleInBox: z.boolean(),
  pageScrollWidth: z.number(),
  pageClientWidth: z.number(),
  denyVisible: z.boolean(),
  denyInViewport: z.boolean(),
  denyHittable: z.boolean(),
  denyTop: z.number(),
  denyBottom: z.number(),
  visualHeight: z.number(),
});

export type FieldCardLayout = z.infer<typeof FieldCardLayoutSchema>;

const INSPECT_FIELD_CARD_JS = String.raw`(({ questionId, noticeTestId, lastMarker }) => {
  const card = document.querySelector('[data-testid="approval-dock-' + questionId + '"]');
  if (!card) throw new Error("missing approval dock");
  const visualWidth = window.visualViewport ? window.visualViewport.width : window.innerWidth;
  const visualHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;

  const explanationEl =
    card.querySelector('[data-testid="approval-explanation"]') ||
    [...card.querySelectorAll("p")].find((el) => el.getAttribute("data-testid") !== noticeTestId);
  const expSt = explanationEl ? getComputedStyle(explanationEl) : null;
  const expLh = expSt ? (Number.parseFloat(expSt.lineHeight) || 20.8) : 20.8;
  const expClientH = explanationEl ? explanationEl.clientHeight : 0;
  const expScrollH = explanationEl ? explanationEl.scrollHeight : 0;

  const bodyEl = card.querySelector('[data-testid="question-command-text"]');
  const bodyRect = bodyEl ? bodyEl.getBoundingClientRect() : null;
  const bodyScrollW = bodyEl ? bodyEl.scrollWidth : 0;
  const bodyClientW = bodyEl ? bodyEl.clientWidth : 0;
  const bodyScrollH = bodyEl ? bodyEl.scrollHeight : 0;
  const bodyClientH = bodyEl ? bodyEl.clientHeight : 0;
  const bodyText = bodyEl ? (bodyEl.textContent || "") : "";
  const hasDivider = Boolean(
    bodyEl && bodyEl.querySelector('hr, [role="separator"], [data-testid="approval-field-divider"]'),
  );

  let scrolledToBottom = false;
  let lastMarkerVisibleInBox = false;
  if (bodyEl && bodyRect && lastMarker) {
    const prevScroll = bodyEl.scrollTop;
    bodyEl.scrollTop = bodyEl.scrollHeight;
    bodyEl.dispatchEvent(new Event("scroll"));
    scrolledToBottom = bodyEl.scrollTop + bodyEl.clientHeight >= bodyEl.scrollHeight - 2;
    const walker = document.createTreeWalker(bodyEl, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      if (node.textContent && node.textContent.includes(lastMarker)) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const r = range.getBoundingClientRect();
        const clipR = bodyEl.getBoundingClientRect();
        lastMarkerVisibleInBox = r.height > 0 && r.bottom <= clipR.bottom + 2 && r.top >= clipR.top - 2;
        break;
      }
      node = walker.nextNode();
    }
    bodyEl.scrollTop = prevScroll;
    bodyEl.dispatchEvent(new Event("scroll"));
  }

  const denyEl = card.querySelector('[data-testid="question-deny-' + questionId + '"]');
  const denyRect = denyEl ? denyEl.getBoundingClientRect() : null;
  const denySt = denyEl ? getComputedStyle(denyEl) : null;
  const denyVisible = Boolean(
    denyEl && denyRect && denyRect.width > 0.5 && denyRect.height > 0.5 && denySt && denySt.visibility !== "hidden" && !denyEl.disabled,
  );
  const denyInViewport = Boolean(
    denyVisible && denyRect && denyRect.top >= 0 && denyRect.bottom <= visualHeight && denyRect.left >= 0 && denyRect.right <= visualWidth,
  );
  let denyHittable = false;
  if (denyInViewport && denyEl && denyRect) {
    const hit = document.elementFromPoint(denyRect.left + denyRect.width / 2, denyRect.top + denyRect.height / 2);
    denyHittable = Boolean(hit && (hit === denyEl || denyEl.contains(hit)));
  }

  return {
    explanationLineHeight: expLh,
    explanationClientHeight: expClientH,
    explanationScrollHeight: expScrollH,
    explanationVisualLines: expClientH / expLh,
    explanationOverflowY: expSt ? expSt.overflowY : "",
    bodyText,
    bodyScrollWidth: bodyScrollW,
    bodyClientWidth: bodyClientW,
    bodyScrollHeight: bodyScrollH,
    bodyClientHeight: bodyClientH,
    hasDivider,
    scrolledToBottom,
    lastMarkerVisibleInBox,
    pageScrollWidth: document.documentElement.scrollWidth,
    pageClientWidth: document.documentElement.clientWidth,
    denyVisible,
    denyInViewport,
    denyHittable,
    denyTop: denyRect ? denyRect.top : -1,
    denyBottom: denyRect ? denyRect.bottom : -1,
    visualHeight,
  };
})`;

export async function inspectFieldCardLayout(
  page: Page,
  questionId: string,
  lastMarker = "",
): Promise<FieldCardLayout> {
  await settleFrames(page);
  await settleFrames(page);
  const arg = JSON.stringify({ questionId, noticeTestId: CLIPPED_NOTICE_TEST_ID, lastMarker });
  const raw: unknown = await page.evaluate(`(${INSPECT_FIELD_CARD_JS})(${arg})`);
  return FieldCardLayoutSchema.parse(raw);
}
