import { run } from "../db";
import { discord, sendMessage } from "../discord";
import type { Env } from "../env";
import { formatDuration, parseMinutes, praiseFor } from "../services/time-parse";
import { findUser } from "../services/users";
import { nowDb } from "../time";

export type ChatMessage = {
	id: string;
	channel_id: string;
	content: string;
	author: { id: string; bot?: boolean };
};

/** 本人の times チャンネルへの投稿から作業時間を記録する */
export async function recordTimeMessage(env: Env, m: ChatMessage): Promise<void> {
	if (m.author.bot) return;
	const minutes = parseMinutes(m.content);
	if (minutes <= 0) return;
	const user = await findUser(env.DB, m.author.id);
	if (!user || user.discord_channel_id !== m.channel_id) return;

	// 再接続で同じ投稿が届き直しても二重に記録しないよう、メッセージ ID を主キーにする
	const added = await run(
		env.DB,
		"INSERT OR IGNORE INTO time_logs (id, user_id, minutes, created_at) VALUES (?, ?, ?, ?)",
		`discord:${m.id}`,
		user.id,
		minutes,
		nowDb(),
	);
	if (!added) return;
	await discord(env, "PUT", `/channels/${m.channel_id}/messages/${m.id}/reactions/${encodeURIComponent("✅")}/@me`);
	await sendMessage(env, m.channel_id, {
		content: `${formatDuration(minutes)}を記録しました！${praiseFor(minutes)}`,
		message_reference: { message_id: m.id, fail_if_not_exists: false },
		allowed_mentions: { parse: [], replied_user: false },
	});
}
