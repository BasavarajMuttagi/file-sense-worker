# FileSense Architecture & System Flow (v2)

This document provides a technical overview of the **FileSense Server** (`file-sense-worker` on `v2-architecture`), detailing its Node.js runtime, PostgreSQL + `pgvector` + `pg_textsearch` data layer, stateless/stateful cookie auth, and end-to-end RAG pipelines.

---

## 1. System Overview

```mermaid
flowchart TB
    subgraph ClientLayer["Client Layer (filesense-ui)"]
        Client["React 19 + Vite (credentials: include)"]
    end

    subgraph ServerLayer["API Server (Node.js + Hono v4)"]
        App["src/index.ts (@hono/node-server)"]
        AuthMW["requireAuth Middleware (JWT Cookie)"]
        Router["Routes (/auth, /projects, /documents, /api/upload, /webhooks/tigris, /queries)"]
    end

    subgraph DataLayer["Data & Storage Layer"]
        Postgres["PostgreSQL 18 (Cloud SQL / VPS)"]
        Tigris["Tigris Storage (S3-Compatible)"]
    end

    subgraph AILayer["AI & Embedding Services"]
        OpenRouter["OpenRouter (pplx-embed-v2-context-0.6b, 1024d)"]
        SarvamLLM["Sarvam AI (sarvam-105b)"]
    end

    subgraph ComputeLayer["Async Ingestion Sandbox (Upstash Ephemeral Box)"]
        Box["EphemeralBox (Node.js Container, 600s TTL)"]
        DocAI["Sarvam Doc AI (PDF OCR)"]
        Splitter["@langchain/textsplitters (MarkdownTextSplitter)"]
    end

    Client -->|HTTP + HttpOnly Cookies| App
    App --> AuthMW --> Router
    Router -->|Drizzle ORM + Hybrid RRF SQL| Postgres
    Router -->|Presigned URLs & Deletes| Tigris
    Router -->|Query Embedding| OpenRouter
    Router -->|SSE Synthesis| SarvamLLM
    Tigris -->|Webhook Events| Router
    Router -.->|Background Dispatch| Box
    Box -.->|Download File| Tigris
    Box -.->|OCR PDFs| DocAI
    Box -.->|Chunk Pages| Splitter
    Box -.->|Batch Embed Chunks| OpenRouter
    Box -.->|INSERT document_chunks + UPDATE status| Postgres
```

---

## 2. Directory Structure

```text
file-sense-worker/
├── src/
│   ├── index.ts                  # Hono app, CORS (credentials: true), route mounting, @hono/node-server
│   ├── types/
│   │   └── hono.ts               # AppEnv / AppVariables ({ userId })
│   ├── db/
│   │   ├── index.ts              # Drizzle ORM + postgres.js connection pool
│   │   └── schema.ts             # pgTable definitions (users, refresh_tokens, projects, documents, document_chunks, queries)
│   ├── middleware/
│   │   └── auth.ts               # requireAuth (reads access_token cookie or Bearer fallback)
│   ├── routes/
│   │   ├── auth.ts               # /auth/register, /login, /refresh, /logout, /me
│   │   ├── projects.ts           # Project CRUD + cascade delete
│   │   ├── documents.ts          # Document status polling & deletion
│   │   ├── upload.ts             # Presigned Tigris URL generation (.pdf, .txt, .md)
│   │   ├── queries.ts            # Hybrid RAG + Auto-Merging + Sarvam SSE streaming
│   │   └── webhooks/
│   │       └── tigris.ts         # OBJECT_CREATED / OBJECT_DELETED webhook handler
│   ├── services/
│   │   ├── auth.ts               # Web Crypto PBKDF2 password hashing, JWT sign/verify, cookie helpers
│   │   ├── box.ts                # Upstash EphemeralBox provisioning & cleanup
│   │   ├── embeddings.ts         # OpenRouter pplx-embed-v2-context-0.6b (+ Gemini/generic fallbacks)
│   │   ├── pipeline-runner.ts    # Self-contained ingestion script executed inside EphemeralBox
│   │   ├── search.ts             # Single-query pgvector HNSW + pg_textsearch BM25 RRF search
│   │   └── storage.ts            # Tigris presigned URLs & object removal
│   └── validators/               # Zod schemas for auth, projects, documents, upload, queries, webhooks
├── drizzle.config.ts             # Drizzle Kit (dialect: "postgresql")
├── package.json
└── tsconfig.json
```

---

## 3. Authentication Architecture

FileSense uses **stateless JWT access tokens** paired with **stateful revocable refresh tokens** in `HttpOnly` cookies:

* **Password Hashing:** Web Crypto `PBKDF2` (`SHA-256`, `100,000` iterations, 16-byte random salt, constant-time compare).
* **`access_token` cookie:** Signed `HS256` JWT (`15m` TTL), `httpOnly: true`, `sameSite: "Lax"`, `path: "/"`. Verified in memory by `requireAuth` with zero DB lookups.
* **`refresh_token` cookie:** 32-byte random token (`7d` TTL), `httpOnly: true`, `sameSite: "Lax"`, `path: "/auth"`. Stored as a SHA-256 hash in `refresh_tokens` so sessions can be rotated on `/auth/refresh` and revoked on `/auth/logout`.

---

## 4. Database Schema (`src/db/schema.ts`)

All relational, auth, vector, and BM25 data live in PostgreSQL:

* **`users`** — `id` (UUID), `email`, `password_hash`, `name`
* **`refresh_tokens`** — `id`, `user_id` (cascade), `token_hash`, `expires_at`, `revoked_at`
* **`projects`** — `id`, `user_id` (cascade), `title`, `description`
* **`documents`** — `id`, `project_id` (cascade), `title`, `file_name`, `mime_type`, `file_size`, `storage_url`, `chunk_count`, `status` (`created` | `processing` | `processed` | `error`)
* **`document_chunks`** — `id`, `user_id` (cascade), `project_id` (cascade), `doc_id` (cascade), `doc_name`, `page`, `chunk_index`, `content`, `embedding` (`vector(1024)`)
  * `chunks_embedding_hnsw_idx` — `USING hnsw (embedding vector_cosine_ops)`
  * `chunks_bm25_idx` — `USING bm25 (content) WITH (text_config = 'english', k1 = 1.2, b = 0.75)`
* **`queries`** — `id`, `user_id` (cascade), `project_id` (`set null`), `session_id`, `question`, `answer`, `sources` (`jsonb`)

---

## 5. Ingestion & RAG Query Flow

### Ingestion Pipeline (`src/services/pipeline-runner.ts`)
1. Client uploads `.pdf`, `.txt`, or `.md` ($\le 25$ MB) directly to Tigris via presigned `PUT` URL from `POST /api/upload`.
2. Tigris fires `OBJECT_CREATED` to `POST /webhooks/tigris`, which inserts the document (`status: "processing"`) and dispatches an **Upstash Ephemeral Box** (`600s` TTL, deleted in `finally`).
3. Inside the box:
   * `.txt` / `.md` files are read directly as UTF-8 (₹0).
   * `.pdf` files are parsed via `sarvam.docAi.parse()`, polling `getStatus()` and extracting page `blocks`.
   * Each page is split with `MarkdownTextSplitter` (`chunkSize: 1850`, `chunkOverlap: 350`).
   * Chunks are batch-embedded via OpenRouter (`perplexity/pplx-embed-v2-context-0.6b`, `input_type: "document"`, `1024` dims) and inserted into `document_chunks`.
   * `documents.status` is updated to `'processed'` with `chunk_count`.

### Query & Synthesis Flow (`src/routes/queries.ts` + `src/services/search.ts`)
1. Embed the query via OpenRouter (`input_type: "query"`).
2. Execute a single SQL CTE combining:
   * **`semantic_search`:** `embedding <=> $vector::vector ASC` (top 25 via HNSW)
   * **`keyword_search`:** `content <@> to_bm25query($query, 'chunks_bm25_idx') ASC` (top 25 via BM25)
   * **RRF Fusion:** `COALESCE(1.0 / (60 + rank), 0.0)` summed across both CTEs, returning top 15 chunks.
3. **Post-Retrieval Processing:**
   * Relative score cutoff (`>= 55%` of top RRF score), merged per `(docId, page)` and capped at top 5 pages.
   * **Auto-Merging:** If $\ge 2$ chunks from the same page matched, fetch all chunks for that page from Postgres in `chunkIndex` order.
4. **SSE Synthesis:** Stream `sources`, then stream `sarvam-105b` tokens (`token`), then persist to `queries` (skipping empty answers, and clearing `sources: []` if the answer contains no `[n]` citations) and emit `done`.
