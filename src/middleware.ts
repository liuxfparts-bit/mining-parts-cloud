import { NextRequest, NextResponse } from "next/server";

/**
 * Build a redirect from explicit site configuration first.
 * The Auth.js middleware default origin can fall back to localhost when a
 * request reaches the app through a proxy or a loopback bind.
 */
function redirectTo(req: NextRequest, path: string) {
  const configured = process.env.NEXT_PUBLIC_SITE_URL || process.env.AUTH_URL;
  if (configured) {
    try {
      const target = new URL(path, configured);
      if (target.protocol === "http:" || target.protocol === "https:") {
        return NextResponse.redirect(target);
      }
    } catch {
      // Fall through to request Host handling.
    }
  }

  const forwardedHost = req.headers.get("x-forwarded-host");
  const host = forwardedHost || req.headers.get("host") || req.nextUrl.host;
  const forwardedProto = req.headers.get("x-forwarded-proto");
  const proto = forwardedProto || (req.nextUrl.protocol === "https:" ? "https" : "http");
  if (host) return NextResponse.redirect(new URL(path, `${proto}://${host}`));
  return NextResponse.redirect(new URL(path, req.nextUrl.origin));
}
import { edgeAuth } from "@/lib/auth-edge";

export default edgeAuth((req) => {
  const { nextUrl } = req;
  const isLoggedIn = !!req.auth;
  const role = (req.auth as any)?.user?.role;
  const path = nextUrl.pathname;

  // 根路径：手机 H5 首页 / 角色工作台分流
  if (path === "/") {
    const ua = req.headers.get("user-agent") || "";
    const isMobile = /Android|iPhone|iPad|iPod|Mobile|MicroMessenger/i.test(ua);
    if (isMobile) {
      if (isLoggedIn) {
        // 手机已登录访问根路径：按角色进入对应工作台（修复手机登录成功后被劫持到 H5 首页的“无法登录”问题）
        if (role === "ADMIN") return redirectTo(req, "/admin");
        if (role === "SUPPLIER") return redirectTo(req, "/supplier");
        return redirectTo(req, "/dashboard");
      }
      // 未登录手机 → H5 首页
      return redirectTo(req, "/m");
    }
    // PC（登录或未登录）→ 渲染 PC 首页，行为不变
  }

  // Admin 路由保护
  if (path.startsWith("/admin")) {
    if (!isLoggedIn) {
      return redirectTo(req, "/login");
    }
    if (role !== "ADMIN") {
      return redirectTo(req, "/dashboard");
    }
  }

  // Supplier 路由保护
  if (path.startsWith("/supplier")) {
    if (!isLoggedIn) return redirectTo(req, "/login");
    if (role !== "SUPPLIER" && role !== "ADMIN") return redirectTo(req, "/dashboard");
  }

  // Buyer dashboard 保护 + 角色纠正（双保险：登录跳转出错时也能纠正到正确工作台）
  if (path === "/dashboard") {
    if (!isLoggedIn) return redirectTo(req, "/login");
    if (role === "ADMIN") return redirectTo(req, "/admin");
    if (role === "SUPPLIER") return redirectTo(req, "/supplier");
    // BUYER 正常放行
  }

  // /login intentionally does not redirect in Edge middleware.
  // The login page calls the Node.js auth() implementation, which validates
  // status/role/sessionVersion against PostgreSQL. This prevents a stale JWT
  // from bouncing between /login and a protected route after session revocation.
});

export const config = {
  matcher: [
    "/",
    "/admin/:path*",
    "/supplier/:path*",
    "/login",
    "/dashboard",
  ],
};
