import { and, eq } from "drizzle-orm";
import { Hono } from "hono";

import { documents, getDb, projects } from "../../db/index.js";
import { dispatchDocumentProcessing } from "../../services/box.js";
import { removeStorageObject } from "../../services/storage.js";
import type { AppEnv } from "../../types/hono.js";
import {
  isAllowedFileName,
  MAX_FILE_SIZE_BYTES,
} from "../../validators/upload.js";
import { tigrisWebhookSchema } from "../../validators/webhook.js";

const webhooks = new Hono<AppEnv>();

interface ParsedStoragePath {
  userId: string;
  projectId: string;
  storagePath: string;
  fileName: string;
}

function parseStoragePath(key?: string): ParsedStoragePath | null {
  if (!key || typeof key !== "string") {
    return null;
  }

  // Expected format: <userId>/projects/<projectId>/<timestamp>-<fileName>
  const parts = key.split("/");
  if (parts.length < 4 || parts[1] !== "projects") {
    return null;
  }

  const userId = parts[0];
  const projectId = parts[2];
  if (!userId || !projectId) {
    return null;
  }

  const rawFileName = parts.slice(3).join("/");
  const fileName = rawFileName.replace(/^\d+-/, "");

  return { userId, projectId, storagePath: key, fileName };
}

function isDeleteEvent(eventName?: string): boolean {
  if (!eventName) return false;
  const upper = eventName.toUpperCase();
  return (
    upper === "OBJECT_DELETED" ||
    upper.includes("DELETE") ||
    upper.includes("REMOVED")
  );
}

function isCreateEvent(eventName?: string): boolean {
  if (!eventName) return false;
  const upper = eventName.toUpperCase();
  return upper.startsWith("OBJECT_CREATED") || upper.includes("OBJECTCREATED");
}

function getMimeType(fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase();
  const map: Record<string, string> = {
    pdf: "application/pdf",
    txt: "text/plain",
    md: "text/markdown",
  };
  return map[ext ?? ""] ?? "application/octet-stream";
}

async function handleObjectDeleted(storagePath: string): Promise<void> {
  const db = getDb();

  const [doc] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(eq(documents.storageUrl, storagePath))
    .limit(1);

  if (!doc) {
    return;
  }

  // Deleting document cascades to document_chunks in Postgres
  await db.delete(documents).where(eq(documents.id, doc.id));
}

async function handleObjectCreated(
  path: ParsedStoragePath,
  size?: number | string,
): Promise<void> {
  const db = getDb();

  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, path.projectId), eq(projects.userId, path.userId)))
    .limit(1);

  if (!project) {
    return;
  }

  const [existing] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(eq(documents.storageUrl, path.storagePath))
    .limit(1);

  if (existing) {
    return;
  }

  const mimeType = getMimeType(path.fileName);
  const title = path.fileName.replace(/\.[^.]+$/, "") || path.fileName;
  const docId = crypto.randomUUID();
  const fileSize = Number(size) || 0;

  if (!isAllowedFileName(path.fileName)) {
    console.warn(
      `[Webhook] Unsupported file type for ${path.fileName}. Marking as error and removing from storage.`,
    );
    await db.insert(documents).values({
      id: docId,
      projectId: path.projectId,
      title,
      fileName: path.fileName,
      mimeType,
      fileSize,
      storageUrl: path.storagePath,
      status: "error",
      chunkCount: 0,
    });
    await removeStorageObject(path.storagePath);
    return;
  }

  if (fileSize > MAX_FILE_SIZE_BYTES) {
    console.warn(
      `[Webhook] File ${path.fileName} (${fileSize} bytes) exceeds 25MB limit. Marking as error and removing from storage.`,
    );
    await db.insert(documents).values({
      id: docId,
      projectId: path.projectId,
      title,
      fileName: path.fileName,
      mimeType,
      fileSize,
      storageUrl: path.storagePath,
      status: "error",
      chunkCount: 0,
    });
    await removeStorageObject(path.storagePath);
    return;
  }

  const initialStatus = process.env.UPSTASH_BOX_API_KEY
    ? "processing"
    : "created";

  await db.insert(documents).values({
    id: docId,
    projectId: path.projectId,
    title,
    fileName: path.fileName,
    mimeType,
    fileSize,
    storageUrl: path.storagePath,
    status: initialStatus,
    chunkCount: 0,
  });

  if (process.env.UPSTASH_BOX_API_KEY) {
    void dispatchDocumentProcessing({
      documentId: docId,
      storagePath: path.storagePath,
      userId: path.userId,
      projectId: path.projectId,
      fileName: path.fileName,
      mimeType,
    }).catch((err) => {
      console.error("[Webhook] Background document processing failed:", err);
    });
  }
}

webhooks.post("/", async (c) => {
  const rawBody = await c.req.json();
  const parsed = tigrisWebhookSchema.safeParse(rawBody);

  if (!parsed.success) {
    return c.json({ error: "Invalid payload" }, 400);
  }

  const payload = parsed.data;

  for (const event of payload.events) {
    try {
      const parsedPath = parseStoragePath(event.object?.key);
      if (!parsedPath) {
        continue;
      }

      if (isDeleteEvent(event.eventName)) {
        await handleObjectDeleted(parsedPath.storagePath);
      } else if (isCreateEvent(event.eventName)) {
        await handleObjectCreated(parsedPath, event.object?.size);
      }
    } catch (err) {
      console.error("Webhook event processing error:", err);
    }
  }

  return c.json({
    status: "processed",
    processedEvents: payload.events.length,
  });
});

export default webhooks;
