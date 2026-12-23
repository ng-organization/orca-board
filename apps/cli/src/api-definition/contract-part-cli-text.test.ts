import { contractParts } from "@orca-board/contract";
import { expect, it } from "vitest";
import { collectPartAliases, collectPartSummaryKeys, isPlainTextKey } from "./contract-part-cli-text.ts";

const TRANSLATED = {
  contract: {},
  cliAliases: { "workGroups.one": [["one"], ["work-group", "one"]] },
  cliSummaryKeys: { "workGroups.one": "cli.help.command.doctor" },
};
const UNTRANSLATED = { contract: {}, cliSummaryKeys: { "slots.two": "cli.help.command.no_such_entry" } };
const PARTS = { "work-groups/one": TRANSLATED, "config/two": UNTRANSLATED, "config/plain": { contract: {} } };

type SummaryKeyParts = Readonly<Record<string, { readonly contract: unknown; readonly cliSummaryKeys?: Readonly<Record<string, string>> }>>;

function untranslatedSummaryKeys(parts: SummaryKeyParts): readonly string[] {
  return Object.entries(parts).flatMap(([name, part]) =>
    Object.values(part.cliSummaryKeys ?? {}).filter((key) => !isPlainTextKey(key)).map((key) => `${name}.part.ts: ${key}`));
}

it("把各份小文件的别名和说明词典键收到一起；词典里没有的键不收，帮助里退回接口自己的说明", () => {
  expect(collectPartAliases(PARTS)).toEqual({ "workGroups.one": [["one"], ["work-group", "one"]] });
  expect(collectPartSummaryKeys(PARTS)).toEqual({ "workGroups.one": "cli.help.command.doctor" });
});

it("说明词典键要两种语言都有：缺的写明是哪份小文件的哪个键", () => {
  expect(untranslatedSummaryKeys(PARTS)).toEqual(["config/two.part.ts: cli.help.command.no_such_entry"]);
});

it("仓库里现有小文件的说明词典键，两种语言都有", () => {
  expect(untranslatedSummaryKeys(contractParts)).toEqual([]);
});
