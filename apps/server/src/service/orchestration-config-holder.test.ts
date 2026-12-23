// 「当前编排配置」持有者的单测。对应工单标准 8、9、10，以及取当前、换成后通知、内容没变不通知。
//
// 约定的模块与签名（工人照此实现）：apps/server/src/service/orchestration-config-holder.ts
//   export type LiveOrchestrationTables = Pick<LoadedOrchestrationConfig, "version" | "roles" | "aiPrograms" | "workflow" | "accountBindings">;
//   export interface OrchestrationConfigHolder {
//     current(): LiveOrchestrationTables;                       // 同步取当前这一份；没换过就一直是同一个对象
//     reload(): Promise<LiveOrchestrationTables>;               // 重新读一次，返回读完以后生效的那份
//     subscribe(listener: (next: LiveOrchestrationTables) => void): () => void;   // 返回值用来退订
//   }
//   export function createOrchestrationConfigHolder(options: {
//     readonly initial: LoadedOrchestrationConfig;              // 启动时已经读好的那份，创建时不再读
//     readonly load: () => Promise<LoadedOrchestrationConfig>;  // 读文件并校验；后台启动时传 loadServerOrchestrationConfig
//   }): OrchestrationConfigHolder;
// - load 失败时 reload 用原来那个错误 reject，当前配置不动，也不通知；之后再 reload 照常。
// - reload 一个一个来：前一次没结束，后一次先不开始读；每次 reload 都要在它被调用之后真的读一次，不能搭前一次的车。
//   这样最后读到的就是最新的文件内容，不用比较谁先开始。
// - 内容变没变看 version；通知发出时 current() 已经是新的。
// - 后台接线时，load 要带上当时的 localCoreId（启动后才知道），这样重新读跟启动时的校验一样严。
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ORCHESTRATION_OVERRIDE_FILE_NAME, OrchestrationConfigError, loadOrchestrationConfig, type LoadedOrchestrationConfig,
} from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { loadServerConfig } from "../adapters/config.ts";
import { loadServerOrchestrationConfig } from "../server-bootstrap.ts";
import {
  LIVE_PROJECT, NEW_TOML, OLD_LAUNCH, OLD_TOML, OWNER, createGate, loadLiveConfig, makeLiveTempDir, runLiveConfigCleanups, setupLiveWorkGroups,
} from "../testing/live-orchestration-config-test-fixture.ts";
import { createOrchestrationConfigHolder } from "./orchestration-config-holder.ts";

afterEach(runLiveConfigCleanups);

/** 临时目录里的真 orchestration.toml，用后台启动时那个加载函数读。 */
async function setupFileHolder() {
  const root = makeLiveTempDir();
  const env = { HOME: root };
  const config = loadServerConfig({ homeDir: root, env });
  const file = join(dirname(config.paths.configFile), ORCHESTRATION_OVERRIDE_FILE_NAME);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, OLD_TOML, "utf8");
  const load = () => loadServerOrchestrationConfig(config, { configOptions: { env, homeDir: root } });
  const initial = await load();
  const holder = createOrchestrationConfigHolder({ initial, load });
  const notified: string[] = [];
  const unsubscribe = holder.subscribe((next) => { notified.push(`${next.version}/${holder.current().version}`); });
  return { holder, initial, notified, unsubscribe, write: (toml: string) => { writeFileSync(file, toml, "utf8"); }, remove: () => { rmSync(file); } };
}

describe("取当前、重新读、通知", () => {
  it("重新读到新内容：取到的四张表和版本号都是新的，每个订阅的人收到一次通知，退订后不再收", async () => {
    const h = await setupFileHolder();
    const expected = await loadOrchestrationConfig({ localOverrideToml: NEW_TOML });
    h.write(NEW_TOML);
    const { version, roles, aiPrograms, workflow, accountBindings } = expected;
    expect(await h.holder.reload()).toMatchObject({ version, roles, aiPrograms, workflow, accountBindings });
    expect(h.holder.current()).toMatchObject({ version, roles, aiPrograms, workflow, accountBindings });
    expect(h.notified).toEqual([`${version}/${version}`]);

    h.unsubscribe();
    h.write(OLD_TOML);
    await h.holder.reload();
    expect(h.holder.current().version).toBe(h.initial.version);
    expect(h.notified).toHaveLength(1);
  });

  it("文件只多了注释和空行、内容没变时不通知", async () => {
    const h = await setupFileHolder();
    h.write(`# comment only\n\n${OLD_TOML}\n`);
    await h.holder.reload();
    expect(h.holder.current().version).toBe(h.initial.version);
    expect(h.notified).toEqual([]);
  });

  it("标准 10：没有人要求重新读时，一次都不读，文件变了也还是启动时那份", async () => {
    const live = await loadLiveConfig();
    let reads = 0;
    const holder = createOrchestrationConfigHolder({ initial: live.initial, load: () => { reads += 1; return Promise.resolve(live.next); } });
    expect(holder.current()).toBe(holder.current());
    expect(holder.current().version).toBe(live.initial.version);
    expect(reads).toBe(0);
  });
});

const anyText: unknown = expect.stringMatching(/\S/u);
const BROKEN_CONFIGS = [
  { name: "写错语法", toml: `${NEW_TOML}\n[roles.worker\n`, issue: { line: `${NEW_TOML}\n`.split("\n").length, message: anyText } },
  { name: "不认识的段", toml: `${NEW_TOML}\n[rolez.worker]\nmodel = "x"\n`, issue: { path: "rolez", message: 'Unknown top-level section "rolez"' } },
  { name: "角色里不认识的项", toml: `${NEW_TOML}\n[roles.reviewer]\nmodle = "claude-opus-5-5"\n`, issue: { path: "roles.reviewer.modle" } },
  { name: "引用了没有的 AI 程序", toml: `${NEW_TOML}\n[roles.reviewer]\nai_program = "missing_ai"\n`, issue: { path: "roles.reviewer.ai_program" } },
  {
    name: "模型低于角色的最低档位", toml: `${NEW_TOML}\n[roles.reviewer]\nmodel = "claude-haiku-5-5"\n`,
    issue: { path: "roles.reviewer.model", message: 'role "reviewer" model "claude-haiku-5-5" is tier "light", below min_model_tier = "medium"' },
  },
] as const;

describe("标准 8：新配置不合格", () => {
  it.each(BROKEN_CONFIGS)("$name：交还原来的错误并说出是哪一项，当前配置和版本号不变、不通知，改好以后能再读", async ({ toml, issue }) => {
    const h = await setupFileHolder();
    const before = h.holder.current();
    h.write(toml);
    const failure: unknown = await h.holder.reload().then(() => null, (err: unknown) => err);
    expect(failure).toBeInstanceOf(OrchestrationConfigError);
    expect(failure).toMatchObject({ issues: [expect.objectContaining(issue)] });
    expect(h.holder.current()).toBe(before);
    expect(h.notified).toEqual([]);

    h.write(NEW_TOML);
    await h.holder.reload();
    expect(h.holder.current().version).not.toBe(before.version);
    expect(h.notified).toHaveLength(1);
  });

  it("重新读失败以后，工作组服务照旧能用原来那份起负责人", async () => {
    const live = await loadLiveConfig();
    const holder = createOrchestrationConfigHolder({
      initial: live.initial, load: () => loadOrchestrationConfig({ localOverrideToml: `${NEW_TOML}\n[rolez]\n` }),
    });
    const env = await setupLiveWorkGroups({ ...live, get current() { return { ...live.initial, ...holder.current() }; } });
    await expect(holder.reload()).rejects.toBeInstanceOf(OrchestrationConfigError);
    const started = await env.service.startWorkGroup(OWNER, { projectId: LIVE_PROJECT, issueNumber: 1272 });
    expect(started).toMatchObject({ ok: true, output: { configVersion: live.initial.version } });
    expect(env.launches("lead")).toEqual([OLD_LAUNCH]);
  });

  it("文件被删掉：换成只用默认表的那份，跟启动时没有这个文件一样", async () => {
    const h = await setupFileHolder();
    const defaults = await loadOrchestrationConfig();
    h.remove();
    await h.holder.reload();
    expect(h.holder.current().version).toBe(defaults.version);
    expect(h.holder.current().roles).toEqual(defaults.roles);
    expect(h.notified).toEqual([`${defaults.version}/${defaults.version}`]);
  });
});

/** 让已经能往下走的 promise 全部走完；这里没有真的读写，所以走完一圈事件循环就稳定了。 */
const settle = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/** 假文件：第 n 次读要等 gates[n] 打开才读完。readAt 决定内容是开始时读到的，还是最后一刻读到的。 */
async function setupInterleaved(readAt: "start" | "end") {
  const [initial, first, latest] = await Promise.all(
    ["gemini-helium-low", "gemini-4-neon-high", "claude-opus-5-5"].map((model) =>
      loadOrchestrationConfig({ localOverrideToml: `[roles.worker]\nmodel = "${model}"\n` })),
  );
  if (initial === undefined || first === undefined || latest === undefined) throw new Error("missing test config");
  const file: { content: LoadedOrchestrationConfig | Error } = { content: initial };
  const gates = [createGate(), createGate(), createGate()];
  let reads = 0;
  const load = async (): Promise<LoadedOrchestrationConfig> => {
    const atStart = file.content;
    const gate = gates[reads];
    reads += 1;
    await gate?.promise;
    const content = readAt === "start" ? atStart : file.content;
    if (content instanceof Error) throw content;
    return content;
  };
  const holder = createOrchestrationConfigHolder({ initial, load });
  const finish = async (index: number): Promise<void> => { gates[index]?.open(); await settle(); };
  return { holder, file, first, latest, finish };
}

describe("标准 9：几次重新读交错", () => {
  it("先开始的那次读到旧内容、又后读完：最后生效的仍是最新的文件内容", async () => {
    const h = await setupInterleaved("start");
    h.file.content = h.first;
    const early = h.holder.reload();
    await settle();
    h.file.content = h.latest;
    const late = h.holder.reload();
    await h.finish(1);
    await h.finish(0);
    await Promise.all([early, late]);
    expect(h.holder.current().version).toBe(h.latest.version);
    expect((await late).version).toBe(h.latest.version);
  });

  it("先开始的那次最后才读到内容，读到的是更新的：不会因为它先开始就被丢掉", async () => {
    const h = await setupInterleaved("end");
    h.file.content = h.first;
    const early = h.holder.reload();
    const late = h.holder.reload();
    await h.finish(1);
    h.file.content = h.latest;
    await h.finish(0);
    await Promise.all([early, late]);
    expect(h.holder.current().version).toBe(h.latest.version);
  });

  it("先开始的那次校验没过、又后读完：错误只交还给它，后一次的新内容照样生效", async () => {
    const h = await setupInterleaved("start");
    const broken = new OrchestrationConfigError([{ source: "orchestration.toml", line: 1, path: "roles", message: "broken", hint: "fix" }]);
    h.file.content = broken;
    const early = h.holder.reload().then(() => null, (err: unknown) => err);
    await settle();
    h.file.content = h.latest;
    const late = h.holder.reload();
    await h.finish(1);
    await h.finish(0);
    expect(await early).toBe(broken);
    expect((await late).version).toBe(h.latest.version);
    expect(h.holder.current().version).toBe(h.latest.version);
  });
});
