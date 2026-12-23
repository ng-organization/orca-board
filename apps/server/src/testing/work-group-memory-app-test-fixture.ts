// 工作组测试共用夹具：在内存里的工作组服务外面套上真的 HTTP 接口层，直接喂请求（不监听端口、不起后台）。
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, LOCAL_MACHINE_CODE, parseJson } from "@orca-board/contract";
import { z } from "zod";
import { createHttpApp } from "../api/http-app.ts";
import { ISSUE, LEAD, PROJECT, type MemoryWorkGroups } from "./work-group-memory-service-test-fixture.ts";

interface HttpReply {
  readonly status: number;
  readonly text: string;
}

export interface MemoryApp {
  /** 发一个请求；`token` 默认是交办人凭证。 */
  readonly send: (method: "GET" | "POST", path: string, body?: unknown, token?: string) => Promise<HttpReply>;
  /** 以负责人终端 `leadTerminalId` 起一个组，返回组号。 */
  readonly startGroup: (issueNumber?: number, leadTerminalId?: string) => Promise<string>;
  /** 绑在 `groupId` 组里的角色凭证。 */
  readonly roleToken: (role: string, groupId: string) => string;
}

/** `wg` 只要接口层用得到的这几样，别的内存夹具搭出来的服务也能套。 */
export function mountMemoryApp(wg: Pick<MemoryWorkGroups, "boardService" | "logger" | "authService" | "service" | "ownerToken">): MemoryApp {
  const { boardService, logger, authService, service } = wg;
  const app = createHttpApp({ authService, boardService, workGroupService: service, logger, sseHeartbeatSeconds: 30 });
  const send: MemoryApp["send"] = async (method, path, body, token = wg.ownerToken) => {
    const res = await app.request(`${API_PREFIX}${path}`, {
      method,
      headers: {
        host: "127.0.0.1", [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, text: await res.text() };
  };
  return {
    send,
    startGroup: async (issueNumber = ISSUE, leadTerminalId = LEAD) => {
      const res = await send("POST", "/work-groups", { projectId: PROJECT, issueNumber, leadTerminalId });
      if (res.status !== 200) throw new Error(`workGroups.start answered HTTP ${String(res.status)}: ${res.text}`);
      return parseJson(res.text, z.looseObject({ groupId: z.string() })).groupId;
    },
    roleToken: (role, groupId) => authService.issueCredential({
      kind: "role", role, machineCode: LOCAL_MACHINE_CODE, projectId: PROJECT, workGroupId: `${LOCAL_MACHINE_CODE}:${groupId}`, issueNumber: ISSUE,
    }).token,
  };
}
