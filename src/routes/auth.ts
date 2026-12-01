import { and, eq, gt, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";

import { getDb, refreshTokens, users } from "../db/index.js";
import { requireAuth } from "../middleware/auth.js";
import {
  clearAuthCookies,
  generateRefreshToken,
  getRefreshTokenFromRequest,
  hashPassword,
  hashToken,
  REFRESH_TOKEN_TTL_SECONDS,
  setAuthCookies,
  signAccessToken,
  verifyPassword,
} from "../services/auth.js";
import type { AppEnv } from "../types/hono.js";
import { loginSchema, registerSchema } from "../validators/auth.js";

const authRoute = new Hono<AppEnv>();

async function issueSession(userId: string) {
  const db = getDb();
  const accessToken = await signAccessToken(userId);
  const rawRefreshToken = generateRefreshToken();
  const tokenHash = await hashToken(rawRefreshToken);
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000);

  await db.insert(refreshTokens).values({
    userId,
    tokenHash,
    expiresAt,
  });

  return { accessToken, rawRefreshToken };
}

authRoute.post("/register", async (c) => {
  const body = await c.req.json();
  const parsed = registerSchema.safeParse(body);
  if (!parsed.success) {
    throw new HTTPException(400, {
      message: parsed.error.issues[0]?.message ?? "Invalid registration payload",
    });
  }

  const db = getDb();
  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, parsed.data.email))
    .limit(1);

  if (existing) {
    throw new HTTPException(409, { message: "Email is already registered" });
  }

  const passwordHash = await hashPassword(parsed.data.password);
  const [user] = await db
    .insert(users)
    .values({
      email: parsed.data.email,
      passwordHash,
      name: parsed.data.name ?? null,
    })
    .returning({
      id: users.id,
      email: users.email,
      name: users.name,
      createdAt: users.createdAt,
    });

  if (!user) {
    throw new HTTPException(500, { message: "Failed to create user" });
  }

  const { accessToken, rawRefreshToken } = await issueSession(user.id);
  setAuthCookies(c, accessToken, rawRefreshToken);

  return c.json({ user }, 201);
});

authRoute.post("/login", async (c) => {
  const body = await c.req.json();
  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) {
    throw new HTTPException(400, {
      message: parsed.error.issues[0]?.message ?? "Invalid login payload",
    });
  }

  const db = getDb();
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, parsed.data.email))
    .limit(1);

  if (!user || !(await verifyPassword(parsed.data.password, user.passwordHash))) {
    throw new HTTPException(401, { message: "Invalid email or password" });
  }

  const { accessToken, rawRefreshToken } = await issueSession(user.id);
  setAuthCookies(c, accessToken, rawRefreshToken);

  return c.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      createdAt: user.createdAt,
    },
  });
});

authRoute.post("/refresh", async (c) => {
  const rawToken = getRefreshTokenFromRequest(c);
  if (!rawToken) {
    throw new HTTPException(401, { message: "Refresh token missing" });
  }

  const db = getDb();
  const tokenHash = await hashToken(rawToken);
  const now = new Date();

  const [stored] = await db
    .select()
    .from(refreshTokens)
    .where(
      and(
        eq(refreshTokens.tokenHash, tokenHash),
        isNull(refreshTokens.revokedAt),
        gt(refreshTokens.expiresAt, now),
      ),
    )
    .limit(1);

  if (!stored) {
    clearAuthCookies(c);
    throw new HTTPException(401, { message: "Invalid or expired refresh token" });
  }

  // Rotate stateful refresh token: revoke old token and issue a fresh pair
  await db
    .update(refreshTokens)
    .set({ revokedAt: now })
    .where(eq(refreshTokens.id, stored.id));

  const { accessToken, rawRefreshToken } = await issueSession(stored.userId);
  setAuthCookies(c, accessToken, rawRefreshToken);

  return c.json({ ok: true });
});

authRoute.post("/logout", async (c) => {
  const rawToken = getRefreshTokenFromRequest(c);
  if (rawToken) {
    const db = getDb();
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(eq(refreshTokens.tokenHash, await hashToken(rawToken)));
  }

  clearAuthCookies(c);
  return c.json({ message: "Logged out" });
});

authRoute.get("/me", requireAuth, async (c) => {
  const userId = c.get("userId");
  const db = getDb();

  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!user) {
    throw new HTTPException(404, { message: "User not found" });
  }

  return c.json({ user });
});

export default authRoute;
