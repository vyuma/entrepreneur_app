import { all, first, insert, run, stmt, uuid } from "../db";
import { type Embed, discord, discordEnabled, sendMessage, truncate } from "../discord";
import type { Env } from "../env";
import { HttpError, UserError } from "../http";
import { iso, nowDb, utcPeriod } from "../time";
import { nameOf, type User, userById } from "./users";

export type Activity = {
	id: string;
	user_id: string;
	activity_date_start: string;
	activity_date_end: string;
	event_name: string;
	outcome: string;
	claim_text: string;
	total_participants: number;
	status: string;
	points_awarded: number | null;
	reviewed_at: string | null;
	discord_message_id: string | null;
	created_at: string;
};

export const activityOut = ({ discord_message_id: _, ...a }: Activity) => ({
	...a,
	reviewed_at: iso(a.reviewed_at),
	created_at: iso(a.created_at),
});

export type NewActivity = Pick<
	Activity,
	"activity_date_start" | "activity_date_end" | "event_name" | "outcome" | "claim_text" | "total_participants"
>;

export function insertActivity(db: D1Database, userId: string, a: NewActivity): { id: string; stmt: D1PreparedStatement } {
	const id = uuid();
	return { id, stmt: insert(db, "activities", { id, user_id: userId, ...a, status: "pending", created_at: nowDb() }) };
}

export async function activityOr404(db: D1Database, id: string): Promise<Activity> {
	const activity = await first<Activity>(db, "SELECT * FROM activities WHERE id = ?", id);
	if (!activity) throw new HttpError(404, "Activity not found");
	return activity;
}

export type Reviewer = { id?: string; name: string };

const LOOK: Record<string, { title: string; color: number; label: string }> = {
	pending: { title: "Activity Submission", color: 0xfee75c, label: "Pending" },
	approved: { title: "Activity Approved", color: 0x57f287, label: "Approved" },
	rejected: { title: "Activity Rejected", color: 0xed4245, label: "Rejected" },
};

export function activityEmbed(a: Activity, user: User, reviewer?: Reviewer): Embed {
	const look = LOOK[a.status] ?? LOOK.pending;
	const field = (name: string, value: string, inline: boolean) => ({ name, value: value || "—", inline });
	const fields = [
		field("Applicant", `<@${user.discord_id}> (${truncate(nameOf(user), 80)})`, true),
		field("Event", truncate(a.event_name, 1000), true),
		field("Period", `${a.activity_date_start} - ${a.activity_date_end}`, false),
		field("Outcome", truncate(a.outcome, 1000), false),
		field("Claim", truncate(a.claim_text, 1000), false),
		field("Participants", String(a.total_participants), true),
		field("Application ID", a.id, true),
		field("Status", look.label, true),
	];
	if (a.points_awarded !== null) fields.push(field("Points", `${a.points_awarded} pt`, true));
	if (reviewer) {
		const name = truncate(reviewer.name, 80);
		fields.push(field("Reviewed By", reviewer.id ? `<@${reviewer.id}> (${name})` : name, true));
	}
	const embed: Embed = { title: look.title, color: look.color, fields };
	if (a.status === "pending") embed.footer = { text: "Use the buttons below to approve or reject this submission." };
	return embed;
}

/** 管理者チャンネルに未投稿の活動申請を投稿する。only を渡すとその 1 件だけ */
export async function publishPending(env: Env, only?: string): Promise<void> {
	if (!discordEnabled(env)) return;
	const pending = await all<Activity>(
		env.DB,
		`SELECT * FROM activities WHERE status = 'pending' AND discord_message_id IS NULL
		 AND ${only ? "id = ?" : "created_at < ?"} ORDER BY created_at LIMIT 20`,
		// 巡回では、申請直後の投稿処理と重ならないよう 1 分以上前のものだけを拾う
		only ?? nowDb(new Date(Date.now() - 60_000)),
	);
	for (const activity of pending) {
		const user = await userById(env.DB, activity.user_id);
		if (!user) continue;
		try {
			const button = (style: number, label: string, action: string) => ({
				type: 2,
				style,
				label,
				custom_id: `activity:${action}:${activity.id}`,
			});
			const message = await sendMessage(env, env.DISCORD_ADMIN_CHANNEL_ID, {
				embeds: [activityEmbed(activity, user)],
				components: [{ type: 1, components: [button(3, "承認", "approve"), button(4, "却下", "reject")] }],
			});
			await run(env.DB, "UPDATE activities SET discord_message_id = ? WHERE id = ?", message.id, activity.id);
		} catch (err) {
			console.error("活動申請の投稿に失敗しました", activity.id, err);
		}
	}
}

/**
 * 承認・却下する。onlyPending なら審査待ちのときだけ処理する
 * （Discord のボタンを複数の管理者がほぼ同時に押しても、ポイントが二重に付かないようにする）。
 */
export async function review(
	db: D1Database,
	activityId: string,
	decision: { approve: true; points: number } | { approve: false },
	{ onlyPending = false } = {},
): Promise<Activity> {
	const before = await activityOr404(db, activityId);
	const now = new Date();
	const guard = onlyPending ? "AND status = 'pending'" : "";
	if (decision.approve) {
		const period = utcPeriod(now);
		const [log] = await db.batch([
			stmt(
				db,
				`INSERT INTO point_logs (id, user_id, points, reason, reference_id, period_year, period_month, created_at)
				 SELECT ?, user_id, ?, 'activity', id, ?, ?, ? FROM activities WHERE id = ? ${guard}`,
				uuid(),
				decision.points,
				period.year,
				period.month,
				nowDb(now),
				before.id,
			),
			stmt(
				db,
				`UPDATE activities SET status = 'approved', points_awarded = ?, reviewed_at = ? WHERE id = ? ${guard}`,
				decision.points,
				nowDb(now),
				before.id,
			),
		]);
		if (!log.meta.changes) throw new UserError("この申請は既に審査済みです。");
	} else {
		const changed = await run(
			db,
			`UPDATE activities SET status = 'rejected', reviewed_at = ? WHERE id = ? ${guard}`,
			nowDb(now),
			before.id,
		);
		if (!changed) throw new UserError("この申請は既に審査済みです。");
	}
	return activityOr404(db, activityId);
}

/** 管理者チャンネルの申請メッセージを審査後の表示に差し替える */
export async function syncMessage(env: Env, activity: Activity, user: User, reviewer: Reviewer): Promise<void> {
	if (!activity.discord_message_id) return;
	await discord(env, "PATCH", `/channels/${env.DISCORD_ADMIN_CHANNEL_ID}/messages/${activity.discord_message_id}`, {
		embeds: [activityEmbed(activity, user, reviewer)],
		components: [],
	});
}
