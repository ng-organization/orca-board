// #575 验收预写（#428-1 后台：设备配对），第 3、4 条：配对码什么时候失效、换码限速。
// 只看外面看得到的：不带凭证调 `pairing.exchange` 回的状态码和错误码。
// 时间用可控时钟：有效期和每秒 1 次的限速都按 startServer 的 `now` 算，测试拨钟，不真等。见 device-pairing-test-fixture.ts。
import { afterEach, expect, it } from "vitest";
import {
  EXCHANGE_GAP_MS,
  INVALID_CODE,
  PAIRING_TTL_MS,
  bootServer,
  byCode,
  byShortCode,
  createClock,
  createPairingOk,
  exchangeAfterGap,
  exchangeNow,
  exchangeOk,
  otherOneTimeCode,
  otherShortCode,
  runPairingCleanups,
  statusAndCode,
} from "./device-pairing-test-fixture.ts";

afterEach(runPairingCleanups);

const RATE_LIMITED = { status: 429, code: "RATE_LIMITED" } as const;

it("第 3 条：一次配对只能换一次——用一次性码换过之后，一次性码和短码都失效", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const created = await createPairingOk(server);

  expect((await exchangeOk(server, clock, byCode(created.code))).expiresAt).toBeNull();
  expect(statusAndCode(await exchangeAfterGap(server, clock, byCode(created.code)))).toEqual(INVALID_CODE);
  expect(statusAndCode(await exchangeAfterGap(server, clock, byShortCode(created.shortCode)))).toEqual(INVALID_CODE);
});

it("第 3 条：一次配对只能换一次——用短码换过之后，短码和一次性码都失效", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const created = await createPairingOk(server);

  expect((await exchangeOk(server, clock, byShortCode(created.shortCode))).expiresAt).toBeNull();
  expect(statusAndCode(await exchangeAfterGap(server, clock, byShortCode(created.shortCode)))).toEqual(INVALID_CODE);
  expect(statusAndCode(await exchangeAfterGap(server, clock, byCode(created.code)))).toEqual(INVALID_CODE);
});

it("第 3 条：新建配对后旧的两种码都失效，新的能换", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const old = await createPairingOk(server);
  const fresh = await createPairingOk(server);

  expect(statusAndCode(await exchangeAfterGap(server, clock, byCode(old.code)))).toEqual(INVALID_CODE);
  expect(statusAndCode(await exchangeAfterGap(server, clock, byShortCode(old.shortCode)))).toEqual(INVALID_CODE);
  expect((await exchangeOk(server, clock, byCode(fresh.code))).expiresAt).toBeNull();
});

it("第 3 条：180 秒内能换，过了 180 秒两种码都失效（可控时钟）", async () => {
  const clock = createClock();
  const server = await bootServer(clock);

  const early = await createPairingOk(server);
  clock.advance(PAIRING_TTL_MS - 2 * EXCHANGE_GAP_MS);
  expect((await exchangeOk(server, clock, byShortCode(early.shortCode))).expiresAt).toBeNull();

  const late = await createPairingOk(server);
  clock.advance(PAIRING_TTL_MS);
  expect(statusAndCode(await exchangeAfterGap(server, clock, byCode(late.code)))).toEqual(INVALID_CODE);
  expect(statusAndCode(await exchangeAfterGap(server, clock, byShortCode(late.shortCode)))).toEqual(INVALID_CODE);
});

it("第 4 条：不带凭证一秒内换码超过 1 次回 429 RATE_LIMITED（对的码也一样），过了一秒再换就行", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const created = await createPairingOk(server);

  clock.advance(EXCHANGE_GAP_MS);
  expect(statusAndCode(await exchangeNow(server, byCode(otherOneTimeCode(1))))).toEqual(INVALID_CODE);
  expect(statusAndCode(await exchangeNow(server, byCode(created.code)))).toEqual(RATE_LIMITED);
  expect(statusAndCode(await exchangeNow(server, byShortCode(created.shortCode)))).toEqual(RATE_LIMITED);

  expect((await exchangeOk(server, clock, byCode(created.code))).expiresAt).toBeNull();
});

it("第 4 条：连续猜错（一次性码、短码都猜）之后，正确的码在有效期内仍然能换", async () => {
  const clock = createClock();
  const server = await bootServer(clock);
  const created = await createPairingOk(server);

  const wrongGuesses: Array<{ readonly status: number; readonly code: string }> = [];
  for (let i = 0; i < 5; i += 1) {
    wrongGuesses.push(statusAndCode(await exchangeAfterGap(server, clock, byCode(otherOneTimeCode(i)))));
    wrongGuesses.push(statusAndCode(await exchangeAfterGap(server, clock, byShortCode(otherShortCode(created.shortCode)))));
  }
  expect(wrongGuesses).toEqual(Array.from({ length: 10 }, () => INVALID_CODE));
  for (let i = 0; i < 3; i += 1) {
    await exchangeNow(server, byCode(otherOneTimeCode(100 + i)));
  }

  expect((await exchangeOk(server, clock, byShortCode(created.shortCode))).expiresAt).toBeNull();
});
