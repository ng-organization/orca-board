// 验收测试：样图的存取接进后台。直接建这份服务小文件，不起后台、不开端口，碰不到 Tailscale。
// 库用后台自己的打开办法、真的库文件，配置用后台自己的读法；定时用假的表，不等真的时间。
// 管的标准：没人认的只在启动时清、定时只清到期的；上限和天数照配置；停下时停表。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadServerConfig, type ServerConfig } from "../adapters/config.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PLACED_AT, newArtifactId } from "../adapters/sqlite/artifacts-test-fixture.ts";
import { importByPath } from "../adapters/sqlite/sqlite-migration-parts-test-fixture.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { draftOf, layOutFolder, listDisk, pathsOf, place, readUsage, type ArtifactStoreUnderTest } from "./artifact-store-test-fixture.ts";

const DAY_MS = 86_400_000;
const BODY = "看板首页，390 宽（iPhone）。";

interface PartInstance {
  readonly service: ArtifactStoreUnderTest;
  start(): unknown;
  close(): unknown;
}
interface Part {
  readonly name: string;
  create(deps: unknown): unknown;
}

const hasFunctions = (value: unknown, ...names: readonly string[]): boolean =>
  typeof value === "object" && value !== null && names.every((name) => typeof Reflect.get(value, name) === "function");
const PartModuleSchema = z.object({ part: z.custom<Part>((value) => hasFunctions(value, "create"), "expected a service part") });
const InstanceSchema = z.custom<PartInstance>((value) => hasFunctions(value, "start", "close"), "expected { service, start, close }");

let store: StoragePort | null = null;
let nowMs = 0;

beforeEach(() => {
  nowMs = Date.parse(PLACED_AT);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});

afterEach(() => {
  vi.useRealTimers();
  store?.close();
  store = null;
});

async function createPart(toml: string | null = null): Promise<{ readonly part: Part; readonly instance: PartInstance; readonly config: ServerConfig; readonly rootDir: string }> {
  const { part } = PartModuleSchema.parse({ ...(await importByPath(join(import.meta.dirname, "artifact.part.ts"))) });
  const config = loadServerConfig({ env: { ORCA_HOME: mkdtempSync(join(tmpdir(), "orca-artifact-part-")) }, readFileText: () => toml });
  const now = (): Date => new Date(nowMs);
  store = createSqliteStore({ dbFile: config.paths.dbFile, backupsDir: config.paths.backupsDir, stateDir: config.paths.stateDir, now });
  const instance = InstanceSchema.parse(await part.create({ config, store, logger: createNoopLogger(), now }));
  return { part, instance, config, rootDir: join(config.paths.dataDir, "artifacts") };
}

/** 过了几天：传进去的时间往前走，表也走满一天，定时的那次至少轮到一回。 */
async function passDays(days: number): Promise<void> {
  nowMs += days * DAY_MS;
  await vi.advanceTimersByTimeAsync(DAY_MS);
}

it("服务名是 artifactStore；东西放在数据目录下的 artifacts/", async () => {
  const { part, instance, rootDir } = await createPart();
  await instance.start();

  const { record } = await place(instance.service, draftOf([BODY]));

  expect(part.name).toBe("artifactStore");
  expect(listDisk(rootDir)).toEqual(pathsOf(record));
  await instance.close();
});

it("启动时先清掉没人认的，清完才算启动好、才开始定时；光建好不清", async () => {
  const { instance, rootDir } = await createPart();
  const { record } = await place(instance.service, draftOf([BODY]));
  const orphan = newArtifactId();
  layOutFolder(rootDir, orphan, [BODY]);
  expect(vi.getTimerCount()).toBe(0);

  await instance.start();

  expect(listDisk(rootDir)).toEqual(pathsOf(record));
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await instance.close();
});

it("定时只清到期的，不碰没有记录的目录；停下以后表停了，不再清", async () => {
  const { instance, rootDir } = await createPart();
  await instance.start();
  const old = await place(instance.service, draftOf([BODY], { title: "先放的" }));
  const unrecorded = newArtifactId();
  layOutFolder(rootDir, unrecorded, [BODY]);
  await passDays(20);
  const recent = await place(instance.service, draftOf([BODY], { title: "后放的" }));
  expect(await instance.service.get(old.record.id)).toEqual(old.record);

  await passDays(11);

  await expect.poll(() => listDisk(rootDir)).toEqual([...pathsOf(recent.record), unrecorded, `${unrecorded}/1`].toSorted());
  expect((await instance.service.get(old.record.id))?.cleared?.reason).toBe("expired");

  await instance.close();
  expect(vi.getTimerCount()).toBe(0);
  await passDays(60);
  expect(await instance.service.get(recent.record.id)).toEqual(recent.record);
});

it("总量上限和留几天照配置，不写死", async () => {
  const { instance, rootDir } = await createPart([
    "[artifacts]", "max_image_bytes = 100", "max_html_bytes = 100", "max_request_bytes = 200", "max_total_bytes = 250", "retention_days = 2",
  ].join("\n"));
  await instance.start();
  expect(await readUsage(instance.service)).toEqual({ usedBytes: 0, maxTotalBytes: 250 });
  await place(instance.service, draftOf([BODY]), 200);

  await passDays(3);

  await expect.poll(() => listDisk(rootDir)).toEqual([]);
  await instance.close();
});
