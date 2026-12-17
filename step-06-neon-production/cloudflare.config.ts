import { bindings, defineConfig } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-12",
		entrypoint: "src/index.ts",
		env: {
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-06.uzmahmed26.workers.dev"),
			// migrations_dir has no cf config equivalent: apply D1 migrations with
			// cf d1 migrations apply <database-id> --dir migrations
			DB: bindings.d1({
				name: "learn-mcp-step-06-auth",
				// TODO(step-06): replace this placeholder with the database_id of your
				// new learn-mcp-step-06-auth D1 database before deploying.
				id: "103657d4-81c0-4d87-ba3b-252d8b71153c",
			}),
			// Production path to Neon: pooled through Hyperdrive (query caching
			// disabled on the config — see NOTES.md). The Worker only ever sees
			// env.HYPERDRIVE.connectionString, never a raw connection string.
			// TODO(step-06): replace this placeholder with the id of your
			// Hyperdrive config for the step-06 Neon branch (caching disabled).
			HYPERDRIVE: bindings.hyperdrive({
				id: "4aee0f9723674d63a5119aedc4da60fe",
				// Local `cf dev` bypasses the deployed Hyperdrive config and connects
				// straight to this URL (the dev Neon branch, as step06_connector).
				// It is read from the environment (.env or shell) — never hard-code
				// a credential here: this file is committed.
				dev: {
					connectionString:
						process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
						"postgres://user:password@localhost:5432/neondb",
				},
			}),
		},
	},
});
