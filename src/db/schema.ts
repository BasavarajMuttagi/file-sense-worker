import { defineRelations } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

// ==========================================
// 1. Users Table
// ==========================================
export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    name: text("name"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("users_email_idx").on(table.email)],
);

// ==========================================
// 2. Refresh Tokens Table (Stateful Auth)
// ==========================================
export const refreshTokens = pgTable(
  "refresh_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("refresh_tokens_user_id_idx").on(table.userId),
    index("refresh_tokens_token_hash_idx").on(table.tokenHash),
  ],
);

// ==========================================
// 3. Projects Table
// ==========================================
export const projects = pgTable(
  "projects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("projects_user_id_idx").on(table.userId),
    index("projects_created_at_idx").on(table.createdAt),
  ],
);

// ==========================================
// 4. Documents Table
// ==========================================
export const documents = pgTable(
  "documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    fileSize: integer("file_size").notNull(),
    storageUrl: text("storage_url"),
    chunkCount: integer("chunk_count").default(0).notNull(),
    status: text("status", {
      enum: ["created", "processing", "processed", "error"],
    })
      .default("created")
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("documents_project_id_idx").on(table.projectId),
    index("documents_created_at_idx").on(table.createdAt),
    index("documents_status_idx").on(table.status),
  ],
);

// ==========================================
// 5. Document Chunks Table (pgvector + pg_textsearch BM25)
// ==========================================
export const documentChunks = pgTable(
  "document_chunks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    docId: uuid("doc_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    docName: text("doc_name").notNull(),
    page: integer("page").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    content: text("content").notNull(),
    embedding: vector("embedding", { dimensions: 1024 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("chunks_project_user_idx").on(table.userId, table.projectId),
    index("chunks_doc_id_idx").on(table.docId),
    index("chunks_embedding_hnsw_idx").using(
      "hnsw",
      table.embedding.op("vector_cosine_ops"),
    ),
    index("chunks_bm25_idx")
      .using("bm25", table.content)
      .with({ text_config: "'english'", k1: 1.2, b: 0.75 }),
  ],
);

// ==========================================
// 6. Queries Table
// ==========================================
export const queries = pgTable(
  "queries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    sessionId: text("session_id"),
    question: text("question").notNull(),
    answer: text("answer"),
    sources: jsonb("sources").$type<QuerySource[]>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("queries_user_id_idx").on(table.userId),
    index("queries_project_id_idx").on(table.projectId),
    index("queries_session_id_idx").on(table.sessionId),
    index("queries_created_at_idx").on(table.createdAt),
  ],
);

// ==========================================
// 7. Relations (Drizzle v1 syntax)
// ==========================================
export const relations = defineRelations(
  { users, refreshTokens, projects, documents, documentChunks, queries },
  (r) => ({
    users: {
      refreshTokens: r.many.refreshTokens(),
      projects: r.many.projects(),
      queries: r.many.queries(),
    },
    refreshTokens: {
      user: r.one.users({
        from: r.refreshTokens.userId,
        to: r.users.id,
      }),
    },
    projects: {
      user: r.one.users({
        from: r.projects.userId,
        to: r.users.id,
      }),
      documents: r.many.documents(),
      queries: r.many.queries(),
    },
    documents: {
      project: r.one.projects({
        from: r.documents.projectId,
        to: r.projects.id,
      }),
      chunks: r.many.documentChunks(),
    },
    documentChunks: {
      document: r.one.documents({
        from: r.documentChunks.docId,
        to: r.documents.id,
      }),
    },
    queries: {
      user: r.one.users({
        from: r.queries.userId,
        to: r.users.id,
      }),
      project: r.one.projects({
        from: r.queries.projectId,
        to: r.projects.id,
      }),
    },
  }),
);

// ==========================================
// 8. TypeScript Inferred Types
// ==========================================
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type RefreshToken = typeof refreshTokens.$inferSelect;
export type NewRefreshToken = typeof refreshTokens.$inferInsert;

export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;

export type Document = typeof documents.$inferSelect;
export type NewDocument = typeof documents.$inferInsert;

export type DocumentChunk = typeof documentChunks.$inferSelect;
export type NewDocumentChunk = typeof documentChunks.$inferInsert;

export type Query = typeof queries.$inferSelect;
export type NewQuery = typeof queries.$inferInsert;

export interface QuerySource {
  title: string;
  fileName: string;
  chunkIndex: number;
  text: string;
  score: number;
  pageStart?: number | null;
  pageEnd?: number | null;
}
