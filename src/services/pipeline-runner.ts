/**
 * Self-contained Node.js script executed inside an Upstash Box.
 * Uses official SDKs:
 * - sarvamai (SarvamAIClient for Document AI OCR on PDFs)
 * - @langchain/textsplitters (MarkdownTextSplitter for chunking)
 * - postgres (postgres.js for inserting document_chunks & updating documents)
 */
export const PIPELINE_RUNNER_SCRIPT = `import fs from "node:fs/promises";
import nodeFs from "node:fs";
import { SarvamAIClient } from "sarvamai";
import { MarkdownTextSplitter } from "@langchain/textsplitters";
import postgres from "postgres";

const EMBEDDING_DIMENSIONS = 1024;

async function main() {
  const documentId = process.env.DOCUMENT_ID;
  const downloadUrl = process.env.DOWNLOAD_URL;
  const userId = process.env.USER_ID || "";
  const projectId = process.env.PROJECT_ID || "";
  const fileName = process.env.FILE_NAME || "document";
  const mimeType = process.env.MIME_TYPE || "application/octet-stream";
  const sarvamApiKey = process.env.SARVAM_API_KEY;
  const databaseUrl = process.env.DATABASE_URL;

  if (!documentId || !downloadUrl || !databaseUrl) {
    throw new Error("Missing required DOCUMENT_ID, DOWNLOAD_URL, or DATABASE_URL");
  }

  const sql = postgres(databaseUrl);

  try {
    // 1. Download file from presigned Tigris URL
    console.log("[Pipeline] Downloading file from Tigris...");
    const downloadRes = await fetch(downloadUrl);
    if (!downloadRes.ok) {
      throw new Error(\`Failed to download file (\${downloadRes.status}): \${await downloadRes.text()}\`);
    }
    const buffer = Buffer.from(await downloadRes.arrayBuffer());
    console.log(\`[Pipeline] Download complete (\${buffer.length} bytes)\`);

    const MAX_FILE_SIZE = 25 * 1024 * 1024;
    if (buffer.length > MAX_FILE_SIZE) {
      throw new Error("Document exceeds 25MB size limit");
    }

    // 2. Extract page content (direct UTF-8 for .txt/.md, Sarvam Doc AI for .pdf)
    const pages = await extractPages(buffer, fileName, mimeType, sarvamApiKey);
    console.log(\`[Pipeline] Extracted \${pages.length} page(s)\`);

    // 3. Split each page into chunks using @langchain/textsplitters
    const splitter = new MarkdownTextSplitter({
      chunkSize: 1850,
      chunkOverlap: 350,
    });

    const chunks = [];
    for (const page of pages) {
      const text = (page.text || "").trim();
      if (!text) continue;
      const splitTexts = await splitter.splitText(text);
      for (let i = 0; i < splitTexts.length; i++) {
        const chunkText = splitTexts[i].trim();
        if (chunkText.length < 10) continue;
        chunks.push({
          page: page.pageNumber,
          chunkIndex: i,
          content: chunkText,
        });
      }
    }
    console.log(\`[Pipeline] Generated \${chunks.length} chunk(s)\`);

    // 4. Generate embeddings & insert into Postgres document_chunks
    if (chunks.length > 0) {
      console.log("[Pipeline] Generating embeddings and inserting into Postgres...");
      await sql\`DELETE FROM document_chunks WHERE doc_id = \${documentId}\`;

      const embeddings = await generateEmbeddingsBatch(chunks.map((c) => c.content));
      const userIds = chunks.map(() => userId);
      const projectIds = chunks.map(() => projectId);
      const docIds = chunks.map(() => documentId);
      const docNames = chunks.map(() => fileName);
      const pageNums = chunks.map((c) => c.page);
      const chunkIndices = chunks.map((c) => c.chunkIndex);
      const contents = chunks.map((c) => c.content);
      const vectors = embeddings.map((e) => "[" + e.join(",") + "]");

      await sql\`
        INSERT INTO document_chunks (
          user_id, project_id, doc_id, doc_name, page, chunk_index, content, embedding
        )
        SELECT * FROM unnest(
          \${sql.array(userIds)}::uuid[],
          \${sql.array(projectIds)}::uuid[],
          \${sql.array(docIds)}::uuid[],
          \${sql.array(docNames)}::text[],
          \${sql.array(pageNums)}::int[],
          \${sql.array(chunkIndices)}::int[],
          \${sql.array(contents)}::text[],
          \${sql.array(vectors)}::vector[]
        )
      \`;
      console.log(\`[Pipeline] Indexed \${chunks.length} chunks into Postgres\`);
    }

    // 5. Mark document as processed
    await sql\`
      UPDATE documents
      SET status = 'processed', chunk_count = \${chunks.length}, updated_at = now()
      WHERE id = \${documentId}
    \`;
    console.log(\`[Pipeline] Document \${documentId} marked as processed\`);
  } catch (err) {
    console.error("[Pipeline] Failed:", err);
    try {
      await sql\`
        UPDATE documents
        SET status = 'error', chunk_count = 0, updated_at = now()
        WHERE id = \${documentId}
      \`;
    } catch (dbErr) {
      console.error("[Pipeline] Failed to set error status in DB:", dbErr);
    }
    process.exit(1);
  } finally {
    await sql.end();
  }
}

async function extractPages(buffer, fileName, mimeType, sarvamApiKey) {
  const ext = fileName.split(".").pop()?.toLowerCase();
  if (ext === "txt" || ext === "md" || mimeType === "text/plain" || mimeType === "text/markdown") {
    const text = buffer.toString("utf-8").trim();
    if (!text) {
      throw new Error("Uploaded text/markdown file is empty");
    }
    return [{ pageNumber: 1, text }];
  }

  if (!sarvamApiKey) {
    throw new Error("SARVAM_API_KEY is required for PDF digitization");
  }

  const sarvam = new SarvamAIClient({ apiSubscriptionKey: sarvamApiKey });
  const tempPath = "input-" + Date.now() + "-" + fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
  await fs.writeFile(tempPath, buffer);
  let jobId;

  try {
    const parseRes = await sarvam.docAi.parse({
      file: [nodeFs.createReadStream(tempPath)],
      language: "en-IN",
    });
    jobId = parseRes.job_id;
  } finally {
    await fs.unlink(tempPath).catch(() => {});
  }

  if (!jobId) {
    throw new Error("No job_id returned by Sarvam Doc AI");
  }

  console.log(\`[Pipeline] Sarvam Doc AI job created: \${jobId}. Polling...\`);
  for (let attempt = 0; attempt < 60; attempt++) {
    await new Promise((r) => setTimeout(r, 2000));
    const statusRes = await sarvam.docAi.getStatus(jobId);
    if (statusRes.status === "completed" || statusRes.status === "partially_completed") {
      break;
    }
    if (statusRes.status === "failed" || statusRes.status === "rejected") {
      throw new Error(\`Sarvam Doc AI failed with status: \${statusRes.status}\`);
    }
  }

  const results = await sarvam.docAi.getResults(jobId);
  const rawPages =
    results.documents?.flatMap((d) => d.pages || []) || results.pages || [];

  const pages = rawPages
    .map((p, idx) => {
      if (!p) return null;
      const pageNumber = p.page_num ?? p.page_number ?? idx + 1;
      let text =
        typeof p.text === "string" && p.text.trim() ? p.text.trim() : "";

      if (!text && typeof p.content === "string" && p.content.trim()) {
        text = p.content.trim();
      }

      if (!text && Array.isArray(p.blocks)) {
        const parts = [];
        for (const b of p.blocks) {
          if (typeof b?.text === "string" && b.text.trim()) {
            parts.push(b.text.trim());
          } else if (typeof b?.content === "string" && b.content.trim()) {
            parts.push(b.content.trim());
          } else if (Array.isArray(b?.lines)) {
            parts.push(
              b.lines
                .map((l) => (typeof l === "string" ? l : l?.text || ""))
                .join(" "),
            );
          }
        }
        text = parts.filter(Boolean).join("\\n\\n");
      }

      text = text.replace(/<no_text>/gi, "").trim();
      return { pageNumber, text };
    })
    .filter((p) => p && p.text.length > 0);

  if (pages.length === 0) {
    console.error("[Pipeline] Sarvam results shape:", JSON.stringify(results).slice(0, 500));
    throw new Error("Sarvam Doc AI returned zero readable pages");
  }

  return pages;
}

async function generateEmbeddingsBatch(texts) {
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  if (openRouterKey) {
    const model = process.env.EMBEDDING_MODEL || "perplexity/pplx-embed-v2-context-0.6b";
    const batchSize = 50;
    const allEmbeddings = [];

    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      const res = await fetch("https://openrouter.ai/api/v1/embeddings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: \`Bearer \${openRouterKey}\`,
        },
        body: JSON.stringify({
          model,
          input: batch,
          input_type: "document",
        }),
      });
      if (!res.ok) {
        throw new Error(\`OpenRouter embedding failed (\${res.status}): \${await res.text()}\`);
      }
      const data = await res.json();
      const sorted = (data?.data || []).sort((a, b) => a.index - b.index);
      for (const item of sorted) {
        if (!Array.isArray(item?.embedding)) {
          throw new Error("OpenRouter returned invalid embedding payload");
        }
        allEmbeddings.push(item.embedding);
      }
    }
    return allEmbeddings;
  }

  const results = [];
  for (const text of texts) {
    results.push(await generateSingleEmbeddingFallback(text));
  }
  return results;
}

async function generateSingleEmbeddingFallback(text) {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (geminiKey) {
    const model = process.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-001";
    const res = await fetch(
      \`https://generativelanguage.googleapis.com/v1beta/models/\${model}:embedContent?key=\${encodeURIComponent(geminiKey)}\`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: { parts: [{ text }] },
          taskType: "RETRIEVAL_DOCUMENT",
          outputDimensionality: EMBEDDING_DIMENSIONS,
        }),
      },
    );
    if (!res.ok) {
      throw new Error(\`Gemini embedding failed (\${res.status}): \${await res.text()}\`);
    }
    const data = await res.json();
    if (Array.isArray(data?.embedding?.values)) {
      return data.embedding.values;
    }
  }

  const embeddingUrl = process.env.EMBEDDING_API_URL;
  const embeddingKey = process.env.EMBEDDING_API_KEY;
  if (embeddingUrl) {
    const res = await fetch(embeddingUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(embeddingKey ? { Authorization: \`Bearer \${embeddingKey}\` } : {}),
      },
      body: JSON.stringify({
        model: process.env.EMBEDDING_MODEL || "BAAI/bge-m3",
        input: text,
      }),
    });
    if (!res.ok) {
      throw new Error(\`Embedding API failed (\${res.status}): \${await res.text()}\`);
    }
    const data = await res.json();
    if (Array.isArray(data?.data?.[0]?.embedding)) {
      return data.data[0].embedding;
    }
  }

  throw new Error("No embedding provider configured (set GEMINI_API_KEY or EMBEDDING_API_URL)");
}

main().catch((err) => {
  console.error("[Pipeline] Uncaught error:", err);
  process.exit(1);
});
`;
