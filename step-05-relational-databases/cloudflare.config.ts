import { bindings, defineConfig } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-10",
		entrypoint: "src/index.ts",
		env: {
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-05.uzmahmed26.workers.dev"),
			// migrations_dir has no cf config equivalent: apply D1 migrations with
			// cf d1 migrations apply <database-id> --dir migrations
			DB: bindings.d1({
				name: "learn-mcp-step-05-auth",
				id: "83b92253-825e-4636-88f5-16786d9f1873",
			}),
		},
	},
});
