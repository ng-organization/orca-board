// 临时量数文件（#1746）：在 GitHub 上把起这棵树连跑几百遍，数出来以后删掉，不合入。
import { afterEach, it } from "vitest";
import { sleeper, spawnTree, stopProcessTrees } from "./watchdog-parked-wait-test-fixture.ts";

afterEach(() => { stopProcessTrees(); });

it.each(Array.from({ length: 400 }, (_, i) => i))("#1746 量数 第 %i 遍", async () => {
  await spawnTree({ name: "claude", kids: [sleeper], exited: true });
});
