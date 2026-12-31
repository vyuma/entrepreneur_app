import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
	const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
	return {
		plugins: [
			cloudflareTest({
				main: "./src/index.ts",
				config: "./cloudflare.config.ts",
				miniflare: {
					bindings: {
						// テストから本物の Discord に送らないよう、本番設定に関わらず無効にする
						DISCORD_ENABLED: "false",
						INTERNAL_API_SECRET: "test-secret",
						MASTER_DISCORD_ID: "1",
						DISCORD_GUILD_ID: "100",
						DISCORD_ADMIN_CHANNEL_ID: "200",
						DISCORD_BOT_TOKEN: "test-bot-token",
						DISCORD_APPLICATION_PUBLIC_KEY: "00",
						TEST_MIGRATIONS: migrations,
					},
				},
			}),
		],
		test: { setupFiles: ["./test/apply-migrations.ts"] },
	};
});
