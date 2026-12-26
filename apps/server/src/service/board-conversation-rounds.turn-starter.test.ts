import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NOTIFICATION,
  WAIT_REC,
  runTurnStarterCleanups,
  startLiaison,
  type FileSliceReaderPort,
} from "./background-wait-turn-starter-test-fixture.ts";

afterEach(runTurnStarterCleanups);

interface Gate {
  readonly promise: Promise<void>;
  readonly release: () => void;
}

function createGate(): Gate {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("stopSeq binding and cached replay", () => {
  it("replays cached human starter on the next poll without re-reading after a dropped in-flight read", async () => {
    let pendingGate: Gate | null = null;
    const wrapReader = (base: FileSliceReaderPort): FileSliceReaderPort => ({
      statFile: (filePath) => base.statFile(filePath),
      readRange: (filePath, offsetBytes, maxBytes) => base.readRange(filePath, offsetBytes, maxBytes),
      readTail: async (filePath, maxBytes) => {
        const res = await base.readTail(filePath, maxBytes);
        const gate = pendingGate;
        if (gate !== null) {
          pendingGate = null;
          await gate.promise;
        }
        return res;
      },
    });
    const ai = await startLiaison(() => "located", { wrapReader });
    await ai.report("working", {});
    ai.user(NOTIFICATION);
    ai.reply("waiting");
    await ai.report("done", { wait0: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");

    await ai.report("working", {});
    ai.user("question already flushed");
    ai.reply("answer already flushed");
    pendingGate = createGate();
    const inFlightGate = pendingGate;
    const stalePoll = ai.pollOnce();
    await vi.waitFor(() => { expect(ai.reads.inFlight).toBe(1); }, { interval: 2 });

    await ai.report("done", { wait1: WAIT_REC });
    inFlightGate.release();
    await stalePoll;
    await vi.waitFor(() => { expect(ai.reads.inFlight).toBe(0); }, { interval: 2 });
    expect(ai.status()).toBe("working");

    const tailReadsBeforeReplay = ai.reads.tailReads;
    const rangeReadsBeforeReplay = ai.reads.rangeReads;
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); }, { timeout: 200, interval: 2 });
    expect(ai.reads.tailReads).toBe(tailReadsBeforeReplay);
    expect(ai.reads.rangeReads).toBe(rangeReadsBeforeReplay);
  });
});
