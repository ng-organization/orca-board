import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { listGitTrackedFiles, readRepoTrackedFileText, runCliIfMain } from "../check-shared.ts";
import { parseLegacyList } from "./legacy-list-file.ts";
import { buildLegacyListTexts } from "./legacy-test-lists.ts";

async function runCli(): Promise<void> {
  const cwd = process.cwd();
  const trackedFiles = await listGitTrackedFiles(cwd);
  const texts = await buildLegacyListTexts(trackedFiles, (filePath) =>
    readRepoTrackedFileText(cwd, filePath, { fatalUtf8: true }),
  );
  for (const [listPath, text] of texts) {
    await mkdir(dirname(join(cwd, listPath)), { recursive: true });
    await writeFile(join(cwd, listPath), text, "utf8");
    process.stdout.write(`${listPath}：${String(parseLegacyList(listPath, text).length)} 个存量文件\n`);
  }
}

runCliIfMain(import.meta.url, "重新生成存量测试清单", runCli);
