// #223（子工单 223-1）验收测试（真进程）：verify:real 给每个 --instance 一个自己的 herdr-core 会话，--clean 停掉并清掉。
// 入口当黑盒：起 `pnpm run verify:real -- …`，看退出码和输出、装下的服务环境文件、替身 hc 记下的调用、假 systemctl 和替身 hc 的先后、目录里有什么。
// 沙箱：#215 那套（临时 HOME 和全部 XDG 目录、DBUS 指到不存在的地址、假 systemctl/launchctl/loginctl、安全带），另加：
// 替身 hc（照真 herdr-core 在 $XDG_STATE_HOME/herdr-core/$HC_SESSION/ 建会话目录、往里写东西，记下每次调用的参数和环境）；
// PATH 里去掉放着真 hc 的目录；第二条安全带拦下对本机真 herdr-core 状态目录、运行目录的读写；每个 node 进程记下自己拿到的 HC_* 变量。
// 真的 herdr-core 一个都不起。会话名只断言计划写了的性质（非空、不是 default、只含小写字母数字短横线、同实例相同、不同实例不同、跟 session= 一样）。
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createHcSandbox,
  contentsNow,
  envValue,
  hasLineWithAll,
  hcCalls,
  plant,
  printedSessions,
  probeMark,
  processesAfterEntry,
  removeFakeHc,
  seedPrebuiltBoard,
  SESSION_NAME_RE,
  untouched,
  writeFakeHc,
  type HcCall,
  type HcSandbox,
  type OuterEnv,
  type ProcessProbe,
} from "./real-verify.hc-session.acceptance.e2e-helper.ts";
import { entryOutput, readUnit, writeStubServer } from "./real-verify.checks.acceptance.e2e-helper.ts";
import {
  exists,
  listDir,
  managerCalls,
  runEntry,
  startEntry,
  type RunResult,
} from "./real-verify.acceptance.e2e-helper.ts";

const INSTALL = ["service", "install", "--timeout-ms", "500"];
const IS_DARWIN = process.platform === "darwin";
const SERVICE_FILE_RE = IS_DARWIN ? /^io\.orca-board\.s-[0-9a-f]{8}\.plist$/u : /^orca-board-[0-9a-f]{8}\.service$/u;
const HC_WAIT = { timeout: 5_000, interval: 50 };

/** Each case owns and cleans up its own sandbox. */
async function inHcSandbox(outer: OuterEnv | ((root: string) => OuterEnv), fn: (h: HcSandbox) => Promise<void>): Promise<void> {
  const h = await createHcSandbox(outer);
  try {
    await fn(h);
  } finally {
    await h.sb.cleanup();
  }
}

function text(run: RunResult): string {
  return `${run.stdout}\n${run.stderr}`;
}

function isServerCall(call: HcCall, sub: string): boolean {
  return call.args[0] === "server" && call.args[1] === sub;
}

interface ServeObservation {
  readonly output: string;
  /** hc calls made while `serve` ran (at least one `connect`). */
  readonly calls: readonly HcCall[];
  /** Node processes the entry started (null when the entry never loaded). */
  readonly processes: readonly ProcessProbe[] | null;
}

/** `verify:real -- <flags> serve` with the real backend, until the backend has called `hc connect`; then stopped. */
async function serveUntilHcConnects(h: HcSandbox, flags: readonly string[]): Promise<ServeObservation> {
  const callMark = (await hcCalls(h)).length;
  const mark = await probeMark(h);
  const started = await startEntry(h.sb, [...flags, "serve"]);
  try {
    expect(started.port, `serve 没起来：\n${started.output()}`).not.toBeNull();
    await vi.waitFor(async () => {
      const calls = (await hcCalls(h)).slice(callMark);
      expect(calls.some((call) => call.args[0] === "connect"), `后台没调 hc connect：\n${started.output()}`).toBe(true);
    }, HC_WAIT);
  } finally {
    await started.stop();
  }
  return { output: started.output(), calls: (await hcCalls(h)).slice(callMark), processes: await processesAfterEntry(h, mark, await probeMark(h)) };
}

interface CleanObservation {
  readonly run: RunResult;
  /** hc calls made during `--clean`. */
  readonly calls: readonly HcCall[];
  /** systemctl / hc lines logged during `--clean`, in order. */
  readonly order: readonly string[];
  readonly processes: readonly ProcessProbe[] | null;
}

async function cleanInstance(h: HcSandbox, instance: string, extraEnv: Readonly<Record<string, string>> = {}): Promise<CleanObservation> {
  const callMark = (await hcCalls(h)).length;
  const orderMark = (await managerCalls(h.sb)).length;
  const mark = await probeMark(h);
  const run = await runEntry(h.sb, ["--instance", instance, "--clean"], extraEnv);
  return {
    run,
    calls: (await hcCalls(h)).slice(callMark),
    order: (await managerCalls(h.sb)).slice(orderMark),
    processes: await processesAfterEntry(h, mark, await probeMark(h)),
  };
}

/** `service install` for the instance; returns the run, the one printed session and HC_SESSION in the unit/plist environment. */
async function installInstance(h: HcSandbox, instance: string): Promise<{ readonly run: RunResult; readonly printed: readonly string[]; readonly unitSession: string | null }> {
  const run = await runEntry(h.sb, ["--instance", instance, ...INSTALL]);
  const serviceFile = (await listDir(h.sb.serviceDir)).find((name) => SERVICE_FILE_RE.test(name));
  if (serviceFile === undefined) return { run, printed: printedSessions(text(run)), unitSession: null };
  const def = await readUnit(h.sb, join(h.sb.serviceDir, serviceFile));
  const unitSession = IS_DARWIN ? (def.plistEnv["HC_SESSION"] ?? null) : envValue(def.environment, "HC_SESSION");
  return { run, printed: printedSessions(text(run)), unitSession };
}

const OUTER_SESSIONS: ReadonlyArray<{ readonly no: string; readonly label: string; readonly outer: string | undefined }> = [
  { no: "1", label: "不设 HC_SESSION", outer: undefined },
  { no: "2", label: "外面传 HC_SESSION=default（换成本实例会话）", outer: "default" },
  { no: "2", label: "外面传 HC_SESSION=someone-else（换成本实例会话）", outer: "someone-else" },
];

it.each(OUTER_SESSIONS)("#223 $no $label：service install 装下的服务环境、serve 交给 hc 的环境里 HC_SESSION 是同一个本实例会话（非空、不是 default、不是外面的值），开跑输出有 session=<它>；外面传了值时输出说它没用、换成了哪个", async ({ outer }) => {
  await inHcSandbox({ HC_SESSION: outer }, async (h) => {
    const install = await installInstance(h, "hc-one");
    expect(install.printed, `开跑输出里应有且只有一个 session=<会话名>：\n${text(install.run)}`).toHaveLength(1);
    const session = install.printed[0] ?? "";
    expect(session).toMatch(SESSION_NAME_RE);
    expect(session).not.toBe("default");
    expect(session).not.toBe(outer ?? "");
    expect(install.unitSession, "装下的服务环境里的 HC_SESSION").toBe(session);

    const serve = await serveUntilHcConnects(h, ["--instance", "hc-one"]);
    expect(printedSessions(serve.output)).toEqual([session]);
    expect(serve.calls.map((call) => call.HC_SESSION), "serve 起的进程交给 hc 的 HC_SESSION").toEqual(serve.calls.map(() => session));

    const notice = outer === undefined ? null : ["HC_SESSION", outer, session];
    expect({
      install: notice === null || hasLineWithAll(text(install.run), notice),
      serve: notice === null || hasLineWithAll(serve.output, notice),
    }, `外面的 HC_SESSION=${String(outer)} 没用、换成 ${session}，开跑输出里要有一句同时写到 HC_SESSION、外面的值和会话名：\n${text(install.run)}\n${serve.output}`).toEqual({ install: true, serve: true });
    expect(await untouched(h)).toEqual({ seatbelt: [], realHerdrCore: [] });
  });
});

it("#223 4 不同的 --instance 拿到的会话名不同，同一个 --instance 跑两次相同；会话名只含小写字母、数字、短横线", async () => {
  await inHcSandbox({}, async (h) => {
    const stub = await writeStubServer(h.sb);
    const flags = [["--instance", "alpha"], ["--instance", "alpha"], ["--instance", "beta"], []];
    const runs = await Promise.all(flags.map((f) => runEntry(h.sb, [...f, "serve"], { ORCA_SERVER_ENTRY: stub.path })));
    const printed = runs.map((run) => printedSessions(entryOutput(run)));
    expect(printed.map((names) => names.length), runs.map(text).join("\n----\n")).toEqual([1, 1, 1, 1]);
    const [alpha, alphaAgain, beta, unnamed] = printed.map((names) => names[0] ?? "");
    expect({
      alphaTwiceSame: alpha === alphaAgain,
      alphaBetaDiffer: alpha !== beta,
      alphaUnnamedDiffer: alpha !== unnamed,
      betaUnnamedDiffer: beta !== unnamed,
      invalid: [alpha, beta, unnamed].filter((name) => !SESSION_NAME_RE.test(name ?? "")),
    }, JSON.stringify({ alpha, alphaAgain, beta, unnamed })).toEqual({
      alphaTwiceSame: true,
      alphaBetaDiffer: true,
      alphaUnnamedDiffer: true,
      betaUnnamedDiffer: true,
      invalid: [],
    });
  });
});

const OUTER_SESSION_FILES = { "core.log": "owner core log\n", "keep/state.json": "{\"keep\":true}\n" };

it("#223 3 5 6 外面不设 HC_SESSION、带着指向 default socket 的 HC_SOCKET 和 HC_TERMINAL_SOCKET：先 serve（替身 hc 建出本实例会话目录）再 --clean", async () => {
  const defaultSocket = (root: string): OuterEnv => {
    const socket = join(root, "run", "herdr-core", "default.sock");
    return { HC_SOCKET: socket, HC_TERMINAL_SOCKET: socket };
  };
  await inHcSandbox(defaultSocket, async (h) => {
    const outerHerdr = join(h.sb.xdgState, "herdr-core");
    await plant(join(outerHerdr, "default"), OUTER_SESSION_FILES);
    await plant(join(outerHerdr, "someone-else"), OUTER_SESSION_FILES);
    await plant(join(h.sb.verifyRoot, "keep-me"), { "keep.txt": "keep" });

    await seedPrebuiltBoard(h, "hc-two");
    const serve = await serveUntilHcConnects(h, ["--instance", "hc-two"]);
    expect(printedSessions(serve.output), serve.output).toHaveLength(1);
    const session = printedSessions(serve.output)[0] ?? "";
    expect(session).toMatch(SESSION_NAME_RE);
    expect(session).not.toBe("default");
    const connect = serve.calls.find((call) => call.args[0] === "connect");
    const sessionDir = join(connect?.XDG_STATE_HOME ?? h.sb.xdgState, "herdr-core", session);
    expect(await exists(sessionDir), `替身 hc 没在验证环境的 XDG_STATE_HOME 下建出本实例会话目录 ${sessionDir}`).toBe(true);
    await installInstance(h, "hc-two");

    const clean = await cleanInstance(h, "hc-two");
    expect(clean.run.code, text(clean.run)).toBe(0);
    expectCleanStoppedOwnSession(clean, session);
    expectNoRedirectingSocket([...serve.calls, ...clean.calls], [serve.processes, clean.processes]);

    expect({
      sessionDirGone: !(await exists(sessionDir)),
      outerDefault: await contentsNow(join(outerHerdr, "default"), OUTER_SESSION_FILES),
      outerSomeoneElse: await contentsNow(join(outerHerdr, "someone-else"), OUTER_SESSION_FILES),
      otherInstance: await contentsNow(join(h.sb.verifyRoot, "keep-me"), { "keep.txt": "keep" }),
    }, "#223 6").toEqual({
      sessionDirGone: true,
      outerDefault: OUTER_SESSION_FILES,
      outerSomeoneElse: OUTER_SESSION_FILES,
      otherInstance: { "keep.txt": "keep" },
    });
    expect(await untouched(h)).toEqual({ seatbelt: [], realHerdrCore: [] });
  });
});

/** #223 5: one `hc server stop` for this instance's session, after the service's disable/bootout; no probing/starting call, none for another session. */
function expectCleanStoppedOwnSession(clean: CleanObservation, session: string): void {
  const disableAt = clean.order.findIndex((line) =>
    IS_DARWIN ? /^launchctl bootout \S+\/io\.orca-board\.s-[0-9a-f]{8}\b/u.test(line) : /^systemctl .*\bdisable\b/u.test(line),
  );
  const stopAt = clean.order.findIndex((line) => /^hc server stop\b/u.test(line));
  expect({
    stopSessions: clean.calls.filter((call) => isServerCall(call, "stop")).map((call) => call.HC_SESSION),
    stopAfterDisable: disableAt >= 0 && stopAt > disableAt,
    statusStartRestart: clean.calls.filter((call) => ["status", "start", "restart"].some((sub) => isServerCall(call, sub))),
    wrongSessionOrSocket: clean.calls.filter((call) => call.HC_SESSION === null || call.HC_SESSION.trim() === "" || call.HC_SESSION === "default" || call.HC_SOCKET !== null),
  }, `#223 5 --clean 时 systemctl 和 hc 的先后：\n${clean.order.join("\n")}\n${text(clean.run)}`).toEqual({
    stopSessions: [session],
    stopAfterDisable: true,
    statusStartRestart: [],
    wrongSessionOrSocket: [],
  });
}

/** #223 3: neither the processes the entry starts (orca and below) nor any hc call got HC_SOCKET or HC_TERMINAL_SOCKET. */
function expectNoRedirectingSocket(calls: readonly HcCall[], runs: ReadonlyArray<readonly ProcessProbe[] | null>): void {
  const leaked = (env: { readonly HC_SOCKET: string | null; readonly HC_TERMINAL_SOCKET: string | null }): boolean =>
    env.HC_SOCKET !== null || env.HC_TERMINAL_SOCKET !== null;
  expect({
    entryStartedSomething: runs.map((processes) => processes !== null && processes.length > 0),
    processesWithSocket: runs.flatMap((processes) => (processes ?? []).filter(leaked)),
    hcCallsWithSocket: calls.filter(leaked),
  }, "#223 3").toEqual({
    entryStartedSomething: runs.map(() => true),
    processesWithSocket: [],
    hcCallsWithSocket: [],
  });
}

it("#223 7 替身 hc 的 server stop 退出码非 0：--clean 退出码非 0，实例目录还在，stderr 有会话名", async () => {
  await inHcSandbox({}, async (h) => {
    const install = await installInstance(h, "hc-three");
    expect(install.printed, text(install.run)).toHaveLength(1);
    const session = install.printed[0] ?? "";
    expect(session).toMatch(SESSION_NAME_RE);
    const dir = join(h.sb.verifyRoot, "hc-three");
    if (IS_DARWIN) await plant(dir, { "state/instance.txt": "keep" });
    expect(await exists(dir)).toBe(true);

    await writeFakeHc(h, 3);
    const clean = await cleanInstance(h, "hc-three");
    expect({
      timedOut: clean.run.timedOut,
      exitedNonZero: clean.run.code !== null && clean.run.code !== 0,
      hcStopCalls: clean.calls.filter((call) => isServerCall(call, "stop")).length,
      instanceDirStillThere: await exists(dir),
      stderrNamesSession: clean.run.stderr.includes(session),
    }, text(clean.run)).toEqual({
      timedOut: false,
      exitedNonZero: true,
      hcStopCalls: 1,
      instanceDirStillThere: true,
      stderrNamesSession: true,
    });
    expect(await untouched(h)).toEqual({ seatbelt: [], realHerdrCore: [] });
  });
});

it("#223 7 找不到 hc（ORCA_HC_BIN 指向不存在的文件、PATH 上也没有）：--clean 照样卸服务、删实例目录，退出码 0，stderr 说跳过了停 herdr-core", async () => {
  await inHcSandbox({}, async (h) => {
    const install = await installInstance(h, "hc-four");
    const serviceFile = (await listDir(h.sb.serviceDir)).find((name) => SERVICE_FILE_RE.test(name)) ?? "";
    expect(serviceFile, `装服务这一步没装上：\n${text(install.run)}`).toMatch(SERVICE_FILE_RE);
    const dir = join(h.sb.verifyRoot, "hc-four");
    if (IS_DARWIN) await plant(dir, { "state/instance.txt": "remove" });
    expect(await exists(dir)).toBe(true);

    await removeFakeHc(h);
    const clean = await cleanInstance(h, "hc-four", { ORCA_HC_BIN: join(h.sb.root, "no-such-hc") });
    const label = serviceFile.replace(/\.plist$/u, "");
    expect({
      timedOut: clean.run.timedOut,
      code: clean.run.code,
      disabled: clean.order.some((line) =>
        IS_DARWIN ? /^launchctl bootout \S+\//u.test(line) && line.includes(`/${label}`) : /^systemctl .*\bdisable\b/u.test(line) && line.includes(serviceFile),
      ),
      unitFiles: await listDir(h.sb.serviceDir),
      instanceDirGone: !(await exists(dir)),
      saysSkipped: clean.run.stderr.split("\n").some((line) => /skip|跳过/iu.test(line) && /\bhc\b|herdr/iu.test(line)),
    }, `${clean.order.join("\n")}\n${text(clean.run)}`).toEqual({
      timedOut: false,
      code: 0,
      disabled: true,
      unitFiles: [],
      instanceDirGone: true,
      saysSkipped: true,
    });
    expect(await untouched(h)).toEqual({ seatbelt: [], realHerdrCore: [] });
  });
});
