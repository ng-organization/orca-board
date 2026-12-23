import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { formatUnknownError } from "../check-shared.ts";

export const REGENERATE_HINT = "清单由 pnpm run baseline:legacy-tests 重新生成，不手改";

const PathListSchema = z.array(z.string());

export function parseLegacyList(listPath: string, text: string): readonly string[] {
  try {
    return parseJson(text, PathListSchema);
  } catch (err: unknown) {
    throw new Error(`${listPath} 不是路径组成的 JSON 数组（${formatUnknownError(err)}）；${REGENERATE_HINT}`, { cause: err });
  }
}
