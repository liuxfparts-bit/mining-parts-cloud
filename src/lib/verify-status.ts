import { statusLabel } from "@/lib/status-labels";

/**
 * 兼容既有调用点的企业认证中文文案。
 * 真正的中文映射统一维护在 src/lib/status-labels.ts 的 supplierVerification 域。
 * 未知状态会返回“未知状态（原始值：xxx）”，不再回退成“待审核”。
 */
export function verifiedStatusCN(status?: string | null): string {
  return statusLabel("supplierVerification", status);
}
