// #1388 看板问项目归属时不等 git：问不到先给「正在识别」，问到了再通知。这里看排队、收摊和出错；从外面看的在 testing/server-opening.*。
import {
  LOCAL_MACHINE_CODE, MachineCodeSchema, OTHER_PROJECT_SUMMARY, RESOLVING_PROJECT_SUMMARY, deriveLocalProjectId,
  type MachineCode, type ProjectSummary,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { makeTempDir, settle, stopScenes } from "./board-queue-lag-test-fixture.ts";
import { createBoardProjectResolver } from "./board-project-resolver.ts";

const M2 = MachineCodeSchema.parse("m2");
const M3 = MachineCodeSchema.parse("m3");

afterEach(stopScenes);

const repoAt = (machineCode: MachineCode, cwd: string): ProjectSummary =>
  ({ kind: "local", id: deriveLocalProjectId(machineCode, cwd), machineCode, name: "repo" });
const inputFor = (machineCode: MachineCode, cwd: string, machineConnected = true) =>
  ({ machineCode, cwd, machineConnected, hcMachineName: machineCode === LOCAL_MACHINE_CODE ? null : machineCode });

/** 底下那个识别器：每个目录问了就挂着，由测试决定什么时候答、答什么。 */
function setup(stateDir = makeTempDir()) {
  const asked = new Map<string, PromiseWithResolvers<ProjectSummary>>();
  const resolveProject = vi.fn<ProjectResolverPort["resolveProject"]>(({ cwd }) => {
    const answer = Promise.withResolvers<ProjectSummary>();
    asked.set(cwd, answer);
    return answer.promise;
  });
  const logger = { ...createNoopLogger(), warn: vi.fn() };
  const resolver = createBoardProjectResolver(
    { resolveProject, lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined }, { stateDir, logger },
  );
  const told: [string, string][] = [];
  resolver.onProjectResolved?.(({ cwd, project }) => { told.push([cwd, project.kind]); });
  const folders = () => [...asked.keys()];
  return { stateDir, asked, folders, resolveProject, logger, resolver, told };
}

it("远端一次只问一个目录，本机最多同时 8 个，一台不答不挡另一台；同一个目录只问一次", async () => {
  const { resolver, asked, folders, resolveProject, told } = setup();
  const local = [...Array(10).keys()].map((n) => `/local/${String(n)}`);
  const inputs = [
    ...["/a", "/b"].map((cwd) => inputFor(M2, cwd)), inputFor(M3, "/c"), ...local.map((cwd) => inputFor(LOCAL_MACHINE_CODE, cwd)),
  ];
  const places = await Promise.all([...inputs, ...inputs].map((input) => resolver.resolveProject(input)));
  expect(new Set(places)).toEqual(new Set([RESOLVING_PROJECT_SUMMARY]));
  expect(folders()).toEqual(["/a", "/c", ...local.slice(0, 8)]);
  asked.get("/a")?.resolve(repoAt(M2, "/a"));
  await settle();
  expect(folders()).toContain("/b");
  expect(resolveProject).toHaveBeenCalledTimes(11);
  expect(told).toEqual([["/a", "local"]]);
});

it("当场就答得出来的直接给，不先放「正在识别」，也不再通知", async () => {
  const { resolver, resolveProject, told } = setup();
  resolveProject.mockResolvedValue(repoAt(M2, "/a"));
  expect(await resolver.resolveProject(inputFor(M2, "/a"))).toEqual(repoAt(M2, "/a"));
  await settle();
  expect(told).toEqual([]);
});

it("排着队时目录关掉了就不问；停下以后排着的全丢，在问的答回来也不存、不通知", async () => {
  const { stateDir, resolver, asked, folders, told } = setup();
  const closed = new Set<string>();
  resolver.setRetryActiveChecker?.((...[, cwd]) => !closed.has(cwd));
  for (const cwd of ["/a", "/b", "/c", "/d"]) await resolver.resolveProject(inputFor(M2, cwd));
  closed.add("/b");
  asked.get("/a")?.resolve(OTHER_PROJECT_SUMMARY);
  await settle();
  expect(folders()).toEqual(["/a", "/c"]);
  resolver.dispose?.();
  asked.get("/c")?.resolve(OTHER_PROJECT_SUMMARY);
  await settle();
  await resolver.resolveProject(inputFor(M2, "/e"));
  expect(folders()).toEqual(["/a", "/c"]);
  expect(told).toEqual([["/a", "other"]]);
  const next = setup(stateDir);
  expect(await next.resolver.resolveProject(inputFor(M2, "/a"))).toEqual(OTHER_PROJECT_SUMMARY);
  expect(await next.resolver.resolveProject(inputFor(M2, "/c"))).toEqual(RESOLVING_PROJECT_SUMMARY);
});

it("存着「不是 git 仓库」的，这次没问出来就留在原处；机器没连上时给的「其他」不存", async () => {
  const first = setup();
  first.resolveProject.mockResolvedValue(OTHER_PROJECT_SUMMARY);
  await first.resolver.resolveProject(inputFor(M2, "/plain"));
  await first.resolver.resolveProject(inputFor(M2, "/offline", false));
  const { resolver, asked, told } = setup(first.stateDir);
  expect(await resolver.resolveProject(inputFor(M2, "/plain"))).toEqual(OTHER_PROJECT_SUMMARY);
  asked.get("/plain")?.resolve(RESOLVING_PROJECT_SUMMARY);
  await settle();
  expect(told).toEqual([]);
  expect(await resolver.resolveProject(inputFor(M2, "/offline"))).toEqual(RESOLVING_PROJECT_SUMMARY);
});

it("识别出错：看板还在等就把错给它；已经不等了就记日志，排在后面的照样问", async () => {
  const { resolver, asked, folders, resolveProject, logger } = setup();
  resolveProject.mockRejectedValueOnce(new Error("broken"));
  await expect(resolver.resolveProject(inputFor(M2, "/a"))).rejects.toThrow("broken");
  await resolver.resolveProject(inputFor(M2, "/b"));
  await resolver.resolveProject(inputFor(M2, "/c"));
  expect(logger.warn).not.toHaveBeenCalled();
  asked.get("/b")?.reject(new TypeError("broken"));
  await settle();
  expect(logger.warn).toHaveBeenCalledExactlyOnceWith("board_project_lookup_failed", { machineCode: M2, reason: "TypeError" });
  expect(folders()).toEqual(["/b", "/c"]);
});

it("git 没问出结果时给的「其他」先照样列，但不当成「不是 git 仓库」存盘", async () => {
  const stateDir = makeTempDir();
  const unsure: ProjectResolverPort = {
    resolveProject: () => Promise.resolve(OTHER_PROJECT_SUMMARY),
    lookupUnresolvedReason: () => "remote_git_cwd_missing",
    lookupRemoteRepo: () => Promise.resolve(null),
    clearCache: () => undefined,
  };
  const first = createBoardProjectResolver(unsure, { stateDir, logger: createNoopLogger() });
  expect(await first.resolveProject(inputFor(M2, "/broken"))).toEqual(OTHER_PROJECT_SUMMARY);
  expect(first.lookupUnresolvedReason?.(M2, "/broken")).toBe("remote_git_cwd_missing");
  const { resolver } = setup(stateDir);
  expect(await resolver.resolveProject(inputFor(M2, "/broken"))).toEqual(RESOLVING_PROJECT_SUMMARY);
});
