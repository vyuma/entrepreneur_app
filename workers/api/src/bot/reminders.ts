import { all, run } from "../db";
import { discordEnabled, sendMessage } from "../discord";
import type { Env } from "../env";
import { addDays, todayJst } from "../time";

/** 締切の何日前にリマインドするか */
const REMIND_DAYS = 3;

type Row = { id: string; name: string; url: string; discord_id: string; discord_channel_id: string };

/** 締切が 3 日後に迫った応募を、本人の times チャンネルに知らせる（1 件につき 1 回） */
export async function sendReminders(env: Env): Promise<void> {
	if (!discordEnabled(env)) return;
	const today = todayJst();
	const deadline = addDays(today, REMIND_DAYS);
	const rows = await all<Row>(
		env.DB,
		`SELECT e.id, e.name, e.url, u.discord_id, u.discord_channel_id
		 FROM competition_entries e JOIN users u ON u.id = e.user_id
		 WHERE e.status IN ('challenge', 'wait') AND substr(e.deadline_date, 1, 10) = ?
		   AND u.discord_channel_id IS NOT NULL
		   AND NOT EXISTS (SELECT 1 FROM sent_reminders s WHERE s.entry_id = e.id AND s.sent_on = ?)`,
		deadline,
		today,
	);
	for (const r of rows) {
		// 先に記録して、巡回が重なっても二重に送らないようにする
		if (!(await run(env.DB, "INSERT OR IGNORE INTO sent_reminders (entry_id, sent_on) VALUES (?, ?)", r.id, today))) continue;
		try {
			await sendMessage(env, r.discord_channel_id, {
				content: `<@${r.discord_id}>`,
				embeds: [
					{
						title: "締切が近づいています",
						description: `**${r.name}**\n締切まで残り${REMIND_DAYS}日（${deadline}）\n${r.url}`,
						color: 0xe85a1c,
					},
				],
			});
		} catch (err) {
			console.error("締切リマインドの送信に失敗", r.id, err);
			await run(env.DB, "DELETE FROM sent_reminders WHERE entry_id = ? AND sent_on = ?", r.id, today);
		}
	}
}
