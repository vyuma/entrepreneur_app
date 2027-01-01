// Discord REST API

import type { Env } from "./env";

const API = "https://discord.com/api/v10";
const VIEW_AND_SEND = String((1 << 10) | (1 << 11));
/** Discord のカテゴリには最大50チャンネルまでしか入らない */
const CATEGORY_CHANNEL_LIMIT = 50;

export type Embed = {
	title?: string;
	description?: string;
	color?: number;
	fields?: { name: string; value: string; inline: boolean }[];
	footer?: { text: string };
	thumbnail?: { url: string };
};

export class DiscordError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export const discordEnabled = (env: Env): boolean => env.DISCORD_ENABLED === "true";

export async function discord<T = unknown>(env: Env, method: string, path: string, body?: unknown): Promise<T> {
	if (!discordEnabled(env)) throw new Error(`DISCORD_ENABLED が true ではないため送信しません: ${method} ${path.split("/")[1]}`);
	for (let attempt = 0; ; attempt++) {
		const res = await fetch(`${API}${path}`, {
			method,
			headers: {
				Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
				"User-Agent": `DiscordBot (${env.APP_URL}, 2.0)`,
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(10_000),
		});
		if (res.status === 429 && attempt < 3) {
			const wait = Number(res.headers.get("retry-after")) || 1;
			await res.body?.cancel();
			await new Promise((r) => setTimeout(r, Math.min(wait, 10) * 1000));
			continue;
		}
		// Webhook の URL にはトークンが含まれるので、エラーにはパスの先頭だけを出す
		if (!res.ok) {
			const detail = (await res.text()).slice(0, 300);
			throw new DiscordError(res.status, `Discord ${method} /${path.split("/")[1]} ${res.status}: ${detail}`);
		}
		return (res.status === 204 ? null : await res.json()) as T;
	}
}

export const sendMessage = (env: Env, channelId: string, message: unknown): Promise<{ id: string }> =>
	discord(env, "POST", `/channels/${channelId}/messages`, message);

export async function sendDm(env: Env, discordId: string, content: string): Promise<void> {
	const channel = await discord<{ id: string }>(env, "POST", "/users/@me/channels", { recipient_id: discordId });
	await sendMessage(env, channel.id, { content });
}

export function truncate(value: string, limit: number): string {
	const chars = [...value];
	return chars.length <= limit ? value : `${chars.slice(0, limit - 3).join("")}...`;
}

type Channel = { id: string; name?: string; type: number; parent_id?: string | null; position?: number };

/**
 * 空きのあるカテゴリ ID を返す。既定のカテゴリが満杯なら「(2)」「(3)」…と連番のカテゴリを探し、
 * 無ければ新しく作る。
 */
async function availableCategory(env: Env): Promise<string> {
	const channels = await discord<Channel[]>(env, "GET", `/guilds/${env.DISCORD_GUILD_ID}/channels`);
	const count = (id: string) => channels.filter((c) => c.parent_id === id).length;

	const baseId = env.DISCORD_CATEGORY_ID;
	if (count(baseId) < CATEGORY_CHANNEL_LIMIT) return baseId;

	const baseName = channels.find((c) => c.id === baseId)?.name ?? "times";
	const overflow = channels
		.filter((c) => c.type === 4 && c.id !== baseId && (c.name ?? "").startsWith(baseName))
		.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
	const free = overflow.find((c) => count(c.id) < CATEGORY_CHANNEL_LIMIT);
	if (free) return free.id;

	const created = await discord<Channel>(env, "POST", `/guilds/${env.DISCORD_GUILD_ID}/channels`, {
		name: `${baseName} (${overflow.length + 2})`,
		type: 4,
	});
	return created.id;
}

/** 専用チャンネルを作る。応援やコメントを送れるよう、全員が閲覧・書き込みできる */
export async function createUserChannel(env: Env, discordId: string, username: string): Promise<string> {
	const bot = await discord<{ id: string }>(env, "GET", "/users/@me");
	const parent = await availableCategory(env);
	const channel = await discord<Channel>(env, "POST", `/guilds/${env.DISCORD_GUILD_ID}/channels`, {
		name: `times-${username}`,
		type: 0,
		parent_id: parent,
		permission_overwrites: [
			{ id: env.DISCORD_GUILD_ID, type: 0, allow: VIEW_AND_SEND },
			{ id: discordId, type: 1, allow: VIEW_AND_SEND },
			{ id: bot.id, type: 1, allow: VIEW_AND_SEND },
		],
	});
	return channel.id;
}

export function postAdminNotification(env: Env, discordId: string, username: string, createdAt: string) {
	return sendMessage(env, env.DISCORD_ADMIN_CHANNEL_ID, {
		embeds: [
			{
				title: "新メンバー参加",
				color: 0x5865f2,
				fields: [
					{ name: "ユーザー名", value: username, inline: true },
					{ name: "Discord", value: `<@${discordId}>`, inline: true },
					{ name: "参加日時", value: createdAt, inline: false },
				],
			},
		],
	});
}

export async function postIntro(
	env: Env,
	p: { discordId: string; name: string; bio: string; business: string; sns: Record<string, unknown>; avatarUrl: string },
): Promise<void> {
	if (!env.DISCORD_INTRO_CHANNEL_ID) return;
	const fields: Embed["fields"] = [];
	if (p.bio) fields.push({ name: "一言自己紹介", value: truncate(p.bio, 1024), inline: false });
	if (p.business) fields.push({ name: "事業・活動内容", value: truncate(p.business, 1024), inline: false });
	const links = Object.entries(p.sns);
	if (links.length) {
		fields.push({ name: "SNS", value: truncate(links.map(([k, v]) => `${k}: ${v}`).join("\n"), 1024), inline: false });
	}
	const embed: Embed = {
		title: p.name || "メンバー",
		color: 0x57f287,
		fields,
		footer: { text: `Discord ID: ${p.discordId}` },
	};
	if (p.avatarUrl) embed.thumbnail = { url: p.avatarUrl };
	await sendMessage(env, env.DISCORD_INTRO_CHANNEL_ID, { embeds: [embed] });
}

/** 朝活宣言を本人の times チャンネルに投稿し、メッセージ ID を返す */
export async function postMorningDeclaration(env: Env, channelId: string, discordId: string, content: string): Promise<string> {
	const message = await sendMessage(env, channelId, {
		content: `🌅 <@${discordId}> の朝活宣言\n${content}`,
		// 本人の宣言なのでメンションの通知は飛ばさない
		allowed_mentions: { parse: [] },
	});
	return message.id;
}

/** 新しく作った times チャンネルに使い方の案内を投稿する */
export function postChannelWelcome(env: Env, channelId: string, discordId: string, username: string) {
	return sendMessage(env, channelId, {
		content: `<@${discordId}> ようこそ！ここは ${username} さん専用の times チャンネルです 🎉`,
		embeds: [
			{
				title: "times の使い方",
				color: 0x2ea84a,
				description: "作業した時間を `/time` コマンドで報告すると、**記録されてアントレポイントになります。**",
				fields: [
					{
						name: "① `/time` で作業時間を報告する",
						value:
							"`/time` と入力して「時間」「分」を選び、数字を入れて送信します。\n例: `/time 時間:3 分:20`\n\n" +
							"「テキスト」に「1時間半」のように文章で書いても記録できます。",
						inline: false,
					},
					{
						name: "② Bot が返信したら記録完了",
						value:
							"「〇時間を記録しました！」と返ってきます。\n" +
							"※ チャンネルに普通に書き込んだだけでは**記録されません**。",
						inline: false,
					},
					{
						name: "③ アプリで確認する",
						value:
							`[アントレアプリを開く](${env.APP_URL})\n累計ポイント・TIER・ポートフォリオが見られます。\n` +
							"毎日ログインボーナス（最大50pt）も忘れずに！",
						inline: false,
					},
					{
						name: "みんなに公開されています",
						value: "この times は他のメンバーも見られます。お互いの進捗に応援を送り合いましょう 👏",
						inline: false,
					},
				],
			},
		],
	});
}
