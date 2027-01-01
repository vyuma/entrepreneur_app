export interface Env {
	DB: D1Database;
	APP_URL: string;
	COMPETITION_API_URL: string;
	DISCORD_ENABLED: string;
	INTERNAL_API_SECRET: string;
	DISCORD_BOT_TOKEN: string;
	DISCORD_APPLICATION_PUBLIC_KEY: string;
	DISCORD_GUILD_ID: string;
	DISCORD_ADMIN_CHANNEL_ID: string;
	DISCORD_CATEGORY_ID: string;
	DISCORD_INTRO_CHANNEL_ID?: string;
	DISCORD_RANKING_CHANNEL_ID?: string;
	MASTER_DISCORD_ID?: string;
	ADMIN_API_TOKEN?: string;
	GOOGLE_BOOKS_API_KEY?: string;
}

export type AppEnv = { Bindings: Env };
