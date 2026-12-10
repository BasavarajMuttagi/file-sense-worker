<div align="center">
  <img src="https://raw.githubusercontent.com/lucide-icons/lucide/main/icons/layers.svg" alt="FileSense Logo" width="64" height="64" />

  # FileSense

  **Document Intelligence & Hybrid RAG Engine (v2)**

  *A full-stack document intelligence platform powered by PostgreSQL (`pgvector` + `pg_textsearch` BM25), contextual embeddings, Sarvam AI, and stateless JWT + stateful cookie auth.*

  <br />

  [![Node.js](https://img.shields.io/badge/Node.js-22+-339933?logo=nodedotjs&logoColor=white&style=flat-square)](https://nodejs.org/)
  [![Hono](https://img.shields.io/badge/Hono-v4.13-E36002?logo=hono&logoColor=white&style=flat-square)](https://hono.dev/)
  [![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178C6?logo=typescript&logoColor=white&style=flat-square)](https://www.typescriptlang.org/)
  [![Drizzle ORM](https://img.shields.io/badge/ORM-Drizzle_v1--rc-C5F74F?logo=drizzle&logoColor=black&style=flat-square)](https://orm.drizzle.team/)
  [![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18_+_pgvector_+_BM25-4169E1?logo=postgresql&logoColor=white&style=flat-square)](https://www.postgresql.org/)
  [![Upstash Box](https://img.shields.io/badge/Compute-Upstash_Box_Sandbox-00E599?style=flat-square)](https://upstash.com/docs/box)
  [![Tigris Storage](https://img.shields.io/badge/Storage-Tigris_S3-FF4F81?style=flat-square)](https://www.tigrisdata.com/)
  [![OpenRouter](https://img.shields.io/badge/Embeddings-pplx--embed--v2--context--0.6b-6366F1?style=flat-square)](https://openrouter.ai/)
  [![Sarvam AI](https://img.shields.io/badge/AI-Sarvam_105B_+_DocAI-4A72FF?style=flat-square)](https://sarvam.ai/)

</div>

---

## 💡 What is FileSense?

**FileSense** is a multi-tenant document intelligence workspace and hybrid Retrieval-Augmented Generation (RAG) server. Built with **Hono** on **Node.js**, it consolidates relational state, auth sessions, dense vectors, and BM25 full-text search into a single **PostgreSQL 18** database (`pgvector` + `pg_textsearch`).

### Key Capabilities
1. **Single-Database Hybrid RAG (RRF):** Combines `pgvector` HNSW cosine similarity (`perplexity/pplx-embed-v2-context-0.6b`, 1024d) with native `pg_textsearch` BM25 (`USING bm25`, `k1=1.2, b=0.75`) via Reciprocal Rank Fusion (RRF).
2. **Auto-Merging Context Expansion:** Retrieves at the chunk level for precision, and automatically expands to the full page when $\ge 2$ chunks from the same page match.
3. **Serverless Ephemeral Ingestion:** Direct presigned uploads to Tigris S3 (`.pdf`, `.txt`, `.md`, up to 25 MB) trigger async processing inside **Upstash Ephemeral Box** containers using **Sarvam Doc AI** (for PDFs), direct UTF-8 reads (for `.txt`/`.md`), and **LangChain `MarkdownTextSplitter`**.
4. **Grounded SSE Synthesis:** Streams answers via **Sarvam AI (`sarvam-105b`)** with inline `[1]`, `[2]` citations—and automatically omits citations/sources when information is not found in the documents.
5. **Handwritten Cookie Auth:** Short-lived stateless JWT access tokens (`15m`) + revocable stateful refresh tokens (`7d`, SHA-256 hashed in Postgres) stored in `HttpOnly` cookies.

---

## 🏗️ System Architecture

```text
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│                                   CLIENT TIER (React 19 + Vite)                                  │
│   • Cookie Auth (AuthModal)   • Live SSE Streaming   • Inline Citations & Mermaid (on request)   │
└────────────────────────────────┬───────────────────────────────────────▲─────────────────────────┘
                                 │                                       │
                    [1] Presigned S3 Upload (PUT)              [6] SSE Stream (sources + tokens)
                                 │                                       │
                                 ▼                                       │
┌────────────────────────────────────────────────────────────────────────┴─────────────────────────┐
│                             API TIER (Node.js + Hono + @hono/node-server)                        │
│   • Handwritten JWT + Refresh Token Auth (/auth/*)   • Zod Validation   • CORS (credentials)     │
│   • Routes: /auth · /projects · /documents · /api/upload · /webhooks/tigris · /queries           │
└──────────────┬───────────────────────────────┬─────────────────────────▲─────────────────────────┘
               │                               │                         │
     [2] Drizzle ORM + SQL          [4] Hybrid RRF Query        [5] Context Prompt
       (Auth, Docs, Chunks)           (pgvector + pg_textsearch)         │
               ▼                               ▼                         ▼
┌──────────────────────────────────────────────────────────┐ ┌─────────────────────────────────────┐
│           POSTGRESQL 18 (Cloud SQL / VPS)                │ │         INFERENCE & OCR             │
│  • Relational: users, refresh_tokens, projects, docs     │ │  • Sarvam AI (sarvam-105b + DocAI)  │
│  • Hybrid RAG: document_chunks (HNSW + bm25 indexes)     │ │  • OpenRouter (pplx-embed-v2 1024d) │
└──────────────────────────────▲───────────────────────────┘ └───────────────────▲─────────────────┘
                               │                                                 │
                               └───────[3] EphemeralBox (pipeline-runner.mjs) ───┘
                                       Downloads from Tigris -> OCR/Read -> Split -> Embed -> Insert
```

---

## 🛠️ Tech Stack

| Layer | Technology | Purpose |
| :--- | :--- | :--- |
| **Runtime & Server** | Node.js 22+ · `hono` (`v4.13`) · `@hono/node-server` · `tsx` | HTTP routing, SSE streaming, CORS with credentials |
| **Auth** | `hono/jwt` · `hono/cookie` · Web Crypto (`PBKDF2` + `SHA-256`) | Stateless JWT access tokens (`15m`) + stateful refresh tokens (`7d`) |
| **Database** | PostgreSQL 18 + `drizzle-orm` (`postgres-js`) | Users, sessions, projects, documents, chunks, query history |
| **Vector & Lexical Search** | `pgvector` (`vector(1024)` HNSW) + `pg_textsearch` (`USING bm25`) | Single-query RRF hybrid search |
| **Embeddings** | OpenRouter (`perplexity/pplx-embed-v2-context-0.6b`) | 1024-dim contextual embeddings (`input_type: "query"` / `"document"`) |
| **OCR & Synthesis** | Sarvam AI (`sarvamai`) | `docAi.parse()` for PDFs + `sarvam-105b` for grounded SSE chat |
| **Chunking** | `@langchain/textsplitters` (`MarkdownTextSplitter`) | Standard markdown-aware chunking (`1850` chars, `350` overlap) |
| **Storage & Compute** | Tigris S3 (`@tigrisdata/storage`) + Upstash Box (`@upstash/box`) | Direct presigned uploads + isolated ingestion sandbox |

---

## 🚀 Getting Started

### 1. Prerequisites
* **Node.js 22+**
* **PostgreSQL 17/18** with extensions enabled:
  ```sql
  CREATE EXTENSION IF NOT EXISTS vector;
  CREATE EXTENSION IF NOT EXISTS pg_textsearch;
  ```
  *(On Google Cloud SQL, set the database flag `cloudsql.enable_pg_textsearch=on` before creating `pg_textsearch`.)*

### 2. Environment Variables (`.env`)
```env
PORT=8787
CORS_ORIGIN=http://localhost:5173
DATABASE_URL=postgresql://postgres:<PASSWORD>@<HOST>:5432/postgres?sslmode=require
JWT_SECRET=<64-char-hex-secret>

TIGRIS_STORAGE_ACCESS_KEY_ID=...
TIGRIS_STORAGE_SECRET_ACCESS_KEY=...
TIGRIS_STORAGE_ENDPOINT=https://t3.storage.dev
TIGRIS_STORAGE_BUCKET=...

UPSTASH_BOX_API_KEY=...
SARVAM_API_KEY=...
OPENROUTER_API_KEY=...
EMBEDDING_MODEL=perplexity/pplx-embed-v2-context-0.6b
```

### 3. Install, Push Schema & Run
```bash
npm install
npm run db:push
npm run dev
```

For local webhook testing with Tigris, expose port `8787` via Cloudflare Tunnel:
```bash
cloudflared tunnel --url http://localhost:8787
```
Set your Tigris bucket webhook URL to `https://<tunnel-domain>/webhooks/tigris`.

---

## 📡 API Endpoints

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Health check |
| `POST` | `/auth/register` | Public | Create account, set `access_token` & `refresh_token` cookies |
| `POST` | `/auth/login` | Public | Verify credentials, set auth cookies |
| `POST` | `/auth/refresh` | Cookie | Rotate stateful refresh token & issue new JWT |
| `POST` | `/auth/logout` | Cookie | Revoke refresh token in DB & clear cookies |
| `GET` | `/auth/me` | Required | Return authenticated user profile |
| `GET` / `POST` | `/projects` | Required | List or create projects |
| `GET` / `DELETE` | `/projects/:id` | Required | Get project details or cascade-delete project |
| `GET` | `/documents/project/:projectId` | Required | List documents & polling status (`processing` / `processed` / `error`) |
| `GET` / `DELETE` | `/documents/:id` | Required | Get document or delete document + storage object + chunks |
| `POST` | `/api/upload` | Required | Generate presigned Tigris PUT URL (`.pdf`, `.txt`, `.md`, $\le 25$ MB) |
| `POST` | `/webhooks/tigris` | Webhook | Handle `OBJECT_CREATED` / `OBJECT_DELETED` events |
| `POST` | `/queries` | Required | Hybrid RAG query (SSE stream or JSON) |
| `GET` | `/queries` | Required | Paginated query history for a session |
| `GET` | `/queries/sessions` | Required | List chat sessions for a project |
