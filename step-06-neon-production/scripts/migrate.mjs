import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const migrationsDir = path.join(rootDir, "db", "migrations");

export function loadLocalDevVars(filePath = path.join(rootDir, ".dev.vars")) {
  if (!existsSync(filePath)) return;
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

export async function runMigrations(client, dir = migrationsDir) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  const appliedResult = await client.query("SELECT filename FROM schema_migrations ORDER BY filename");
  const applied = new Set(appliedResult.rows.map((row) => row.filename));
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const newlyApplied = [];
  for (const filename of files) {
    if (applied.has(filename)) continue;
    const sql = readFileSync(path.join(dir, filename), "utf8");
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [filename]);
      await client.query("COMMIT");
      newlyApplied.push(filename);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }
  // Migration 005 creates the connector role without a password (passwords
  // are never committed). Set it here from the environment when provided.
  const connectorPassword = process.env.STEP06_CONNECTOR_PASSWORD?.trim() ?? "";
  if (connectorPassword) {
    if (!/^[A-Za-z0-9_\-+/=.:!#$%^&*]{12,256}$/.test(connectorPassword)) {
      throw new Error(
        "STEP06_CONNECTOR_PASSWORD contains unsupported characters or is too short (12+ chars, no quotes/spaces/semicolons).",
      );
    }
    const roleRes = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'step06_connector'");
    if (!roleRes.rows[0]) {
      throw new Error("step06_connector role does not exist yet; apply migration 005 first.");
    }
    await client.query(`ALTER ROLE step06_connector WITH LOGIN PASSWORD '${connectorPassword}'`);
  }

  return newlyApplied;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadLocalDevVars();
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    console.error("Set DATABASE_URL in .dev.vars or the environment before running migrations.");
    process.exit(1);
  }

  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err);
  });

  try {
    await client.connect();
    const applied = await runMigrations(client);
    if (applied.length === 0) {
      console.log("All migrations are already applied.");
    } else {
      console.log(`Applied migrations: ${applied.join(", ")}`);
    }
  } finally {
    await client.end().catch(() => {});
  }
}
