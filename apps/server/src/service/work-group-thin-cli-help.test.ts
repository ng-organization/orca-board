import { expect, it } from "vitest";
import { CLI_FORWARD_SECTION } from "./work-group-thin-cli-forward.ts";
import { CLI_HELP_SECTION } from "./work-group-thin-cli-help.ts";
import { buildThinOrcaCliScript } from "./work-group-thin-cli.ts";

/** 代码里真的认的子命令：以后加了命令忘了写进 --help，这里会红。 */
function handled(from: string, to: string): readonly string[] {
  const body = CLI_FORWARD_SECTION.slice(CLI_FORWARD_SECTION.indexOf(from), to === "" ? undefined : CLI_FORWARD_SECTION.indexOf(to));
  return [...body.matchAll(/if \(cmd === "([a-z-]+)"/gu)].map((match) => match[1] ?? "");
}

it("--help 列的跟它真认的命令一个不差", () => {
  const listed = [...CLI_HELP_SECTION.matchAll(/ {2}(work-group|slots) ([a-z-]+)/gu)].map((match) => `${match[1] ?? ""} ${match[2] ?? ""}`);
  const known = [
    "work-group report",
    ...handled("async function handleWorkGroupForward", "function resolveHolder").map((cmd) => `work-group ${cmd}`),
    ...handled("async function handleSlotsForward", "").map((cmd) => `slots ${cmd}`),
  ];
  expect(known.length).toBeGreaterThan(10);
  expect([...listed].sort()).toEqual([...known].sort());
});

it("整份脚本当一个命令参数传得过去（Linux 单个参数上限 128 KiB）", () => {
  expect(Buffer.byteLength(buildThinOrcaCliScript())).toBeLessThan(100 * 1024);
});

it("帮助文字写清往前排要等在跑的跑完、真插队会让在跑的重跑一遍", () => {
  expect(CLI_HELP_SECTION).toMatch(/--move-forward/);
  expect(CLI_HELP_SECTION).toMatch(/wait|等.*跑完/iu);
  expect(CLI_HELP_SECTION).toMatch(/--jump/);
  expect(CLI_HELP_SECTION).toMatch(/rerun|restart|re-run|重跑|打断/iu);
});

