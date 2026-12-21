import { buildApp } from "./app.ts";
import { env } from "./config/env.ts";

const app = await buildApp();

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "Graceful shutdown started");
  const forceExit = setTimeout(() => {
    app.log.error("Graceful shutdown timed out after 10s, forcing exit");
    process.exit(1);
  }, 10_000);
  forceExit.unref();
  try {
    await app.close();
    clearTimeout(forceExit);
    process.exit(0);
  } catch (err) {
    app.log.error(err, "Error during graceful shutdown");
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (reason) => {
  app.log.error({ err: reason }, "Unhandled promise rejection");
});
process.on("uncaughtException", (err) => {
  app.log.fatal({ err }, "Uncaught exception — initiating graceful shutdown");
  void shutdown("uncaughtException");
});

try {
  await app.listen({ port: env.PORT, host: "0.0.0.0" });
  console.log(`PrintFlow API running on http://localhost:${env.PORT}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
