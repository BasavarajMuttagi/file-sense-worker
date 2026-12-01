import { UploadAction } from "@tigrisdata/storage";
import { z } from "zod";

export const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB

export const ALLOWED_FILE_EXTENSIONS = ["pdf", "txt", "md"] as const;

export const ALLOWED_MIME_TYPES = [
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/x-markdown",
  "application/octet-stream",
] as const;

export function isAllowedFileName(fileName: string): boolean {
  const ext = fileName.split(".").pop()?.toLowerCase();
  return (
    ext !== undefined &&
    (ALLOWED_FILE_EXTENSIONS as readonly string[]).includes(ext)
  );
}

export function resolveContentType(
  fileName: string,
  providedContentType?: string,
): string {
  if (
    providedContentType &&
    providedContentType !== "application/octet-stream"
  ) {
    return providedContentType === "text/x-markdown"
      ? "text/markdown"
      : providedContentType;
  }

  const ext = fileName.split(".").pop()?.toLowerCase();
  if (ext === "pdf") return "application/pdf";
  if (ext === "md") return "text/markdown";
  return "text/plain";
}

export const uploadSchema = z.object({
  projectId: z.string().min(1, "Project ID is required"),
  name: z
    .string()
    .min(1, "File name is required")
    .refine(
      isAllowedFileName,
      "Only PDF (.pdf), plain text (.txt), and Markdown (.md) files are supported",
    ),
  // Only single uploads are supported; multipart uploads are explicitly rejected
  action: z
    .literal(UploadAction.SinglepartInit)
    .default(UploadAction.SinglepartInit),
  contentType: z
    .enum(ALLOWED_MIME_TYPES, {
      message: "Only PDF, TXT, and MD content types are supported",
    })
    .optional(),
  fileSize: z
    .number()
    .int()
    .positive()
    .max(MAX_FILE_SIZE_BYTES, "File size cannot exceed 25MB")
    .optional(),
  size: z
    .number()
    .int()
    .positive()
    .max(MAX_FILE_SIZE_BYTES, "File size cannot exceed 25MB")
    .optional(),
});

export type UploadInput = z.infer<typeof uploadSchema>;
