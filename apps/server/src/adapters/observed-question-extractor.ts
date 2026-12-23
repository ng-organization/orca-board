import {
  AskUserQuestionDetailSchema,
  MAX_ASK_USER_ITEMS,
  MAX_ASK_USER_OPTIONS,
  parseJson,
  type ApprovalQuestionDetail,
  type AskUserQuestionDetail,
  type ConversationBlock,
} from "@orca-board/contract";
import { z } from "zod";

export const ASK_TOOL_NAMES: ReadonlySet<string> = new Set([
  "AskUserQuestion",
  "ask_question",
]);

const RawAskOptionSchema = z.object({
  label: z.string().min(1).max(300).optional(),
  description: z.string().min(1).max(1000).optional(),
});

const RawAskItemSchema = z.object({
  question: z.string().min(1).max(2000),
  header: z.string().min(1).max(120).optional(),
  multiSelect: z.boolean().optional(),
  is_multi_select: z.boolean().optional(),
  options: z
    .array(z.union([z.string().min(1).max(300), RawAskOptionSchema]))
    .max(MAX_ASK_USER_OPTIONS)
    .optional(),
});

const RawAskToolInputSchema = z.object({
  questions: z.array(RawAskItemSchema).min(1).max(MAX_ASK_USER_ITEMS),
});

const RawApprovalToolInputSchema = z.object({
  command: z.string().min(1).max(8000).optional(),
  CommandLine: z.string().min(1).max(8000).optional(),
  description: z.string().min(1).max(1000).optional(),
  file_path: z.string().min(1).max(1000).optional(),
  Path: z.string().min(1).max(1000).optional(),
});

export type ExtractedObservedQuestion =
  | {
      readonly kind: "ask_user";
      readonly askUser: AskUserQuestionDetail;
    }
  | {
      readonly kind: "approval";
      readonly approval: ApprovalQuestionDetail;
    };

function tryParseAskToolInput(rawJson: string): AskUserQuestionDetail | null {
  try {
    const parsed = parseJson(rawJson, RawAskToolInputSchema);
    const items = parsed.questions.map((item) => {
      const options = (item.options ?? []).flatMap((opt) => {
        if (typeof opt === "string") {
          return [{ label: opt }];
        }
        if (opt.label === undefined) return [];
        return [
          {
            label: opt.label,
            ...(opt.description !== undefined
              ? { description: opt.description }
              : {}),
          },
        ];
      });
      return {
        question: item.question,
        ...(item.header !== undefined ? { header: item.header } : {}),
        multiSelect: item.multiSelect === true || item.is_multi_select === true,
        allowFreeText: true,
        options,
      };
    });
    return AskUserQuestionDetailSchema.parse({ items });
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function tryExtractCommandFromInput(rawJson: string | null): string | null {
  if (rawJson === null || rawJson.trim().length === 0) return null;
  try {
    const parsed = parseJson(rawJson, RawApprovalToolInputSchema);
    return parsed.command ?? parsed.CommandLine ?? null;
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function resolveBlockRawInput(
  block: Extract<ConversationBlock, { readonly kind: "tool_call" }>,
  fullInputResolver?: (outputId: string) => string | null,
): string | null {
  if (
    block.inputTruncated &&
    block.inputOutputId !== null &&
    fullInputResolver !== undefined
  ) {
    return fullInputResolver(block.inputOutputId) ?? block.inputPreview;
  }
  return block.inputPreview;
}

export function extractObservedQuestionFromBlocks(
  blocks: readonly ConversationBlock[],
  fullInputResolver?: (outputId: string) => string | null,
): ExtractedObservedQuestion | null {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block === undefined || block.kind !== "tool_call" || block.status !== "running") {
      continue;
    }
    const rawInput = resolveBlockRawInput(block, fullInputResolver);
    if (ASK_TOOL_NAMES.has(block.toolName)) {
      if (rawInput === null) return null;
      const askUser = tryParseAskToolInput(rawInput);
      return askUser !== null ? { kind: "ask_user", askUser } : null;
    }
    return {
      kind: "approval",
      approval: {
        toolName: block.toolName,
        summary: block.summary,
        command: tryExtractCommandFromInput(rawInput),
        inputPreview: rawInput !== null ? rawInput.slice(0, 8000) : null,
        suggestions: [],
      },
    };
  }
  return null;
}
