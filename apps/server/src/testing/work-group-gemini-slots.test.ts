// Gemini App 双层名额接真后台的 orca-slots：排队、晋升、释放。会真起后台；纯内存的各分支见 service/work-group-gemini-adapter.slots.test.ts。
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { acquireGeminiAppSlots, releaseGeminiAppSlots } from "../service/work-group-gemini-adapter.ts";
import {
  PROJECT_ID, acquire, boot, createHarness, expectSlot, okJson, release, runCleanups,
} from "./work-groups-805-test-fixture.ts";

type SlotPort = Parameters<typeof acquireGeminiAppSlots>[0];

const PROJECT_SCOPE = `project:${PROJECT_ID}`;

const AcquiredSchema = z.object({ scope: z.string(), holder: z.string(), status: z.enum(["acquired", "queued"]), position: z.number() });
const SlotDocSchema = z.object({ scopes: z.array(z.object({ scope: z.string(), limit: z.number().optional() })) });

afterEach(runCleanups);

it("真后台的 orca-slots：同设备同账号只放一件，其余先来先得、依次晋升；不同账号各占一个；释放时两层一起放", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const port: SlotPort = {
    acquire: async ({ scope, holder, limit }) =>
      AcquiredSchema.parse(okJson(await acquire(server, scope, holder, limit), "slots.acquire")),
    release: async ({ scope, holder }) => okJson(await release(server, scope, holder), "slots.release"),
  };
  const job = (holder: string, accountAlias?: string) => (
    { projectId: PROJECT_ID, machineId: "m1", holder, projectLimit: 6, ...(accountAlias === undefined ? {} : { accountAlias }) }
  );
  const holders = ["m1:t71", "m1:t72", "m1:t73", "m1:t81", "m1:t82", "m1:t83"] as const;
  for (const id of holders) await h.core.addTerminal(id);
  const [first, second, third, pro, proNext, alt] = holders;
  const settles = (scope: string, held: readonly string[], queue: readonly string[]): Promise<void> =>
    expect.soft(expectSlot(server, scope, held, queue), scope).resolves.toBeUndefined();
  const take = async (holder: string, accountAlias?: string): Promise<string> =>
    (await acquireGeminiAppSlots(port, job(holder, accountAlias))).status;

  expect.soft([await take(first), await take(second), await take(third)]).toEqual(["acquired", "queued", "queued"]);
  await settles("resource:m1:gemini_app", [first], [second, third]);
  const stored = SlotDocSchema.parse(h.core.readDoc("orca-slots").value).scopes;
  expect.soft(stored.find((entry) => entry.scope === "resource:m1:gemini_app")?.limit, "设备层默认上限 1").toBe(1);
  expect.soft([await take(pro, "gemini-pro"), await take(proNext, "gemini-pro"), await take(alt, "gemini-alt")]).toEqual(["acquired", "queued", "acquired"]);
  await settles("resource:m1:gemini_app:gemini-pro", [pro], [proNext]);
  await settles("resource:m1:gemini_app:gemini-alt", [alt], []);
  await settles(PROJECT_SCOPE, holders, []);

  await releaseGeminiAppSlots(port, job(first));
  await settles("resource:m1:gemini_app", [second], [third]);
  await settles(PROJECT_SCOPE, holders.slice(1), []);
  await releaseGeminiAppSlots(port, job(second));
  await settles("resource:m1:gemini_app", [third], []);
});
