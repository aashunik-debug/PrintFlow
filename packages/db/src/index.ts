import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema.js";

export function createDb(connectionString: string) {
  const pool = new Pool({ connectionString, max: 20 });
  return { db: drizzle(pool, { schema }), pool };
}

export * from "./schema.js";
