import { readFileSync } from "node:fs";
import { isAbsolute, posix } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

function isValidCheckedDirEntry(entry: string): boolean {
  if (entry.length === 0 || entry !== entry.trim()) return false;
  if (isAbsolute(entry) || entry.includes("\\") || entry.includes("\0")) return false;
  const segments = entry.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return false;
  }
  const normalized = posix.normalize(entry);
  return normalized.length > 0 && !normalized.startsWith("..");
}

const TailwindCheckedDirsSchema = z
  .array(
    z
      .string()
      .refine(
        isValidCheckedDirEntry,
        "tailwind-checked-dirs.json 目录项必须是 apps/board/src/ 下无路径穿越的相对目录名",
      ),
  )
  .refine(
    (dirs) => new Set(dirs).size === dirs.length,
    "tailwind-checked-dirs.json 目录项不能重复",
  );

export function readBoardTailwindCheckedGlobs(manifestPath: string): readonly string[] {
  const dirs = parseJson(readFileSync(manifestPath, "utf8"), TailwindCheckedDirsSchema);
  return dirs.map((dir) => `apps/board/src/${dir}/**/*.{ts,tsx}`);
}
