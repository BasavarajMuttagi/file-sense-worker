export const EMBEDDING_DIMENSIONS = 1024;
export const DEFAULT_OPENROUTER_EMBEDDING_MODEL =
  "perplexity/pplx-embed-v2-context-0.6b";

export async function generateEmbedding(
  text: string,
  taskType: "RETRIEVAL_QUERY" | "RETRIEVAL_DOCUMENT" = "RETRIEVAL_QUERY",
): Promise<number[] | null> {
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  if (openRouterKey) {
    const model =
      process.env.EMBEDDING_MODEL || DEFAULT_OPENROUTER_EMBEDDING_MODEL;
    const inputType = taskType === "RETRIEVAL_QUERY" ? "query" : "document";

    const res = await fetch("https://openrouter.ai/api/v1/embeddings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${openRouterKey}`,
      },
      body: JSON.stringify({
        model,
        input: text,
        input_type: inputType,
      }),
    });

    if (!res.ok) {
      throw new Error(
        `OpenRouter embedding failed (${res.status}): ${await res.text()}`,
      );
    }

    const data = (await res.json()) as {
      data?: Array<{ embedding?: number[] }>;
    };
    return data.data?.[0]?.embedding ?? null;
  }

  const geminiKey = process.env.GEMINI_API_KEY;
  if (geminiKey) {
    const model = process.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-001";
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: { parts: [{ text }] },
          taskType,
          outputDimensionality: EMBEDDING_DIMENSIONS,
        }),
      },
    );

    if (!res.ok) {
      throw new Error(
        `Gemini embedding failed (${res.status}): ${await res.text()}`,
      );
    }

    const data = (await res.json()) as {
      embedding?: { values?: number[] };
    };
    return data.embedding?.values ?? null;
  }

  const embeddingUrl = process.env.EMBEDDING_API_URL;
  const embeddingKey = process.env.EMBEDDING_API_KEY;
  if (embeddingUrl) {
    const res = await fetch(embeddingUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(embeddingKey ? { Authorization: `Bearer ${embeddingKey}` } : {}),
      },
      body: JSON.stringify({
        model: process.env.EMBEDDING_MODEL || DEFAULT_OPENROUTER_EMBEDDING_MODEL,
        input: text,
      }),
    });

    if (!res.ok) {
      throw new Error(
        `Embedding API failed (${res.status}): ${await res.text()}`,
      );
    }

    const data = (await res.json()) as {
      data?: Array<{ embedding?: number[] }>;
    };
    return data.data?.[0]?.embedding ?? null;
  }

  return null;
}
