import "dotenv/config";
import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is missing from .env");
}

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export async function initializeDatabase() {
  const schema = await readFile(join(__dirname, "schema.sql"), "utf8");
  await pool.query(schema);
}
