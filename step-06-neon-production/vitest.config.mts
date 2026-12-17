import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The live Postgres suite in sales.test.ts needs the CommonJS pg driver,
// which the Workers test runner cannot load (extensionless relative
// requires fail in its fallback loader). sales.test.ts uses no Workerd
// APIs, so it runs in a plain Node project where pg loads natively; every
// other suite stays in the Workers project, unchanged.
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            config: true,
          }),
        ],
        test: {
          name: "workers",
          include: ["src/**/*.test.ts"],
          exclude: ["**/node_modules/**", "**/dist/**", "src/sales.test.ts"],
        },
      },
      {
        test: {
          name: "node",
          environment: "node",
          include: ["src/sales.test.ts"],
          // Node projects do not receive .dev.vars bindings the way the
          // Workers runner does, so pass an existing local TEST_DATABASE_URL
          // (git-ignored .dev.vars) through explicitly when one is present.
          // The value is never logged.
          env: readNodeProjectEnv(),
        },
      },
    ],
  },
});

function readTestDatabaseUrl(key = "TEST_DATABASE_URL"): string | undefined {
  const devVarsPath = fileURLToPath(new URL("./.dev.vars", import.meta.url));
  if (!existsSync(devVarsPath)) return undefined;
  for (const rawLine of readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.replace(/^﻿/, "").trim();
    if (!line.startsWith(`${key}=`)) continue;
    const value = line.slice(key.length + 1).trim()
      .replace(/^["']|["']$/g, "");
    return value || undefined;
  }
  return undefined;
}

// TEST_DATABASE_URL stays the connector (RLS); the legacy sales migration
// suite needs the owner, so pass TEST_OWNER_DATABASE_URL through as well.
function readNodeProjectEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const connectorUrl = readTestDatabaseUrl("TEST_DATABASE_URL");
  if (connectorUrl) env.TEST_DATABASE_URL = connectorUrl;
  const ownerUrl = readTestDatabaseUrl("TEST_OWNER_DATABASE_URL");
  if (ownerUrl) env.TEST_OWNER_DATABASE_URL = ownerUrl;
  return env;
}
