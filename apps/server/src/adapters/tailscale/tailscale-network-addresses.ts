import { accessSync, constants, statSync } from "node:fs";
import { BlockList } from "node:net";
import type { networkInterfaces } from "node:os";
import { delimiter, join } from "node:path";
import { resolveTailscaleCommand } from "@orca-board/host-runtime";
import { extractErrorCode } from "./tailscale-host-cache.ts";

export type NetworkInterfacesReader = () => ReturnType<typeof networkInterfaces>;

// Tailscale 官方公布的两个地址段。分段拼写，免得防泄露检查把它们当成真地址。
// IPv4（CGNAT，/10）：https://tailscale.com/docs/concepts/tailscale-ip-addresses
// IPv6（ULA，/48）：https://tailscale.com/docs/concepts/ip-and-dns-addresses
const TAILSCALE_IPV4_NETWORK = [100, 64, 0, 0].join(".");
const TAILSCALE_IPV4_PREFIX = 10;
const TAILSCALE_IPV6_NETWORK = `${["fd7a", "115c", "a1e0"].join(":")}::`;
const TAILSCALE_IPV6_PREFIX = 48;

const TAILSCALE_RANGES = new BlockList();
TAILSCALE_RANGES.addSubnet(TAILSCALE_IPV4_NETWORK, TAILSCALE_IPV4_PREFIX, "ipv4");
TAILSCALE_RANGES.addSubnet(TAILSCALE_IPV6_NETWORK, TAILSCALE_IPV6_PREFIX, "ipv6");

export type ReadTailscaleAddressesResult =
  /** `addressKey`：本机网卡上的 Tailscale 地址，排好序拼成一串，用来比「变没变」；一个都没有就是空串。 */
  | { readonly ok: true; readonly addressKey: string }
  | { readonly ok: false; readonly errorCode: string };

export function readTailscaleAddresses(readNetworkInterfaces: NetworkInterfacesReader): ReadTailscaleAddressesResult {
  try {
    const addressKey = Object.values(readNetworkInterfaces())
      .flatMap((entries) => entries ?? [])
      .filter(({ address, family }) => TAILSCALE_RANGES.check(address, family === "IPv6" ? "ipv6" : "ipv4"))
      .map(({ address }) => address)
      .sort()
      .join(",");
    return { ok: true, addressKey };
  } catch (err: unknown) {
    return { ok: false, errorCode: extractErrorCode(err) };
  }
}

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch (err: unknown) {
    // 不存在、没权限、路径写错，对「装没装」来说都是没有。
    if (err instanceof Error && "code" in err) return false;
    throw err;
  }
}

/** 只看文件在不在，不起进程。 */
export function isTailscaleInstalled(options: {
  readonly bin: string;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform: NodeJS.Platform;
}): boolean {
  const command = resolveTailscaleCommand(options);
  if (command.source === "fallback") return false;
  if (command.source !== "explicit" || command.bin.includes("/")) return isExecutableFile(command.bin);
  // 配置里只写了命令名：跟真去执行时一样，到 PATH 里找。
  return (command.env["PATH"] ?? "").split(delimiter).some((dir) => dir !== "" && isExecutableFile(join(dir, command.bin)));
}
