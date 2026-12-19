import PgBoss from "pg-boss";
import { env } from "../config/env.ts";

export const DOC_CONVERT_QUEUE = "doc-convert-office";

let bossInstance: PgBoss | null = null;

export async function getQueue(): Promise<PgBoss> {
  if (!bossInstance) {
    bossInstance = new PgBoss({
      connectionString: env.DATABASE_URL,
      schema: "pgboss",
    });
    await bossInstance.start();
    await bossInstance.createQueue(DOC_CONVERT_QUEUE);
  }
  return bossInstance;
}

export async function stopQueue(): Promise<void> {
  if (bossInstance) {
    await bossInstance.stop();
    bossInstance = null;
  }
}
