import { and, asc, desc, eq, lt, or } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { SarvamAIClient } from "sarvamai";

import { documentChunks, documents, getDb, projects, queries } from "../db/index.js";
import { requireAuth } from "../middleware/auth.js";
import { generateEmbedding } from "../services/embeddings.js";
import { hybridSearchChunks } from "../services/search.js";
import type { AppEnv } from "../types/hono.js";
import {
  type ChatMessage,
  createQuerySchema,
  listQueriesQuerySchema,
  queryIdParamSchema,
} from "../validators/query.js";

const queriesRoute = new Hono<AppEnv>();

queriesRoute.use("*", requireAuth);

interface SourceItem {
  id: string;
  docId: string;
  docName: string;
  page: number;
  pageStart: number;
  pageEnd: number;
  chunkIndex: number;
  snippet: string;
  score?: number;
}

const defaultPrompt = `You are FileSense AI, a precision research assistant answering questions using ONLY the provided numbered sources.

Rules:
1. Grounding: Answer strictly using facts from the Sources. If the sources do not contain sufficient information to answer the question, state clearly that the information is not available in the provided documents and do NOT include bracket citations (such as [1], [2]). Never speculate or extrapolate.
2. Inline Citations: When answering from the Sources, include inline bracket citations (e.g., [1], [2]) directly after claims, referencing the numbered sources.
3. Conciseness: Be direct, clear, and structured (using bullet points or concise paragraphs). Do not generate diagrams or code blocks unless the user explicitly requests one.`;

function resolveFinalSources<T>(answer: string, sources: T[]): T[] {
  return /\[\d+\]/.test(answer) ? sources : [];
}

function buildChatMessages(
  systemPrompt: string,
  history: ChatMessage[] | undefined,
  question: string,
  contextText: string,
): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  const messages: Array<{
    role: "system" | "user" | "assistant";
    content: string;
  }> = [{ role: "system", content: systemPrompt }];

  if (history && history.length > 0) {
    const recent = history.slice(-6);
    for (const msg of recent) {
      messages.push({
        role: msg.role,
        content: msg.content,
      });
    }
  }

  messages.push({
    role: "user",
    content: `Query: ${question}\n\nSources:\n${contextText}\n\nAnswer the user's question directly with inline citations [1], [2] based strictly on the sources:`,
  });

  return messages;
}

async function* streamSarvamChatCompletion(
  question: string,
  contextText: string,
  apiKey: string,
  customSystemInstruction?: string,
  history?: ChatMessage[],
): AsyncGenerator<string, void, unknown> {
  const client = new SarvamAIClient({ apiSubscriptionKey: apiKey });
  const systemPrompt = customSystemInstruction?.trim()
    ? `${defaultPrompt}\n\nAdditional System Instructions:\n${customSystemInstruction.trim()}`
    : defaultPrompt;

  const messages = buildChatMessages(
    systemPrompt,
    history,
    question,
    contextText,
  );

  const stream = await client.chat.completions({
    model: "sarvam-105b",
    messages,
    temperature: 0.5,
    max_tokens: 4096,
    stream: true,
  });

  for await (const chunk of stream) {
    const delta = chunk.choices?.[0]?.delta?.content;
    if (typeof delta === "string" && delta) {
      yield delta;
    }
  }
}

async function callSarvamChatCompletion(
  question: string,
  contextText: string,
  apiKey: string,
  customSystemInstruction?: string,
  history?: ChatMessage[],
): Promise<string> {
  const client = new SarvamAIClient({ apiSubscriptionKey: apiKey });
  const systemPrompt = customSystemInstruction?.trim()
    ? `${defaultPrompt}\n\nAdditional System Instructions:\n${customSystemInstruction.trim()}`
    : defaultPrompt;

  const messages = buildChatMessages(
    systemPrompt,
    history,
    question,
    contextText,
  );

  const response = await client.chat.completions({
    model: "sarvam-105b",
    messages,
    temperature: 0.5,
    max_tokens: 4096,
  });

  const content = response.choices?.[0]?.message?.content;
  return typeof content === "string" ? content.trim() : "";
}

function normalizeRrfScore(rawScore: number): number {
  if (rawScore <= 0) return 0;
  if (rawScore >= 0.2) return Math.min(1, Math.round(rawScore * 100) / 100);
  const maxRrf = 2 / 61;
  const singleRank1 = 1 / 61;
  if (rawScore >= singleRank1) {
    const ratio = Math.min(
      1,
      (rawScore - singleRank1) / (maxRrf - singleRank1),
    );
    return Math.round((0.8 + ratio * 0.18) * 100) / 100;
  }
  const ratio = Math.max(0, rawScore / singleRank1);
  return Math.round((0.6 + ratio * 0.2) * 100) / 100;
}

queriesRoute.post("/", async (c) => {
  const userId = c.get("userId");

  const body = await c.req.json();
  const parsed = createQuerySchema.safeParse(body);
  if (!parsed.success) {
    throw new HTTPException(400, {
      message: parsed.error.issues[0]?.message ?? "Invalid query payload",
    });
  }

  const {
    question,
    projectId,
    sessionId,
    systemInstruction,
    systemPrompt,
    stream: requestStream,
    history,
  } = parsed.data;

  const finalSessionId = sessionId || crypto.randomUUID();

  const shouldStream =
    requestStream === true ||
    c.req.header("Accept")?.includes("text/event-stream") ||
    c.req.query("stream") === "true";

  const db = getDb();

  const pureGreetingRegex =
    /^(hello|hi|hey|hiya|greetings|good morning|good afternoon|good evening|howdy|hola|yo|sup|what's up|whats up|who are you|what are you|what can you do)[\s!.,?]*$/i;
  const isGreeting = pureGreetingRegex.test(question.trim());

  let searchQueryText = question;
  if (history && history.length > 0 && question.trim().length < 35) {
    const lastUserTurn = [...history].reverse().find((h) => h.role === "user");
    if (lastUserTurn?.content) {
      searchQueryText = `${lastUserTurn.content} ${question}`;
    }
  }

  let projectDescription: string | null = null;
  let hasDocuments = true;
  let precomputedEmbedding: number[] | null = null;

  const [projectRows, existingDocsRows, embeddingResult] = await Promise.all([
    projectId
      ? db
          .select({ id: projects.id, description: projects.description })
          .from(projects)
          .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
          .limit(1)
      : Promise.resolve(null),
    projectId
      ? db
          .select({ id: documents.id })
          .from(documents)
          .where(eq(documents.projectId, projectId))
          .limit(1)
      : Promise.resolve(null),
    !isGreeting
      ? generateEmbedding(searchQueryText, "RETRIEVAL_QUERY").catch((err) => {
          console.warn("Embedding generation failed, falling back to FTS:", err);
          return null;
        })
      : Promise.resolve(null),
  ]);

  if (projectId) {
    const project = projectRows?.[0];
    if (!project) {
      throw new HTTPException(404, { message: "Project not found" });
    }
    projectDescription = project.description;
    hasDocuments = (existingDocsRows?.length ?? 0) > 0;
  }
  precomputedEmbedding = embeddingResult;

  if (isGreeting) {
    const greetingAnswer = hasDocuments
      ? "Hello! How can I help you explore the documents in this project today? Feel free to ask about any specific topics, summarize sections, or extract technical details with verified page citations."
      : "Hello! Welcome to FileSense. No documents have been uploaded to this project yet. Please upload or attach documents (such as PDF, DOCX, or text files) to get started, and I'll be happy to help answer your questions with verified citations.";

    if (shouldStream) {
      return streamSSE(c, async (stream) => {
        await stream.writeSSE({
          event: "sources",
          data: JSON.stringify([]),
        });
        await stream.writeSSE({
          event: "token",
          data: JSON.stringify({ text: greetingAnswer }),
        });

        try {
          const [queryRecord] = await db
            .insert(queries)
            .values({
              userId,
              projectId: projectId ?? null,
              sessionId: finalSessionId,
              question: question.trim(),
              answer: greetingAnswer,
              sources: [],
            })
            .returning();

          await stream.writeSSE({
            event: "done",
            data: JSON.stringify({
              id: queryRecord?.id ?? null,
              answer: greetingAnswer,
            }),
          });
        } catch (dbErr) {
          console.error("Failed to save greeting query to DB:", dbErr);
          await stream.writeSSE({
            event: "done",
            data: JSON.stringify({
              id: null,
              answer: greetingAnswer,
            }),
          });
        }
      });
    }

    const [queryRecord] = await db
      .insert(queries)
      .values({
        userId,
        projectId: projectId ?? null,
        sessionId: finalSessionId,
        question: question.trim(),
        answer: greetingAnswer,
        sources: [],
      })
      .returning();

    return c.json(
      {
        id: queryRecord?.id ?? crypto.randomUUID(),
        question: question.trim(),
        answer: greetingAnswer,
        sources: [],
        createdAt: queryRecord?.createdAt ?? new Date(),
      },
      201,
    );
  }

  let retrievedChunks: SourceItem[] = [];

  try {
    const results = await hybridSearchChunks({
      userId,
      projectId: projectId ?? undefined,
      queryText: searchQueryText,
      queryEmbedding: precomputedEmbedding,
      limit: 15,
    });

    retrievedChunks = results.map((r) => ({
      id: r.id,
      docId: r.docId,
      docName: r.docName,
      page: r.page,
      pageStart: r.page,
      pageEnd: r.page,
      chunkIndex: r.chunkIndex,
      snippet: r.snippet,
      score: r.score,
    }));
  } catch (err) {
    console.error("Postgres hybrid search failed:", err);
  }

  // 1. Relative RRF score cutoff to drop weak/unrelated chunks
  const topScore = retrievedChunks[0]?.score ?? 0;
  const relevantChunks =
    topScore > 0
      ? retrievedChunks.filter((c) => (c.score ?? 0) >= topScore * 0.55)
      : retrievedChunks;

  // 2. Merge chunks from the same (docId, page) in chunkIndex order so we keep full page context
  const pageGroups = new Map<string, SourceItem[]>();
  for (const chunk of relevantChunks) {
    const pageKey = `${chunk.docId}#page${chunk.page}`;
    const list = pageGroups.get(pageKey) ?? [];
    list.push(chunk);
    pageGroups.set(pageKey, list);
  }

  const mergedPages: SourceItem[] = [];
  for (const group of pageGroups.values()) {
    group.sort((a, b) => a.chunkIndex - b.chunkIndex);
    const first = group[0]!;
    const bestScore = Math.max(...group.map((g) => g.score ?? 0));
    const mergedSnippet = group
      .map((g) => g.snippet.trim())
      .filter(Boolean)
      .join("\n\n...\n\n");

    mergedPages.push({
      ...first,
      snippet: mergedSnippet,
      score: bestScore,
    });
  }

  mergedPages.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const selectedChunks = mergedPages.slice(0, 5);

  // 3. Auto-Merging: if >= 2 chunks from the same page matched, expand to full page text in parallel
  await Promise.all(
    selectedChunks.map(async (pageItem) => {
      const pageKey = `${pageItem.docId}#page${pageItem.page}`;
      const matchedCount = pageGroups.get(pageKey)?.length ?? 0;
      if (matchedCount >= 2 && pageItem.docId) {
        const fullPageChunks = await db
          .select({ content: documentChunks.content })
          .from(documentChunks)
          .where(
            and(
              eq(documentChunks.docId, pageItem.docId),
              eq(documentChunks.page, pageItem.page),
            ),
          )
          .orderBy(asc(documentChunks.chunkIndex));

        if (fullPageChunks.length > 0) {
          const combined = fullPageChunks.map((c) => c.content.trim()).join("\n\n");
          pageItem.snippet = combined.slice(0, 8000);
        }
      }
    }),
  );

  selectedChunks.sort((a, b) => {
    if (a.docId !== b.docId) return a.docId.localeCompare(b.docId);
    return a.page - b.page;
  });

  const notFoundMessage = hasDocuments
    ? "I couldn't find relevant information in the provided documents to answer your question. Try rephrasing or asking something covered in your documents."
    : "No documents have been uploaded to this project yet. Please upload or attach documents first so I can analyze them and answer your questions.";

  if (selectedChunks.length === 0) {
    if (shouldStream) {
      return streamSSE(c, async (stream) => {
        await stream.writeSSE({
          event: "sources",
          data: JSON.stringify([]),
        });
        await stream.writeSSE({
          event: "token",
          data: JSON.stringify({ text: notFoundMessage }),
        });

        try {
          const [queryRecord] = await db
            .insert(queries)
            .values({
              userId,
              projectId: projectId ?? null,
              sessionId: finalSessionId,
              question: question.trim(),
              answer: notFoundMessage,
              sources: [],
            })
            .returning();

          await stream.writeSSE({
            event: "done",
            data: JSON.stringify({
              id: queryRecord?.id ?? null,
              answer: notFoundMessage,
            }),
          });
        } catch (dbErr) {
          console.error("Failed to save zero-match query to DB:", dbErr);
          await stream.writeSSE({
            event: "done",
            data: JSON.stringify({
              id: null,
              answer: notFoundMessage,
            }),
          });
        }
      });
    }

    const [queryRecord] = await db
      .insert(queries)
      .values({
        userId,
        projectId: projectId ?? null,
        sessionId: finalSessionId,
        question: question.trim(),
        answer: notFoundMessage,
        sources: [],
      })
      .returning();

    return c.json(
      {
        id: queryRecord?.id ?? crypto.randomUUID(),
        question: question.trim(),
        answer: notFoundMessage,
        sources: [],
        createdAt: queryRecord?.createdAt ?? new Date(),
      },
      201,
    );
  }

  const mappedSources = selectedChunks.map((s) => ({
    docId: s.docId,
    title: s.docName,
    fileName: s.docName,
    page: s.page,
    pageStart: s.pageStart,
    pageEnd: s.pageEnd,
    chunkIndex: s.chunkIndex,
    excerpt:
      s.snippet.length > 150 ? s.snippet.slice(0, 150) + "..." : s.snippet,
    text: s.snippet,
    score: normalizeRrfScore(s.score ?? 0),
  }));

  const contextText = selectedChunks
    .map(
      (s, idx) =>
        `[${idx + 1}] From ${s.docName}, Page ${s.page}:\n${s.snippet}`,
    )
    .join("\n\n");

  const instructionToPass =
    systemInstruction || systemPrompt || projectDescription || undefined;

  const sarvamApiKey = process.env.SARVAM_API_KEY;

  if (shouldStream) {
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({
        event: "sources",
        data: JSON.stringify(mappedSources),
      });

      let fullAnswer = "";

      if (sarvamApiKey) {
        try {
          const streamGen = streamSarvamChatCompletion(
            question,
            contextText,
            sarvamApiKey,
            instructionToPass,
            history,
          );

          for await (const token of streamGen) {
            fullAnswer += token;
            await stream.writeSSE({
              event: "token",
              data: JSON.stringify({ text: token }),
            });
          }
        } catch (llmErr) {
          console.error("[Sarvam SSE Stream Error]:", llmErr);
        }
      }

      if (!fullAnswer.trim()) {
        fullAnswer = `Based on your indexed documents, here are the most relevant excerpts:\n\n${selectedChunks
          .map(
            (s, i) => `[${i + 1}] ${s.docName} (Page ${s.page}): ${s.snippet}`,
          )
          .join("\n\n")}`;
        await stream.writeSSE({
          event: "token",
          data: JSON.stringify({ text: fullAnswer }),
        });
      }

      const finalSources = resolveFinalSources(fullAnswer, mappedSources);

      try {
        let savedId: string | null = null;
        if (fullAnswer.trim().length > 0) {
          const [queryRecord] = await db
            .insert(queries)
            .values({
              userId,
              projectId: projectId ?? null,
              sessionId: finalSessionId,
              question: question.trim(),
              answer: fullAnswer,
              sources: finalSources,
            })
            .returning();
          savedId = queryRecord?.id ?? null;
        }

        await stream.writeSSE({
          event: "done",
          data: JSON.stringify({
            id: savedId,
            sessionId: finalSessionId,
            answer: fullAnswer,
            sources: finalSources,
          }),
        });
      } catch (dbErr) {
        console.error("Failed to save streamed query to DB:", dbErr);
        await stream.writeSSE({
          event: "done",
          data: JSON.stringify({
            id: null,
            sessionId: finalSessionId,
            answer: fullAnswer,
            sources: finalSources,
          }),
        });
      }
    });
  }

  let answer = "";

  if (sarvamApiKey) {
    try {
      answer = await callSarvamChatCompletion(
        question,
        contextText,
        sarvamApiKey,
        instructionToPass,
        history,
      );
    } catch (llmErr) {
      console.error("Sarvam synthesis error:", llmErr);
    }
  }

  if (!answer) {
    answer = `Based on your indexed documents, here are the most relevant excerpts:\n\n${selectedChunks
      .map((s, i) => `[${i + 1}] ${s.docName} (Page ${s.page}): ${s.snippet}`)
      .join("\n\n")}`;
  }

  const finalSources = resolveFinalSources(answer, mappedSources);

  const [queryRecord] = await db
    .insert(queries)
    .values({
      userId,
      projectId: projectId ?? null,
      sessionId: finalSessionId,
      question: question.trim(),
      answer,
      sources: finalSources,
    })
    .returning();

  return c.json(
    {
      id: queryRecord?.id ?? crypto.randomUUID(),
      sessionId: finalSessionId,
      question: queryRecord?.question ?? question.trim(),
      answer: queryRecord?.answer ?? answer,
      sources: queryRecord?.sources ?? mappedSources,
      createdAt: queryRecord?.createdAt ?? new Date(),
    },
    201,
  );
});

queriesRoute.get("/", async (c) => {
  const userId = c.get("userId");

  const queryParams = c.req.query();
  const parsed = listQueriesQuerySchema.safeParse(queryParams);
  if (!parsed.success) {
    throw new HTTPException(400, {
      message: parsed.error.issues[0]?.message ?? "Invalid query parameters",
    });
  }

  const { projectId, sessionId, limit = 20, before } = parsed.data;
  const db = getDb();

  if (projectId) {
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
      .limit(1);

    if (!project) {
      throw new HTTPException(404, { message: "Project not found" });
    }
  }

  const conditions = [eq(queries.userId, userId)];
  if (projectId) {
    conditions.push(eq(queries.projectId, projectId));
  }
  if (sessionId) {
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        sessionId,
      );
    const sessionCond = isUuid
      ? or(eq(queries.sessionId, sessionId), eq(queries.id, sessionId))
      : eq(queries.sessionId, sessionId);
    if (sessionCond) {
      conditions.push(sessionCond);
    }
  }

  if (before) {
    const beforeDate = new Date(
      isNaN(Number(before)) ? before : Number(before),
    );
    if (!isNaN(beforeDate.getTime())) {
      conditions.push(lt(queries.createdAt, beforeDate));
    }
  }

  const fetchLimit = Math.min(limit, 100);
  const qs = await db
    .select({
      id: queries.id,
      sessionId: queries.sessionId,
      question: queries.question,
      answer: queries.answer,
      sources: queries.sources,
      projectId: queries.projectId,
      createdAt: queries.createdAt,
    })
    .from(queries)
    .where(and(...conditions))
    .orderBy(desc(queries.createdAt))
    .limit(fetchLimit + 1);

  let hasMore = false;
  if (qs.length > fetchLimit) {
    hasMore = true;
    qs.pop();
  }

  const chronological = [...qs].reverse();

  return c.json({
    queries: chronological,
    hasMore,
    nextCursor: qs.length > 0 ? (qs[qs.length - 1]?.createdAt ?? null) : null,
  });
});

queriesRoute.get("/sessions", async (c) => {
  const userId = c.get("userId");

  const projectId = c.req.query("projectId");
  if (!projectId) {
    throw new HTTPException(400, { message: "projectId is required" });
  }

  const db = getDb();

  const rawQueries = await db
    .select({
      id: queries.id,
      sessionId: queries.sessionId,
      question: queries.question,
      createdAt: queries.createdAt,
      updatedAt: queries.updatedAt,
    })
    .from(queries)
    .where(and(eq(queries.userId, userId), eq(queries.projectId, projectId)))
    .orderBy(desc(queries.createdAt));

  const sessionMap = new Map<
    string,
    {
      sessionId: string;
      title: string;
      createdAt: string;
      updatedAt: string;
      messageCount: number;
    }
  >();

  for (const q of rawQueries) {
    const sId = q.sessionId || q.id;
    const existing = sessionMap.get(sId);
    const qCreatedAtStr =
      q.createdAt instanceof Date
        ? q.createdAt.toISOString()
        : String(q.createdAt);
    const qUpdatedAtStr =
      q.updatedAt instanceof Date ? q.updatedAt.toISOString() : qCreatedAtStr;

    if (!existing) {
      sessionMap.set(sId, {
        sessionId: sId,
        title: q.question,
        createdAt: qCreatedAtStr,
        updatedAt: qUpdatedAtStr,
        messageCount: 1,
      });
    } else {
      existing.messageCount += 1;
      existing.title = q.question;
      if (
        new Date(qCreatedAtStr).getTime() <
        new Date(existing.createdAt).getTime()
      ) {
        existing.createdAt = qCreatedAtStr;
      }
    }
  }

  const sessions = Array.from(sessionMap.values()).sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );

  return c.json({ sessions });
});

queriesRoute.get("/:id", async (c) => {
  const userId = c.get("userId");

  const paramParsed = queryIdParamSchema.safeParse({ id: c.req.param("id") });
  if (!paramParsed.success) {
    throw new HTTPException(400, {
      message: paramParsed.error.issues[0]?.message ?? "Invalid query ID",
    });
  }

  const db = getDb();
  const [queryRecord] = await db
    .select()
    .from(queries)
    .where(and(eq(queries.id, paramParsed.data.id), eq(queries.userId, userId)))
    .limit(1);

  if (!queryRecord) {
    throw new HTTPException(404, { message: "Query not found" });
  }

  return c.json(queryRecord);
});

export default queriesRoute;
