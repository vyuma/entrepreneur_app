import { bindings, defineConfig, exports, triggers } from "cf/config";

// アントレアプリの API と Discord Bot（Hono + D1）。旧 FastAPI + discord.py (back/) の置き換え。
//
// インターネットに出すのは Discord の Interactions（/discord/*）だけ。
// /api/* は画面側の Worker (entrepreneur-web) からサービスバインディングで呼ぶので公開しない。
// ルートはカスタムドメイン（entrepreneur-web）より先に評価される。
//
// D1 のマイグレーションは cf の設定では扱わないので、デプロイ前に
//   cf d1 migrations apply <DATABASE_ID> --dir migrations
// を実行する。
export default defineConfig({
	worker: {
		name: "entrepreneur-api",
		compatibilityDate: "2026-12-01",
		// global_fetch_strictly_public: 同じゾーンの nuestar.app にも公開 URL として fetch できるようにする
		compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
		entrypoint: "src/index.ts",
		workersDev: false,
		previewUrls: false,
		observability: {
			enabled: true,
		},
		triggers: [
			triggers.fetch({ pattern: "entrepreneur.nuestar.app/discord/*", zone: "nuestar.app" }),
			// 未投稿の活動申請・締切リマインド・週間と月間のランキング
			triggers.scheduled({ schedule: "*/5 * * * *" }),
		],
		exports: {
			// times の投稿を受信していた常時接続。廃止したので削除を宣言している（デプロイ後は消してよい）
			DiscordGateway: exports.durableObject({ state: "deleted" }),
		},
		env: {
			DB: bindings.d1({ id: "a7567b7f-1fdd-46ab-a10e-1f274a7c6ac9", name: "entrepreneur" }),
			APP_URL: bindings.text("https://entrepreneur.nuestar.app"),
			// コンペ情報の取得元（nuestar-api）
			COMPETITION_API_URL: bindings.text("https://nuestar.app"),
			// "true" のときだけ Discord への投稿を行う。
			// 旧 Bot (back/) と同時に動かすと二重に反応するので、旧 Bot に戻すときは "false" にする。
			DISCORD_ENABLED: bindings.text("true"),

			INTERNAL_API_SECRET: bindings.secret(),
			DISCORD_BOT_TOKEN: bindings.secret(),
			DISCORD_APPLICATION_PUBLIC_KEY: bindings.secret(),
			DISCORD_GUILD_ID: bindings.secret(),
			DISCORD_ADMIN_CHANNEL_ID: bindings.secret(),
			DISCORD_CATEGORY_ID: bindings.secret(),
			DISCORD_INTRO_CHANNEL_ID: bindings.secret(),
			// ランキングの発表先（週間は日曜 21 時、月間は 1 日の 21 時）
			DISCORD_RANKING_CHANNEL_ID: bindings.secret(),
			MASTER_DISCORD_ID: bindings.secret(),
			// nuestar コンペ API の管理トークン（x-admin-token）
			ADMIN_API_TOKEN: bindings.secret(),
			GOOGLE_BOOKS_API_KEY: bindings.secret(),
		},
	},
});
