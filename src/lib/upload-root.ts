import path from "path";

// ============================================================
// 附件（图片/文档）统一存储根
// 默认落在应用数据目录，位于 Next.js public 静态目录之外，
// 因此不能通过 /public/uploads/... 直接静态访问，
// 必须经 /uploads/[...path] 鉴权路由读取。
// KPY_UPLOAD_ROOT 可覆盖默认值，用于独立候选环境的专用持久卷挂载。
// ============================================================

export const UPLOAD_ROOT_ENV = "KPY_UPLOAD_ROOT";

export function uploadRoot(): string {
  const configured = process.env[UPLOAD_ROOT_ENV];
  if (configured && configured.trim()) {
    return path.resolve(configured.trim());
  }
  return path.join(process.cwd(), "data", "uploads");
}
