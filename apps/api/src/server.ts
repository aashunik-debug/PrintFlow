import { buildApp } from "./app.ts";
import { env } from "./config/env.ts";

const app = await buildApp();

try {
  await app.listen({ port: env.PORT, host: "0.0.0.0" });
  console.log(`PrintFlow API running on http://localhost:${env.PORT}`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
