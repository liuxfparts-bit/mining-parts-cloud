// ============================================================
// Auth.js v5 配置
// ============================================================
import NextAuth, { CredentialsSignin } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import bcrypt from "bcryptjs";
import { recordQuoteSession } from "@/lib/quote-session";
import { findEmailIdentityMatches, normalizeAccountEmail } from "@/lib/email-identity";
import { prisma } from "./prisma";

class InvalidLogin extends CredentialsSignin {
  code = "invalid_credentials";
}

const secret = process.env.AUTH_SECRET || "dev-only-secret";

export const { handlers, auth, signIn, signOut } = NextAuth({
  secret,
  trustHost: true,
  session: { strategy: "jwt" },
  pages: { signIn: "/login" },
  providers: [
    Credentials({
      credentials: {
        email: { label: "邮箱", type: "email" },
        password: { label: "密码", type: "password" },
      },
      async authorize(credentials) {
        const email = normalizeAccountEmail(credentials?.email);
        const password = credentials?.password as string;
        if (!email || !password) return null;

        // 仅当归一化邮箱唯一匹配时继续密码校验；存在大小写碰撞账号时拒绝，
        // 不按最低 ID 选择，避免进入错误账号。
        const users = await findEmailIdentityMatches(prisma, email);
        if (users.length !== 1) return null;
        const user = users[0];
        if (!user.passwordHash || user.status !== "ACTIVE") return null;

        const ok = await bcrypt.compare(password, user.passwordHash);
        if (!ok) throw new InvalidLogin();

        return {
          id: user.id.toString(),
          email: user.email,
          name: user.name,
          role: user.role,
          sessionVersion: user.sessionVersion,
        };
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.role = (user as any).role;
        token.uid = (user as any).id;
        token.sessionVersion = (user as any).sessionVersion;
        token.invalidated = false;
        return token;
      }

      const uid = Number(token.uid);
      if (!uid) return token;
      const current = await prisma.user.findUnique({
        where: { id: uid },
        select: { role: true, status: true, sessionVersion: true },
      });
      if (!current || current.status !== "ACTIVE" || current.sessionVersion !== Number(token.sessionVersion)) {
        token.invalidated = true;
        return token;
      }
      recordQuoteSession(uid, token.sessionVersion);
      token.role = current.role;
      token.invalidated = false;
      return token;
    },
    async session({ session, token }) {
      if (token.invalidated) return { ...session, user: undefined } as any;
      if (session.user) {
        (session.user as any).role = token.role;
        (session.user as any).id = token.uid;
      }
      return session;
    },
  },
});
