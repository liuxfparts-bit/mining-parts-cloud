import { Prisma, type PrismaClient } from "@prisma/client";

export type EmailIdentityClient = PrismaClient | Prisma.TransactionClient;

export class EmailIdentityConflictError extends Error {
  readonly code = "EMAIL_IDENTITY_CONFLICT";

  constructor(message = "该邮箱已注册，请直接登录") {
    super(message);
    this.name = "EmailIdentityConflictError";
  }
}

/**
 * 统一账号邮箱归一化约定：去除首尾空白并转小写。
 * 仅用于应用层查重/登录匹配；不回写或合并历史邮箱数据。
 */
export function normalizeAccountEmail(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * 返回同一归一化邮箱的全部历史账号。
 *
 * 注意：不能在这里使用 findFirst + orderBy(id) 后静默选择最低 ID。
 * 若结果超过一条，调用方必须按歧义处理，避免登录到错误账号或向错误账号发重置邮件。
 */
export function findEmailIdentityMatches(client: EmailIdentityClient, email: unknown) {
  const normalized = normalizeAccountEmail(email);
  if (!normalized) return Promise.resolve([]);
  return client.user.findMany({
    where: { email: { equals: normalized, mode: "insensitive" } },
    orderBy: { id: "asc" },
  });
}

/**
 * 在账号创建事务内串行化同一归一化邮箱的并发创建，并再次做大小写不敏感查重。
 *
 * 不新增数据库迁移：PostgreSQL 既有 email 唯一索引按原始字符串区分大小写，
 * 因此应用层事务 advisory lock 负责“仅大小写不同”的并发窗口；P2002 仍作为
 * 完全相同邮箱或其他唯一约束竞争的数据库兜底。
 */
export async function lockAndAssertEmailAvailable(
  tx: Prisma.TransactionClient,
  email: unknown,
): Promise<string> {
  const normalized = normalizeAccountEmail(email);
  if (!normalized) throw new EmailIdentityConflictError("请填写有效邮箱");

  await tx.$executeRaw`SELECT pg_advisory_xact_lock(
    hashtextextended(${`kpy:account-email:v1:${normalized}`}, 0)
  )`;

  const matches = await findEmailIdentityMatches(tx, normalized);
  if (matches.length > 0) throw new EmailIdentityConflictError();
  return normalized;
}

export function isEmailUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return error.code === "P2002" && String(error.meta?.target || "").includes("email");
}
