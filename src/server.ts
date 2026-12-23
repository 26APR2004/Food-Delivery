import { buildApp } from "./app";
import { initializeDatabase, pool } from "./database/connection";

async function main() {
  await initializeDatabase();
  const app = buildApp();
  app.addHook("onClose", async () => { await pool.end(); });
  await app.listen({ port: 3000, host: "127.0.0.1" });
}

main().catch(async error => {
  console.error(error);
  await pool.end();
  process.exitCode = 1;
});
