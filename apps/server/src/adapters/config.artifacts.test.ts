// 验收测试：[artifacts] 七项配置。起步值照 ADR 0037 第 7 节的表；写错、缺了、互相对不上，读配置时就报错（后台起不来），写明文件和项名。
// 「缺一项」只能出在自带的默认表里（自己的 config.toml 缺了会用默认表补），所以换掉读到的默认表来测。
import { readFileSync } from "node:fs";
import { DEFAULTS_TOML_PATH } from "@orca-board/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { ConfigValidationError, loadServerConfig } from "./config.ts";

const defaultsFile = vi.hoisted((): { replacement: string | null } => ({ replacement: null }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const [path] = args;
      if (defaultsFile.replacement !== null && typeof path === "string" && path.endsWith("defaults.toml")) return defaultsFile.replacement;
      return actual.readFileSync(...args);
    },
  };
});

const START_VALUES = {
  max_image_bytes: 8_388_608,
  max_html_bytes: 4_194_304,
  max_image_pixels: 20_000_000,
  max_images: 10,
  max_request_bytes: 33_554_432,
  max_total_bytes: 2_147_483_648,
  retention_days: 30,
};
const KEYS = Object.keys(START_VALUES);

afterEach(() => { defaultsFile.replacement = null; });

function loadWith(toml: string | null): ReturnType<typeof loadServerConfig> {
  return loadServerConfig({ env: { ORCA_HOME: "/tmp/orca-artifacts-config-test" }, readFileText: () => toml });
}

const ownConfigFile = (): string => loadWith(null).paths.configFile;

/** 报错全文；照样读成了就回空字符串。 */
function loadError(toml: string | null): string {
  try {
    loadWith(toml);
  } catch (err: unknown) {
    if (err instanceof ConfigValidationError) return err.message;
    throw err;
  }
  return "";
}

const section = (...lines: readonly string[]): string => ["# 自己改的几项", "[artifacts]", ...lines].join("\n");

it("起步值等于 ADR 0037 第 7 节的表，一项不多一项不少", () => {
  expect(Reflect.get(loadWith(null), "artifacts")).toEqual(START_VALUES);
});

it("自己的 config.toml 只写一项时，其余照默认表", () => {
  expect(Reflect.get(loadWith(section("retention_days = 7")), "artifacts")).toEqual({ ...START_VALUES, retention_days: 7 });
});

it.each(KEYS)("默认表里缺了 %s：读配置报错，写明文件和项名，不悄悄用代码里的默认值", (key) => {
  const original = readFileSync(DEFAULTS_TOML_PATH, "utf8");
  defaultsFile.replacement = original.replace(new RegExp(`^${key} *=.*\\n`, "mu"), "");

  const message = loadError(null);

  expect(message).toContain("defaults.toml");
  expect(message).toContain(`artifacts.${key}`);
});

it("默认表里缺了整个 [artifacts]：读配置报错，写明文件和这一节", () => {
  defaultsFile.replacement = readFileSync(DEFAULTS_TOML_PATH, "utf8").replace(/^\[artifacts\]\n(?:(?!\[).*\n)*/mu, "");

  expect(loadError(null)).toMatch(/defaults\.toml.*artifacts/u);
});

it.each(KEYS)("%s 写负数、零、小数、文字都报错，写明文件、行号和项名", (key) => {
  for (const value of ["-1", "0", "1.5", '"很多"']) {
    const message = loadError(section(`${key} = ${value}`));
    expect(message, value).toContain(`${ownConfigFile()}:3`);
    expect(message, value).toContain(`artifacts.${key}`);
  }
});

it("写了不认识的项：报错，写明文件、行号和是哪一项", () => {
  const message = loadError(section("max_images = 5", "max_image_count = 5"));

  expect(message).toContain(`${ownConfigFile()}:4`);
  expect(message).toContain("max_image_count");
});

it.each([
  { label: "一次总共等于单张图的上限", line: "max_request_bytes = 8388608", names: ["max_request_bytes", "max_image_bytes"] },
  { label: "单张图的上限等于一次总共", line: "max_image_bytes = 33554432", names: ["max_request_bytes", "max_image_bytes"] },
  { label: "单个网页的上限等于一次总共", line: "max_html_bytes = 33554432", names: ["max_request_bytes", "max_html_bytes"] },
  { label: "全部加起来比一次总共少 1", line: "max_total_bytes = 33554431", names: ["max_total_bytes", "max_request_bytes"] },
])("互相对不上：$label，报错写明文件和两项的名字", ({ line, names }) => {
  const message = loadError(section(line));

  expect(message).toContain(ownConfigFile());
  for (const name of names) expect(message).toContain(name);
});

it("刚好对得上的边界放行：一次总共比单张图多 1，全部加起来等于一次总共", () => {
  const toml = section("max_request_bytes = 8388609", "max_total_bytes = 8388609");

  expect(Reflect.get(loadWith(toml), "artifacts")).toEqual({ ...START_VALUES, max_request_bytes: 8_388_609, max_total_bytes: 8_388_609 });
});
