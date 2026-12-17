import {
  segment3Contract,
  type SendAgentMessageInput,
  type SendAgentMessageOutput,
} from "@orca-board/contract";
import { createORPCClient } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";
import { OpenAPILink } from "@orpc/openapi-client/fetch";
import {
  buildBoardApiHeaders,
  normalizeBoardApiUrl,
  type CreateBoardApiClientOptions,
} from "../../shared/api/api-client.ts";

const ownerSendClientContract = {
  agents: {
    sendMessage: segment3Contract.agents.sendMessage,
  },
} as const;

type OwnerSendContractClient = ContractRouterClient<
  typeof ownerSendClientContract,
  Record<string, never>
>;

export interface OwnerSendClient {
  sendMessage(input: SendAgentMessageInput): Promise<SendAgentMessageOutput>;
}

export function createOwnerSendClient(
  options: CreateBoardApiClientOptions,
): OwnerSendClient {
  const link = new OpenAPILink<Record<string, never>>(ownerSendClientContract, {
    url: normalizeBoardApiUrl(options.baseUrl),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    headers: (): Record<string, string> => buildBoardApiHeaders(options.getToken),
  });
  const client: OwnerSendContractClient = createORPCClient(link);
  return {
    sendMessage(input: SendAgentMessageInput): Promise<SendAgentMessageOutput> {
      return client.agents.sendMessage(input);
    },
  };
}
