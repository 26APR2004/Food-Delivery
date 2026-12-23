import { initializeDatabase, pool } from "./connection";

async function migrate() {
  try {
    await initializeDatabase();
    console.log("Tomato Live database tables are ready.");
  } finally {
    await pool.end();
  }
}

migrate().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
