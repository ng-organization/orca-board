import { LIAISON_ROLE_ID, type RoleEntry } from "@orca-board/contract";

/** 旁活角色：第一层、非对接、不可起下级、只读（排除工作组验收角色 verifier）；不进工作组，所以不参与工作组的「可用厂商」推断。 */
export function isSideTaskRole(role: RoleEntry): boolean {
  return role.layer === 1 && role.id !== LIAISON_ROLE_ID && !role.canSpawnChildren && role.toolPolicy === "read_only";
}
