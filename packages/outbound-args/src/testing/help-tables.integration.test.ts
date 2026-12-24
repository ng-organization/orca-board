import { expect, it } from "vitest";
import { parseRealGhFlags } from "./help-tables-test-fixture.ts";

it("parseRealGhFlags 兼容 gh 2.103 反引号误抽 --选项 的布尔写法与 gh 2.105 写法", () => {
  const gh2103 = "FLAGS\n  -f, --force --hostname   Force\n      --succeed-on-no-caches --all   With --all\n  -h, --hostname string   Host\nINHERITED FLAGS\n      --help   Help";
  const gh2105 = "FLAGS\n  -f, --force[=true|false]   Force\n      --succeed-on-no-caches[=true|false]   With --all\n  -h, --hostname string   Host\nINHERITED FLAGS\n      --help[=true|false]   Help";
  const expected = { boolLong: ["--force", "--succeed-on-no-caches", "--help"], valLong: ["--hostname"] };
  expect(parseRealGhFlags(gh2103)).toEqual(expected);
  expect(parseRealGhFlags(gh2105)).toEqual(expected);
});

it("parseRealGhFlags 在新格式（含 [=true|false]）里把 --bar --foo 按带值算", () => {
  const newFmt = "FLAGS\n  -b, --bar --foo   Value for --foo\n      --value --field   Value for --field\n  -f, --force[=true|false]   Force\nINHERITED FLAGS\n      --help[=true|false]   Help";
  expect(parseRealGhFlags(newFmt)).toEqual({ boolLong: ["--force", "--help"], valLong: ["--bar", "--value"] });
});
