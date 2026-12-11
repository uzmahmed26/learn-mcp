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
            wrangler: { configPath: "./wrangler.jsonc" },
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
          env: readTestDatabaseUrl()
            ? { TEST_DATABASE_URL: readTestDatabaseUrl() as string }
            : {},
        },
      },
    ],
  },
});

function readTestDatabaseUrl(): string | undefined {
  const devVarsPath = fileURLToPath(new URL("./.dev.vars", import.meta.url));
  if (!existsSync(devVarsPath)) return undefined;
  for (const rawLine of readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.replace(/^﻿/, "").trim();
    if (!line.startsWith("TEST_DATABASE_URL=")) continue;
    const value = line.slice("TEST_DATABASE_URL=".length).trim()
      .replace(/^["']|["']$/g, "");
    return value || undefined;
  }
  return undefined;
}
