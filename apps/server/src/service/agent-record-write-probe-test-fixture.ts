import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";

// #1109 验收用：数 agent_records 表真正落盘的写入次数。
// 在同一个临时 SQLite 文件上另开一条连接，给 agent_records 挂 AFTER INSERT / AFTER UPDATE 触发器，
// 每写一行就往旁边的记账表记一笔（一次 INSERT ... ON CONFLICT DO UPDATE 只记一笔）。
// 不管跳过写库放在 projectLiveTerminal 还是 SqliteStorage.upsertAgentRecord，只要真的没写库，这里就看得见。

const CountRowSchema = z.object({ n: z.number().int().nonnegative() });
const UpdatedAtRowSchema = z.object({ updated_at: z.string() });

export interface AgentRecordWriteProbe {
  /** 第一次打开时已经建好的 store（迁移跑完、触发器已挂上）。 */
  readonly store: StoragePort;
  /** 用同一个 SQLite 文件重新打开 store，模拟服务重启。 */
  readonly reopenStore: () => StoragePort;
  /** 这一行从开始到现在被插入或更新过几次。 */
  readonly writesFor: (agentId: string) => number;
  /** 库里这一行的 updated_at（没有这一行时为 null）。 */
  readonly updatedAtOf: (agentId: string) => string | null;
  /** 关掉计数用的连接并删掉临时目录；store 由调用方自己先关。 */
  readonly dispose: () => void;
}

export function createAgentRecordWriteProbe(): AgentRecordWriteProbe {
  const dir = mkdtempSync(join(tmpdir(), "orca-1109-agent-writes-"));
  const dbFile = join(dir, "board.db");
  const backupsDir = join(dir, "backups");
  const openStore = (): StoragePort => createSqliteStore({ dbFile, backupsDir });
  const store = openStore();
  const probeDb = new DatabaseSync(dbFile);
  probeDb.exec("PRAGMA busy_timeout = 5000");
  probeDb.exec(`
    CREATE TABLE test_agent_record_writes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      op TEXT NOT NULL,
      agent_id TEXT NOT NULL
    );
    CREATE TRIGGER test_agent_record_after_insert AFTER INSERT ON agent_records
    BEGIN
      INSERT INTO test_agent_record_writes (op, agent_id) VALUES ('insert', NEW.agent_id);
    END;
    CREATE TRIGGER test_agent_record_after_update AFTER UPDATE ON agent_records
    BEGIN
      INSERT INTO test_agent_record_writes (op, agent_id) VALUES ('update', NEW.agent_id);
    END;
  `);
  return {
    store,
    reopenStore: openStore,
    writesFor: (agentId) =>
      CountRowSchema.parse(
        probeDb.prepare("SELECT COUNT(*) AS n FROM test_agent_record_writes WHERE agent_id = ?").get(agentId),
      ).n,
    updatedAtOf: (agentId) => {
      const row = probeDb.prepare("SELECT updated_at FROM agent_records WHERE agent_id = ?").get(agentId);
      return row === undefined ? null : UpdatedAtRowSchema.parse(row).updated_at;
    },
    dispose: () => {
      probeDb.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
