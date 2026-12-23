import {
  CONTRACT_VERSION,
  baseContract,
  contract,
  defineProcedure,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { parseGeneratedCommandArgs } from "./arg-input.ts";
import { routeCliArgv } from "./arg-router.ts";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import {
  DEFAULT_CLI_ALIASES,
  camelToKebab,
  formatCommandHelp,
  formatRootHelp,
  generateCliCommands,
} from "./generator.ts";

function createSampleRichRouter() {
  return {
    workGroups: {
      dispatchTask: defineProcedure({
        method: "POST",
        path: "/work-groups/dispatch",
        summary: "Dispatch a task",
        description: "Test procedure for flag generation",
        tags: ["work_groups"],
        access: { auth: "bearer", allowedIdentities: ["owner", "role"] },
        cli: { exposeToAiCli: true },
      })
        .input(
          z.strictObject({
            issueNumber: z.number().int().min(1).describe("Target issue"),
            priority: z.enum(["low", "high"]),
            dryRun: z.boolean().optional(),
            labels: z.array(z.string()).optional(),
            metadata: z.strictObject({ tag: z.string() }).optional(),
          }),
        )
        .output(z.strictObject({ ok: z.boolean() })),
      hiddenAction: defineProcedure({
        method: "POST",
        path: "/work-groups/hidden",
        summary: "Hidden",
        description: "Not exposed",
        tags: ["work_groups"],
        access: { auth: "bearer", allowedIdentities: ["owner"] },
        cli: { exposeToAiCli: false },
      }).output(z.strictObject({ ok: z.boolean() })),
    },
  } as const;
}

it("generates only exposeToAiCli=true procedures from contract and excludes hidden ones", () => {
  const commands = generateCliCommands(baseContract, { aliases: DEFAULT_CLI_ALIASES });
  expect(commands.map((c) => c.keyPath)).toEqual([
    "agents.list",
    "alerts.rotateVapid",
    "questions.cancel",
    "questions.register",
    "questions.wait",
    "slots.acquire",
    "slots.list",
    "slots.release",
    "watchdog.feedback",
    "watchdog.stats",
    "watchdog.status",
    "workGroups.checkDevice",
    "workGroups.disband",
    "workGroups.dispatch",
    "workGroups.get",
    "workGroups.list",
    "workGroups.merge",
    "workGroups.report",
    "workGroups.reportDispatch",
    "workGroups.setQueue",
    "workGroups.spawn",
    "workGroups.start",
    "workGroups.wait",
    "workGroups.waitAll",
  ]);
  const listCmd = commands[0];
  expect(listCmd?.commandPath).toEqual(["agents", "list"]);
  expect(listCmd?.aliases).toEqual([["ls"]]);
  expect(listCmd?.method).toBe("GET");
  expect(listCmd?.httpPath).toBe("/agents");

  const startCmd = commands.find((c) => c.keyPath === "workGroups.start");
  expect(startCmd?.aliases).toEqual([["work-group", "start"]]);

  const rootHelp = formatRootHelp(commands, CONTRACT_VERSION);
  expect(rootHelp).toContain("agents list");
  expect(rootHelp).toContain("ls");
  expect(rootHelp).toContain("work-groups start");
  expect(rootHelp).toContain("work-group start");
  expect(rootHelp).toContain("slots acquire");
  expect(rootHelp).toContain("open");
  expect(rootHelp).toContain("serve");
  expect(rootHelp).not.toContain("mark-read");
  expect(rootHelp).not.toContain("subscribe");
  expect(rootHelp).not.toContain("exchange");
  expect(rootHelp).not.toContain("create-one-time-code");
});

it("routes canonical generated command and alias while rejecting non-exposed procedures", () => {
  const commands = generateCliCommands(contract, { aliases: DEFAULT_CLI_ALIASES });
  const canonical = routeCliArgv(["agents", "list"], commands);
  expect(canonical.ok).toBe(true);
  expect(
    canonical.ok && canonical.match.kind === "generated"
      ? canonical.match.command.keyPath
      : null,
  ).toBe("agents.list");

  const alias = routeCliArgv(["ls"], commands);
  expect(alias.ok).toBe(true);
  expect(
    alias.ok && alias.match.kind === "generated"
      ? alias.match.command.keyPath
      : null,
  ).toBe("agents.list");

  for (const hidden of [
    ["agents", "mark-read"],
    ["events", "subscribe"],
    ["pairing", "create"],
    ["pairing", "exchange"],
    ["devices", "list"],
    ["devices", "revoke"],
  ]) {
    const blocked = routeCliArgv(hidden, commands);
    expect(blocked.ok).toBe(false);
    expect(!blocked.ok ? blocked.failure.exitCode : -1).toBe(CLI_EXIT_CODES.USAGE);
  }
});

it("introspects rich Zod schemas into typed CLI flags, help text, and validated payloads", () => {
  const commands = generateCliCommands(createSampleRichRouter());
  expect(commands).toHaveLength(1);
  const cmd = commands[0];
  expect(cmd?.commandPath).toEqual(["work-groups", "dispatch-task"]);
  expect(cmd?.options.map((o) => [o.flagName, o.kind, o.required])).toEqual([
    ["dry-run", "boolean", false],
    ["issue-number", "integer", true],
    ["labels", "array", false],
    ["metadata", "json", false],
    ["priority", "string", true],
  ]);

  const help = cmd !== undefined ? formatCommandHelp(cmd, "v1-test") : "";
  expect(help).toContain("--issue-number <integer>");
  expect(help).toContain("--priority <string>");
  expect(help).toContain("[low|high]");
  expect(help).toContain("--input-json <json>");

  const parsed =
    cmd !== undefined
      ? parseGeneratedCommandArgs(cmd, [
          "--issue-number",
          "56",
          "--priority",
          "high",
          "--dry-run",
          "--labels",
          "a",
          "--labels",
          "b",
          "--metadata",
          '{"tag":"s1"}',
        ])
      : null;
  expect(parsed).toEqual({
    ok: true,
    help: false,
    input: {
      issueNumber: 56,
      priority: "high",
      dryRun: true,
      labels: ["a", "b"],
      metadata: { tag: "s1" },
    },
  });

  const invalid =
    cmd !== undefined
      ? parseGeneratedCommandArgs(cmd, ["--issue-number", "nan", "--priority", "high"])
      : null;
  expect(invalid?.ok).toBe(false);
  expect(invalid !== null && !invalid.ok ? invalid.failure.exitCode : -1).toBe(
    CLI_EXIT_CODES.USAGE,
  );
});

it("supports --input-json merged with explicit flags and rejects alias collisions", () => {
  expect(camelToKebab("markAgentRead")).toBe("mark-agent-read");
  expect(camelToKebab("work_group")).toBe("work-group");

  expect(() =>
    generateCliCommands(contract, { aliases: { "agents.list": [["open"]] } }),
  ).toThrow(/Duplicate CLI command path/u);

  const cmd = generateCliCommands(createSampleRichRouter())[0];
  const merged =
    cmd !== undefined
      ? parseGeneratedCommandArgs(cmd, [
          "--input-json",
          '{"issueNumber":10,"priority":"low"}',
          "--priority",
          "high",
        ])
      : null;
  expect(merged).toEqual({
    ok: true,
    help: false,
    input: { issueNumber: 10, priority: "high" },
  });

  const badJson =
    cmd !== undefined
      ? parseGeneratedCommandArgs(cmd, ["--input-json", "{bad"])
      : null;
  expect(badJson?.ok).toBe(false);
});

it("generates owner-only exposeToOwnerCli commands while ignoring misconfigured non-owner-only procedures", () => {
  const mixedRouter = {
    ownerOps: {
      approveMerge: defineProcedure({
        method: "POST",
        path: "/owner-ops/approve-merge",
        summary: "Approve merge",
        description: "Owner-only CLI command",
        tags: ["owner"],
        access: { auth: "bearer", allowedIdentities: ["owner"] },
        cli: { exposeToAiCli: false, exposeToOwnerCli: true },
      }).output(z.strictObject({ ok: z.boolean() })),
      misconfiguredRoleOwnerCli: defineProcedure({
        method: "POST",
        path: "/owner-ops/misconfigured-role",
        summary: "Misconfigured",
        description: "Allows role but only sets exposeToOwnerCli",
        tags: ["owner"],
        access: { auth: "bearer", allowedIdentities: ["owner", "role"] },
        cli: { exposeToAiCli: false, exposeToOwnerCli: true },
      }).output(z.strictObject({ ok: z.boolean() })),
      misconfiguredOneTimeOwnerCli: defineProcedure({
        method: "POST",
        path: "/owner-ops/misconfigured-otc",
        summary: "Misconfigured one-time code",
        description: "Unauthenticated endpoint setting exposeToOwnerCli",
        tags: ["owner"],
        access: { auth: "one_time_code" },
        cli: { exposeToAiCli: false, exposeToOwnerCli: true },
      }).output(z.strictObject({ ok: z.boolean() })),
    },
  } as const;

  const commands = generateCliCommands(mixedRouter);
  expect(commands.map((c) => c.keyPath)).toEqual(["ownerOps.approveMerge"]);
  expect(commands[0]?.commandPath).toEqual(["owner-ops", "approve-merge"]);
  expect(commands[0]?.allowedIdentities).toEqual(["owner"]);
});
