export type AdminDisableGuardInput = {
  actorUserId: number;
  targetUserId: number;
  targetRole: string;
  targetStatus: string;
  activeAdminCount: number;
};

export type AdminDisableGuardResult =
  | { ok: true }
  | { ok: false; code: "INVALID_TARGET" | "NOT_ADMIN" | "NOT_ACTIVE" | "SELF_DISABLE" | "LAST_ADMIN"; message: string };

/**
 * Pure guard used by the admin user-disable endpoint.
 * The database count is supplied by the caller inside the same transaction.
 */
export function adminDisableGuard(input: AdminDisableGuardInput): AdminDisableGuardResult {
  if (!Number.isInteger(input.actorUserId) || input.actorUserId <= 0) {
    return { ok: false, code: "INVALID_TARGET", message: "当前管理员身份无效" };
  }
  if (!Number.isInteger(input.targetUserId) || input.targetUserId <= 0) {
    return { ok: false, code: "INVALID_TARGET", message: "用户参数无效" };
  }
  if (input.targetUserId === input.actorUserId) {
    return { ok: false, code: "SELF_DISABLE", message: "管理员不能禁用自己的当前登录账号" };
  }
  if (input.targetRole !== "ADMIN") {
    return { ok: false, code: "NOT_ADMIN", message: "仅允许禁用管理员账号" };
  }
  if (input.targetStatus !== "ACTIVE") {
    return { ok: false, code: "NOT_ACTIVE", message: "该账号当前不是 ACTIVE，无需重复禁用" };
  }
  if (input.activeAdminCount <= 1) {
    return { ok: false, code: "LAST_ADMIN", message: "系统最后一个有效管理员不能被禁用" };
  }
  return { ok: true };
}
