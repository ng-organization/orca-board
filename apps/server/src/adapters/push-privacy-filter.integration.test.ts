import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolvePrivateGitleaksConfigFile } from "@orca-board/host-runtime";
import { expect, it, onTestFinished } from "vitest";
import {
  createPushPrivacyFilter,
  type PushPrivacyFilter,
} from "./push-privacy-filter.ts";

const FAKE_PRIVATE_CONFIG = `[[rules]]\nid = "private"\nregex = '''(?i)halcyonmoth'''\n`;

async function openRealScannerFilter(): Promise<{
  readonly filter: PushPrivacyFilter;
  readonly warnings: readonly unknown[];
}> {
  const homeDir = await mkdtemp(join(tmpdir(), "orca-push-filter-real-"));
  onTestFinished(() => rm(homeDir, { recursive: true, force: true }));
  const env = {
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    PATH: process.env["PATH"],
  };
  const configFile = resolvePrivateGitleaksConfigFile({ env, homeDir });
  await mkdir(dirname(configFile), { recursive: true });
  await writeFile(configFile, FAKE_PRIVATE_CONFIG, { mode: 0o600 });

  const warnings: unknown[] = [];
  const filter = createPushPrivacyFilter({
    homeDir,
    env,
    logger: { warn: (event, fields) => { warnings.push({ event, fields }); } },
  });
  return { filter, warnings };
}

it("不传 scanLines 时默认接真扫描器：只读临时目录里的假私人词配置，命中的换掉、干净的程序名保留", async () => {
  const { filter, warnings } = await openRealScannerFilter();
  expect(await filter.filter({ projectName: "Halcyonmoth-api", aiName: "Claude (HalcyonMoth)", locale: "zh-CN" })).toEqual({
    projectName: "一个项目", aiName: "Claude", projectReplaced: true, aiReplaced: true,
  });
  expect(warnings).toEqual([]);
});

it("不传 scanLines 时默认接真扫描器：只读临时目录里的假私人词配置，没命中的原样放行", async () => {
  const { filter, warnings } = await openRealScannerFilter();
  expect(await filter.filter({ projectName: "orca-board", aiName: "Codex", locale: "en" })).toEqual({
    projectName: "orca-board", aiName: "Codex", projectReplaced: false, aiReplaced: false,
  });
  expect(warnings).toEqual([]);
});
