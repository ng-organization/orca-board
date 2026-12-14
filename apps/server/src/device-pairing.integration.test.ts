// #575 验收预写（#428-1 后台：设备配对），第 1、2、5（接口那一半）、7 条。
// 只看外面看得到的：HTTP 返回的状态码、错误码、内容，拿换到的设备凭证去调别的接口，翻库文件看凭证原文在不在。
// 后台、时钟、调用的写法见 device-pairing-test-fixture.ts。
import { formatPairingShortCode, parseJson, sha256Hex } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  CROCKFORD_8,
  EXCHANGE_GAP_MS,
  PAIRING_TTL_MS,
  api,
  bootServer,
  byCode,
  byShortCode,
  createClock,
  createPairing,
  createPairingOk,
  exchangeOk,
  issueHookToken,
  issueRoleToken,
  otherOneTimeCode,
  readDatabaseBytes,
  runPairingCleanups,
  statusAndCode,
} from "./device-pairing-test-fixture.ts";

afterEach(runPairingCleanups);

it("第 1 条：交办人凭证调 pairing.create 拿到一次性码、8 位短码、180 秒后的过期时间；已配对设备的凭证也能发起", async () => {
  const clock = createClock();
  const server = await bootServer(clock);

  const created = await createPairingOk(server);
  expect(created.code.length).toBeGreaterThan(0);
  expect(created.shortCode).toMatch(CROCKFORD_8);
  expect(created.ttlSeconds).toBe(180);
  expect(created.expiresAt).toBe(clock.offsetIso(PAIRING_TTL_MS));

  const device = await exchangeOk(server, clock, byCode(created.code));
  const fromDevice = await createPairingOk(server, device.token);
  expect(fromDevice.shortCode).toMatch(CROCKFORD_8);
  expect(fromDevice.expiresAt).toBe(clock.offsetIso(EXCHANGE_GAP_MS + PAIRING_TTL_MS));
});

it("第 1 条：不带凭证、带 AI 角色凭证（role、hook）、带作废（过期、从没发过）的凭证调 pairing.create 都被拒", async () => {
  const clock = createClock();
  const server = await bootServer(clock);

  expect(statusAndCode(await createPairing(server, undefined))).toEqual({ status: 401, code: "UNAUTHORIZED" });
  expect(statusAndCode(await createPairing(server, issueRoleToken(server)))).toEqual({ status: 403, code: "FORBIDDEN" });
  expect(statusAndCode(await createPairing(server, issueHookToken(server)))).toEqual({ status: 403, code: "FORBIDDEN" });
  expect(statusAndCode(await createPairing(server, `orca_${"0".repeat(43)}`))).toEqual({ status: 401, code: "UNAUTHORIZED" });

  const shortLivedOwner = server.authService.issueCredential({ kind: "owner" }, 60).token;
  expect((await createPairing(server, shortLivedOwner)).status).toBe(200);
  clock.advance(61_000);
  expect(statusAndCode(await createPairing(server, shortLivedOwner))).toEqual({ status: 401, code: "UNAUTHORIZED" });
});

it("第 2 条：一次性码换到不过期的设备凭证（dev: 编号），拿它调看板快照（GET /agents）成功", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const created = await createPairingOk(server);

  const device = await exchangeOk(server, clock, byCode(created.code));
  expect(device.tokenType).toBe("Bearer");
  expect(device.expiresAt).toBeNull();
  expect(device.identity).toEqual({ kind: "owner" });
  expect(device.device.id.startsWith("dev:")).toBe(true);
  expect(device.token).not.toBe(server.ownerToken);

  const snapshot = await api(server, "GET", "/agents", { token: device.token });
  expect(snapshot.status, snapshot.text).toBe(200);
  expect(parseJson(snapshot.text, z.looseObject({ projects: z.array(z.unknown()) })).projects).toEqual([]);
});

it("第 2 条：短码用小写、带短横线的写法（abcd-efgh）也能换到设备凭证，凭证能用", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const created = await createPairingOk(server);
  const typed = formatPairingShortCode(created.shortCode).toLowerCase();
  expect(typed).toMatch(/^[0-9a-z]{4}-[0-9a-z]{4}$/u);

  const device = await exchangeOk(server, clock, byShortCode(typed));
  expect(device.expiresAt).toBeNull();
  const snapshot = await api(server, "GET", "/agents", { token: device.token });
  expect(snapshot.status, snapshot.text).toBe(200);
});

it("第 2 条：库里找不到设备凭证原文，只有它的哈希", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const first = await exchangeOk(server, clock, byCode((await createPairingOk(server)).code));
  const second = await exchangeOk(server, clock, byShortCode((await createPairingOk(server)).shortCode));

  const dbBytes = readDatabaseBytes(server);
  for (const token of [first.token, second.token]) {
    expect(dbBytes.includes(token)).toBe(false);
    expect(dbBytes.includes(sha256Hex(token))).toBe(true);
  }
});

it("第 5 条：旧的 /auth/one-time-code、/auth/exchange 不再存在（404）", async () => {
  const clock = createClock();
  const server = await bootServer(clock);

  const oldCreate = await api(server, "POST", "/auth/one-time-code", { token: server.ownerToken });
  expect(oldCreate.status, oldCreate.text).toBe(404);
  const oldExchange = await api(server, "POST", "/auth/exchange", {
    token: server.ownerToken,
    body: { code: otherOneTimeCode(7) },
  });
  expect(oldExchange.status, oldExchange.text).toBe(404);
});

it("第 7 条：设备凭证能就地回答问题（questions.answer）；交办人凭证文件那份照旧不能答", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const device = await exchangeOk(server, clock, byCode((await createPairingOk(server)).code));

  const registered = await api(server, "POST", "/questions", {
    token: issueRoleToken(server),
    body: {
      source: "cli", kind: "ask_user",
      askUser: { items: [{ question: "Proceed with deploy?", multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }] }] },
    },
  });
  expect(registered.status, registered.text).toBe(200);
  const questionId = parseJson(registered.text, z.looseObject({ question: z.looseObject({ id: z.string() }) })).question.id;

  const listed = await api(server, "GET", "/questions", { token: device.token });
  expect(listed.status, listed.text).toBe(200);
  const listedIds = parseJson(listed.text, z.looseObject({ questions: z.array(z.looseObject({ id: z.string() })) })).questions.map((q) => q.id);
  expect(listedIds).toContain(questionId);

  const answerPath = `/questions/${encodeURIComponent(questionId)}/answer`;
  const answer = { answer: { kind: "ask_user", answers: [{ question: "Proceed with deploy?", selectedLabels: ["Yes"] }] } };
  const fromCliFile = await api(server, "POST", answerPath, { token: server.ownerToken, body: answer });
  expect(statusAndCode(fromCliFile)).toEqual({ status: 403, code: "BOARD_DEVICE_CREDENTIAL_REQUIRED" });

  const fromDevice = await api(server, "POST", answerPath, { token: device.token, body: answer });
  expect(fromDevice.status, fromDevice.text).toBe(200);
});
