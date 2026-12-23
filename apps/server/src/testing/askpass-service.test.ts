// 密码请求服务的纯内存行为：不起套接字，编号不认识时的返回形状与清零。
// 登记请求只有一条对外的路（套接字上的 open / claim），所以要先有请求才能测的行为都在 askpass-*.integration.test.ts。
import { expect, it } from "vitest";
import { createService, isWiped, notPending } from "./askpass-test-fixture.ts";

const PASSWORD = "假密码-Pa ss$1";

it("标准 2：编号不认识时批准与拒绝都说 unknown，批准传进来的密码照样清零", async () => {
  const service = await createService();
  const password = Buffer.from(PASSWORD, "utf8");
  expect(await service.approve("no-such-request", password)).toEqual(notPending("unknown"));
  expect(isWiped(password)).toBe(true);
  expect(await service.reject("no-such-request")).toEqual(notPending("unknown"));
  expect((await service.listPending()).requests).toEqual([]);
  await service.close();
});

it("标准 2、11：close() 可以重复调用，关掉以后迟到的批准照样清零、不成功", async () => {
  const service = await createService();
  await service.close();
  await service.close();
  const password = Buffer.from(PASSWORD, "utf8");
  expect(await service.approve("no-such-request", password)).toMatchObject({ ok: false, code: "ASKPASS_REQUEST_NOT_PENDING" });
  expect(isWiped(password)).toBe(true);
});
