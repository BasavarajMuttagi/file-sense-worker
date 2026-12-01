import "dotenv/config";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { logger } from "hono/logger";

import authRoute from "./routes/auth.js";
import documentsRoute from "./routes/documents.js";
import projectsRoute from "./routes/projects.js";
import queriesRoute from "./routes/queries.js";
import uploadRoute from "./routes/upload.js";
import webhooksRoute from "./routes/webhooks/tigris.js";
import type { AppEnv } from "./types/hono.js";

const app = new Hono<AppEnv>();

app.use(
  "*",
  cors({
    origin: (origin) =>
      origin || process.env.CORS_ORIGIN || "http://localhost:5173",
    credentials: true,
  }),
);
app.use("*", logger());

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return c.json({ error: err.message }, err.status);
  }
  console.error("Server error:", err);
  return c.json({ error: "Internal server error" }, 500);
});

app.get("/health", (c) =>
  c.json({ status: "ok", timestamp: new Date().toISOString() }),
);

app.route("/auth", authRoute);
app.route("/projects", projectsRoute);
app.route("/documents", documentsRoute);
app.route("/api/upload", uploadRoute);
app.route("/webhooks/tigris", webhooksRoute);
app.route("/queries", queriesRoute);

app.get("/", (c) => c.text("File Sense!"));

app.notFound((c) => c.json({ error: "Not found" }, 404));

const port = Number(process.env.PORT || 8787);

if (process.env.NODE_ENV !== "test") {
  serve({ fetch: app.fetch, port }, (info) => {
    console.log(`FileSense server listening on http://localhost:${info.port}`);
  });
}

export default app;
