import { sql } from "drizzle-orm";

import { documentChunks, getDb } from "../db/index.js";

export interface RetrievedChunk {
  id: string;
  docId: string;
  docName: string;
  page: number;
  chunkIndex: number;
  snippet: string;
  score: number;
}

/**
 * Hybrid search over Postgres document_chunks using pgvector (cosine HNSW) + pg_textsearch (BM25)
 * merged with Reciprocal Rank Fusion (RRF). Falls back to BM25-only if no queryEmbedding is provided.
 */
export async function hybridSearchChunks(params: {
  userId: string;
  projectId?: string;
  queryText: string;
  queryEmbedding?: number[] | null;
  limit?: number;
}): Promise<RetrievedChunk[]> {
  const { userId, projectId, queryText, queryEmbedding, limit = 15 } = params;
  const db = getDb();

  const projectFilter = projectId
    ? sql`AND project_id = ${projectId}`
    : sql``;

  if (queryEmbedding && queryEmbedding.length > 0) {
    const vectorLiteral = `[${queryEmbedding.join(",")}]`;
    const k = 60;

    const rows = await db.execute<{
      id: string;
      doc_id: string;
      doc_name: string;
      page: number;
      chunk_index: number;
      content: string;
      score: number;
    }>(sql`
      WITH semantic_search AS (
        SELECT id, ROW_NUMBER() OVER (ORDER BY embedding <=> ${vectorLiteral}::vector ASC) AS rank
        FROM ${documentChunks}
        WHERE user_id = ${userId} ${projectFilter}
        ORDER BY embedding <=> ${vectorLiteral}::vector ASC
        LIMIT 25
      ),
      keyword_search AS (
        SELECT id, ROW_NUMBER() OVER (ORDER BY content <@> to_bm25query(${queryText}, 'chunks_bm25_idx') ASC) AS rank
        FROM ${documentChunks}
        WHERE user_id = ${userId} ${projectFilter}
        ORDER BY content <@> to_bm25query(${queryText}, 'chunks_bm25_idx') ASC
        LIMIT 25
      )
      SELECT
        c.id,
        c.doc_id,
        c.doc_name,
        c.page,
        c.chunk_index,
        c.content,
        (
          COALESCE(1.0 / (${k} + semantic_search.rank), 0.0) +
          COALESCE(1.0 / (${k} + keyword_search.rank), 0.0)
        )::float AS score
      FROM semantic_search
      FULL OUTER JOIN keyword_search ON semantic_search.id = keyword_search.id
      JOIN ${documentChunks} c ON c.id = COALESCE(semantic_search.id, keyword_search.id)
      ORDER BY score DESC
      LIMIT ${limit}
    `);

    return rows.map((r) => ({
      id: r.id,
      docId: r.doc_id,
      docName: r.doc_name,
      page: r.page,
      chunkIndex: r.chunk_index,
      snippet: r.content,
      score: Number(r.score) || 0,
    }));
  }

  // Fallback: pg_textsearch BM25 only when no embedding vector is supplied
  const rows = await db.execute<{
    id: string;
    doc_id: string;
    doc_name: string;
    page: number;
    chunk_index: number;
    content: string;
    score: number;
  }>(sql`
    SELECT
      id,
      doc_id,
      doc_name,
      page,
      chunk_index,
      content,
      (-(content <@> to_bm25query(${queryText}, 'chunks_bm25_idx')))::float AS score
    FROM ${documentChunks}
    WHERE user_id = ${userId} ${projectFilter}
    ORDER BY content <@> to_bm25query(${queryText}, 'chunks_bm25_idx') ASC
    LIMIT ${limit}
  `);

  return rows.map((r) => ({
    id: r.id,
    docId: r.doc_id,
    docName: r.doc_name,
    page: r.page,
    chunkIndex: r.chunk_index,
    snippet: r.content,
    score: Number(r.score) || 0,
  }));
}
