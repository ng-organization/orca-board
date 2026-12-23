import { afterEach, describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../../adapters/herdr-rpc-protocol.ts";
import type { HerdrExecResult, HerdrRunParams, HerdrTerminal } from "../../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../../adapters/logger.ts";
import { boot, runCleanups, startGroup } from "../../testing/work-groups-805-test-fixture.ts";
import { REMOTE, createSpawnHarness, expectRefused, spawn } from "../../testing/work-groups-855-test-fixture.ts";
import { createGeminiAppPreflightChecker } from "../work-group-gemini-preflight.ts";

const HOME = "/Users/someone";
const PRINTED = `login expired for someone@example.com, see ${HOME}/.secret-dir/log`;
/** Everything made up above, and home directories in general. */
const PRIVATE = /someone|secret-dir|\/Users\/|\/home\//u;

type Answer = HerdrExecResult | Error | undefined;

const printedWith = (code: number): HerdrExecResult => fakeHcExecResult({ code, stderr: PRINTED, stdout: PRINTED });

function terminal(params: HerdrRunParams): HerdrTerminal {
  return { address: "mac-a/t42", parent: null, labels: {}, argv: [...params.argv], cwd: "/", state: "live", created_ms: 1, title: "", turn: 0, reported: false };
}

interface Breakage {
  /** Answers a device command instead of a healthy Mac; the command line is joined with spaces. */
  readonly exec?: (command: string) => Answer;
  readonly login?: () => Promise<boolean>;
  readonly run?: Error;
  readonly wait?: Error;
  /** How the fresh terminal ended, instead of exiting with 0. */
  readonly ended?: { readonly ended: boolean; readonly reason: string; readonly exit_code: number | null };
  readonly read?: Error;
  readonly cleanup?: Error;
  readonly screen?: string;
}

function healthyMac(command: string): HerdrExecResult {
  if (command.startsWith("uname")) return fakeHcExecResult({ stdout: "Darwin\n" });
  if (command.startsWith("printenv")) return fakeHcExecResult({ stdout: `${HOME}\n` });
  if (command.startsWith("ioreg")) return fakeHcExecResult({ stdout: "<plist></plist>\n" });
  return fakeHcExecResult({ code: 0 });
}

function checkerOn({ exec, login, run, wait, ended, read, cleanup, screen }: Breakage) {
  const settle = <T>(error: Error | undefined, value: T): Promise<T> => error === undefined ? Promise.resolve(value) : Promise.reject(error);
  const granted = JSON.stringify({ ok: true, data: { permissions: { accessibility: { state: "granted" } } } });
  return createGeminiAppPreflightChecker({
    client: {
      execOnMachine: ({ argv }) => {
        const answer = exec?.(argv.join(" ")) ?? healthyMac(argv.join(" "));
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
      waitTerminal: (params) => settle(wait, { terminal: params.terminal, ...(ended ?? { ended: true, reason: "exited", exit_code: 0 }) }),
      readTerminalScreen: () => settle(read, { text: screen ?? granted, complete: true, how: "plain" }),
    },
    dispatch: {
      runTerminal: (params) => settle(run, terminal(params)),
      killTerminal: () => settle(cleanup, terminal({ argv: [] })),
      removeTerminal: (params) => settle(cleanup, { removed: params.terminal }),
    },
    isGeminiLoggedIn: login ?? (() => Promise.resolve(true)),
    skillSource: "https://example.invalid/skills/gemini-task-worker.git",
  });
}

const on = (prefix: string, answer: Answer) => (command: string): Answer => command.startsWith(prefix) ? answer : undefined;
const thrown = new Error(PRINTED);

describe("the Gemini app preflight says what failed without repeating what the device printed", () => {
  it.each<{ readonly label: string; readonly broken: Breakage; readonly says: readonly string[] }>([
    { label: "uname exits with an error", broken: { exec: on("uname", printedWith(3)) }, says: ["macos", "exit code 3"] },
    { label: "uname answers something odd", broken: { exec: on("uname", fakeHcExecResult({ stdout: PRINTED })) }, says: ["macos"] },
    { label: "uname cannot be run", broken: { exec: on("uname", thrown) }, says: ["macos", "call_failed"] },
    { label: "uname answers a single word that is no known system", broken: { exec: on("uname", fakeHcExecResult({ stdout: "someone\n" })) }, says: ["macos", "os_name_unreadable"] },
    { label: "the error carries a code nobody knows", broken: { exec: on("uname", new HerdrRpcError(-32000, PRINTED, { kind: "someone" })) }, says: ["macos", "call_failed"] },
    { label: "the system refuses the call", broken: { exec: on("uname", Object.assign(new Error(PRINTED), { code: "ECONNRESET" })) }, says: ["macos", "ECONNRESET"] },
    { label: "the device refuses the call", broken: { exec: on("uname", new HerdrRpcError(-32000, PRINTED, { kind: "machine_offline" })) }, says: ["macos", "machine_offline"] },
    { label: "HOME lookup fails", broken: { exec: on("printenv", printedWith(4)) }, says: ["HOME", "exit code 4"] },
    { label: "HOME is not absolute", broken: { exec: on("printenv", fakeHcExecResult({ stdout: PRINTED })) }, says: ["HOME", "absolute"] },
    { label: "looking for the app fails", broken: { exec: on("test -d", printedWith(2)) }, says: ["gemini_app", "exit code 2"] },
    {
      label: "looking for the app in the home directory fails",
      broken: { exec: (command) => command === "test -d /Applications/Gemini.app" ? fakeHcExecResult({ code: 1 }) : on("test -d", printedWith(2))(command) },
      says: ["gemini_app", "exit code 2"],
    },
    { label: "the sign-in check fails", broken: { login: () => Promise.reject(thrown) }, says: ["gemini_app", "sign-in", "call_failed"] },
    { label: "no terminal can be opened", broken: { run: thrown }, says: ["accessibility", "call_failed"] },
    { label: "waiting for the terminal fails", broken: { wait: thrown }, says: ["accessibility", "call_failed"] },
    { label: "the terminal does not end, for a reason in free text", broken: { ended: { ended: false, reason: PRINTED, exit_code: null } }, says: ["accessibility", "timed out", "not ended"] },
    { label: "the terminal does not end, for a reason of one unknown word", broken: { ended: { ended: false, reason: "someone", exit_code: null } }, says: ["accessibility", "not ended"] },
    { label: "the terminal does not end in time", broken: { ended: { ended: false, reason: "timeout", exit_code: null } }, says: ["accessibility", "(timeout)"] },
    { label: "the terminal exits with an error and shows why", broken: { ended: { ended: true, reason: "exited", exit_code: 6 }, screen: PRINTED }, says: ["accessibility", "exit code 6"] },
    { label: "the terminal's screen cannot be read", broken: { read: thrown }, says: ["accessibility", "call_failed"] },
    { label: "HOME lookup cannot be run", broken: { exec: on("printenv", thrown) }, says: ["HOME", "call_failed"] },
    { label: "looking for the app cannot be run", broken: { exec: on("test -d", thrown) }, says: ["gemini_app", "call_failed"] },
    { label: "the screen lock check cannot be run", broken: { exec: on("ioreg", thrown) }, says: ["screen_unlocked", "call_failed"] },
    { label: "looking for the helper skill cannot be run", broken: { exec: on("test -f", thrown) }, says: ["gemini-task-worker", "call_failed"] },
    {
      label: "looking for agent-desktop in the home directory cannot be run",
      broken: { exec: (command) => on("which", fakeHcExecResult({ code: 1 }))(command) ?? on("test -x", thrown)(command) },
      says: ["agent-desktop", "call_failed"],
    },
    { label: "the terminal shows broken JSON that the parser would quote", broken: { screen: '{"ok": someone}' }, says: ["accessibility", "JSON"] },
    { label: "the terminal shows something odd", broken: { screen: `{ ${PRINTED} }` }, says: ["accessibility", "JSON"] },
    { label: "the probe terminal cannot be cleaned up", broken: { cleanup: thrown, screen: "{}" }, says: ["accessibility", "cleanup", "kill: call_failed", "remove: call_failed"] },
    { label: "the screen lock check fails", broken: { exec: on("ioreg", printedWith(5)) }, says: ["screen_unlocked", "exit code 5"] },
    { label: "looking for the helper skill fails", broken: { exec: on("test -f", printedWith(2)) }, says: ["gemini-task-worker", "exit code 2"] },
    { label: "looking for agent-desktop fails", broken: { exec: on("which", thrown) }, says: ["agent-desktop", "call_failed"] },
    {
      label: "looking for agent-desktop in the home directory fails",
      broken: { exec: (command) => on("which", fakeHcExecResult({ code: 1 }))(command) ?? on("test -x", printedWith(2))(command) },
      says: ["agent-desktop", "exit code 2"],
    },
  ])("$label", async ({ broken, says }) => {
    const result = await checkerOn(broken).check({ machine: "mac-a" });
    expect(result.ok).toBe(false);
    for (const part of says) expect(result.message).toContain(part);
    expect(JSON.stringify(result)).not.toMatch(PRIVATE);
  });

  it("keeps the warning about an uncleaned probe terminal clean when the check itself passes", async () => {
    const result = await checkerOn({ cleanup: thrown }).check({ machine: "mac-a" });
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).toContain("cleanup warning");
    expect(JSON.stringify(result)).not.toMatch(PRIVATE);
  });
});

describe("installing the helpers", () => {
  const nothingThere = (command: string): Answer => /^(?:which|test -[fx])/u.test(command) ? fakeHcExecResult({ code: 1 }) : undefined;

  it.each<{ readonly label: string; readonly install: Answer; readonly says: readonly string[] }>([
    { label: "commands exit with an error", install: printedWith(128), says: ["git clone", "npm install", "exit code 128"] },
    { label: "commands cannot be run", install: thrown, says: ["git clone", "npm install", "call_failed"] },
    { label: "commands succeed but leave nothing behind", install: fakeHcExecResult({ code: 0 }), says: ["SKILL.md", "agent-desktop"] },
  ])("$label: neither the answer nor the error remembered for the next check repeats it", async ({ install, says }) => {
    const checker = checkerOn({ exec: (command) => /^(?:git|npm)/u.test(command) ? install : nothingThere(command) });
    const answer = await checker.answerInstallConsent({ machine: "mac-a", consent: true });
    expect(answer.failed.map((item) => item.dependency)).toEqual(["gemini-task-worker", "agent-desktop"]);
    const next = await checker.check({ machine: "mac-a" });
    expect(next.message).toContain("prior consented install failed");
    for (const part of says) for (const message of [answer.message, next.message]) expect(message).toContain(part);
    expect(JSON.stringify([answer, next])).not.toMatch(PRIVATE);
  });

  it.each(["uname", "printenv", "test -f"].flatMap((command) => [
    { command, how: "exits with an error", answer: printedWith(2), says: "exit code 2" },
    { command, how: "cannot be run", answer: thrown, says: "call_failed" },
  ]))("$command $how before the install: it is not repeated either", async ({ command, answer: bad, says }) => {
    let broken = true;
    const checker = checkerOn({ exec: (asked) => broken ? on(command, bad)(asked) : nothingThere(asked) });
    const answer = await checker.answerInstallConsent({ machine: "mac-a", consent: true });
    broken = false;
    const next = await checker.check({ machine: "mac-a" });
    for (const message of [answer.message, next.message]) expect(message).toContain(says);
    expect(JSON.stringify([answer, next])).not.toMatch(PRIVATE);
  });
});

describe("starting a role on a Gemini app that fails its checks", () => {
  afterEach(runCleanups);

  const app = (table: string) => `[${table}]\ninvocation = "gemini_app"\nai_program = "gemini_app"\nmodel = "gemini-app-carbon"`;
  const onlyMain = (role: string, fallbacks: readonly string[]) => fallbacks.map((id) => `[roles.${role}.fallbacks.${id}]\nremove = true`).join("\n");

  it.each([
    { label: "a role that writes code", role: "worker", toml: app("roles.worker") },
    { label: "the only candidate", role: "reviewer", toml: `${app("roles.reviewer")}\n${onlyMain("reviewer", ["sonnet_claude_code", "carbon_gemini_app", "neon_agy"])}` },
  ])("$label: the refusal names the missing helper; answer, roster and log stay clean", async ({ role, toml }) => {
    const h = await createSpawnHarness();
    const logged: unknown[] = [];
    const record = (event: string, fields?: Record<string, unknown>): void => { logged.push([event, fields]); };
    const logger: ServerLogger = { ...createNoopLogger(), debug: record, info: record, warn: record, error: record };
    const client = {
      ...h.spawn.client,
      execOnMachine: (params: Parameters<typeof h.spawn.client.execOnMachine>[0]) => {
        const command = params.argv.join(" ");
        if (command === "uname -s") return Promise.resolve(fakeHcExecResult({ stdout: "Darwin\n" }));
        if (/^(?:which agent-desktop|test -x .*agent-desktop)$/u.test(command)) return Promise.resolve(fakeHcExecResult({ code: 1 }));
        if (/^(?:ioreg|agy models|test -f .*gemini-task-worker)/u.test(command)) return Promise.resolve(printedWith(2));
        return params.argv.includes("claude") ? Promise.resolve(fakeHcExecResult({ code: 127 })) : h.spawn.client.execOnMachine(params);
      },
    };
    const config = `[ai_programs.agy]\nmodel_check_command = ["agy", "models"]\n${toml}\n`;
    const { server } = await boot(h, config, { client, dispatch: h.spawn.dispatch }, { logger });
    const { groupId } = await startGroup(server);
    const res = await spawn(server, groupId, { role, machine: REMOTE, name: "app-1366" });
    expectRefused(res, "app is not usable", /missingDependencies: agent-desktop/u);
    for (const part of ["screen_unlocked", "gemini-task-worker", "exit code 2"]) expect(res.text).toContain(part);
    expect(res.text).not.toMatch(PRIVATE);
    expect(JSON.stringify([[...h.core.docs.values()], logged])).not.toMatch(/someone|secret-dir/u);
    expect(logged.length).toBeGreaterThan(0);
  });
});
