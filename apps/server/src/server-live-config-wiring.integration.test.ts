// 总装配的接线：后台启动时建一份「当前配置」，工作组、问题、额度三个服务拿的都是它。
// 任何一处漏传 getOrchestration，换配置以后这个服务还按启动时那份做事，这里就红。
// 用真的 startServer（假 herdr-core、假 tailscale），只经各服务对外的行为判断。
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LOCAL_MACHINE_CODE, TerminalIdSchema, type RegisterQuestionInput } from "@orca-board/contract";
import { ORCHESTRATION_OVERRIDE_FILE_NAME } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { loadServerConfig } from "./adapters/config.ts";
import { startServer, type RunningServer } from "./index.ts";
import { LIVE_PROJECT, NEW_TOML, OLD_TOML, OTHER_PROJECT_RESOLVER, OWNER } from "./testing/live-orchestration-config-test-fixture.ts";
import { LOCAL_CORE_ID } from "./testing/work-group-core-test-fixture.ts";
import { FakeWorkGroupCore } from "./testing/work-groups-805-core-test-fixture.ts";
import { WiringCore } from "./testing/work-groups-910-core-test-fixture.ts";

const LEAD_TERMINAL = TerminalIdSchema.parse("m1:t1");
const ASK: RegisterQuestionInput = {
  source: "cli", kind: "ask_user",
  askUser: { items: [{ question: "Continue?", multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }] }] },
};

/** 只为看提问服务按哪份角色表判断：这个角色的问题转不转给上级，新旧两份正好相反。 */
function builderRole(escalate: boolean): string {
  return `[roles.builder]\nlayer = 2\ndisplay_name = "builder"\nsummary = "Custom role."\ninvocation = "cli"\nai_program = "agy"\nmodel = "gemini-helium-high"\nescalate_questions_to_parent = ${String(escalate)}\ntool_policy = "read_only"`;
}

function localBinding(machineId: string): string {
  return `[[account_bindings]]\nmachine_id = "${machineId}"\naccount_alias = "acct-dup"\nadapter = "agy_swap"\naccount_ref = "3"`;
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function bootServer(): Promise<{ readonly server: RunningServer; readonly overrideFile: string }> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-live-wiring-"));
  cleanups.push(() => { rmSync(rootDir, { recursive: true, force: true }); });
  const tailscale = join(rootDir, "fake-tailscale");
  writeFileSync(tailscale, `#!/bin/sh\nprintf '%s\\n' '{"BackendState":"Stopped"}'\n`, "utf8");
  chmodSync(tailscale, 0o755);
  const env = { ORCA_HOME: join(rootDir, "home"), ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscale };
  const overrideFile = join(dirname(loadServerConfig({ env, homeDir: rootDir }).paths.configFile), ORCHESTRATION_OVERRIDE_FILE_NAME);
  mkdirSync(dirname(overrideFile), { recursive: true });
  writeFileSync(overrideFile, `${OLD_TOML}\n${builderRole(true)}`, "utf8");

  const core = new FakeWorkGroupCore("/tmp/orca-live-config-wiring");
  await core.addTerminal(LEAD_TERMINAL);
  const wiring = new WiringCore(core);
  const server = await startServer({
    configOptions: { env, homeDir: rootDir }, boardDistDir: "", herdrClient: wiring.client, herdrDispatch: wiring.dispatch,
    projectResolver: OTHER_PROJECT_RESOLVER,
    createGithubCliAdapter: () => ({
      readJson: () => Promise.resolve({ ok: false, reason: "failed" } as const),
      readApi: () => Promise.resolve({ ok: false, reason: "failed" } as const),
      dispose: () => undefined,
    }),
  });
  cleanups.push(async () => { await server.stop(); core.detach(); });
  return { server, overrideFile };
}

/** 三个服务眼下各按哪份配置做事。 */
async function observe(server: RunningServer): Promise<{ workGroups: string; questions: boolean; quota: string | null }> {
  const started = await server.workGroupService.startWorkGroup(OWNER, { projectId: LIVE_PROJECT, issueNumber: 1272, leadTerminalId: LEAD_TERMINAL });
  if (!started.ok) throw new Error(`startWorkGroup failed: ${JSON.stringify(started)}`);
  const credential = server.authService.issueCredential({
    kind: "role", role: "builder", machineCode: LOCAL_MACHINE_CODE, projectId: LIVE_PROJECT, workGroupId: "m1:wg-1272-c0ffee", issueNumber: 1272,
  });
  const auth = server.authService.authenticateBearerHeaderWithMeta(`Bearer ${credential.token}`);
  if (auth === null) throw new Error("expected a valid credential");
  const asked = server.questionService.registerQuestion(auth, ASK);
  if (!asked.ok) throw new Error(`registerQuestion failed: ${JSON.stringify(asked)}`);
  return {
    workGroups: started.output.configVersion,
    questions: asked.output.question.isWorkerRole,
    quota: server.quotaService.resolveAgentQuotaAccount({ provider: "agy", accountLabel: "acct-old", terminalPid: null, processTree: [] }),
  };
}

it("换配置以后，后台里的工作组、问题、额度三个服务都按新的那一份做事", async () => {
  const { server, overrideFile } = await bootServer();
  const startup = server.orchestrationHolder.current().version;
  expect(await observe(server)).toEqual({ workGroups: startup, questions: true, quota: "1" });

  writeFileSync(overrideFile, `${NEW_TOML}\n${builderRole(false)}`, "utf8");
  const { version } = await server.orchestrationHolder.reload();
  expect(version).not.toBe(startup);
  expect(await observe(server)).toEqual({ workGroups: version, questions: false, quota: "9" });

  // "m1" 和本机核心编号是同一台机器：重读要跟启动时一样带上本机编号，否则这里放行、下次重启却起不来。
  writeFileSync(overrideFile, [NEW_TOML, localBinding("m1"), localBinding(LOCAL_CORE_ID)].join("\n"), "utf8");
  await expect(server.orchestrationHolder.reload()).rejects.toThrow("duplicate local account binding");
  expect(server.orchestrationHolder.current().version).toBe(version);
});
