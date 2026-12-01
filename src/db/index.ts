import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { relations } from "./schema.js";

let cachedDb: ReturnType<typeof drizzle<typeof relations>> | null = null;
let cachedUrl: string | null = null;

export function getDb(databaseUrl = process.env.DATABASE_URL) {
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not configured");
  }

  if (cachedDb && cachedUrl === databaseUrl) {
    return cachedDb;
  }

  const client = postgres(databaseUrl);
  cachedDb = drizzle({ client, relations });
  cachedUrl = databaseUrl;
  return cachedDb;
}

export * from "./schema.js";
export default getDb;
