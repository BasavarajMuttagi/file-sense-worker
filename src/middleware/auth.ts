import type { MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";

import {
  getAccessTokenFromRequest,
  verifyAccessToken,
} from "../services/auth.js";
import type { AppEnv } from "../types/hono.js";

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = getAccessTokenFromRequest(c);
  if (!token) {
    throw new HTTPException(401, { message: "Unauthorized" });
  }

  const verified = await verifyAccessToken(token);
  if (!verified) {
    throw new HTTPException(401, { message: "Invalid or expired access token" });
  }

  c.set("userId", verified.userId);
  await next();
};
