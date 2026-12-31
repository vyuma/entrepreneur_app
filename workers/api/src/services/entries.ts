// コンペ応募トラッキング

import { all, first, insert, stmt, update, uuid } from "../db";
import { HttpError } from "../http";
import { diffDays, iso, nowDb, parseDate, todayJst } from "../time";
import { insertActivity } from "./activities";
import type { User } from "./users";

const STATUSES = ["challenge", "wait", "achieve", "dropped"];
/** 期日を過ぎてから自動削除するまでの猶予日数（結果発表を待てる幅） */
const GRACE_DAYS = 30;

export type Entry = {
	id: string;
	user_id: string;
	competition_id: number | null;
	url: string;
	name: string;
	status: string;
	memo: string | null;
	result: string | null;
	deadline_date: string | null;
	event_date_date: string | null;
	activity_id: string | null;
	applied_at: string;
	decided_at: string | null;
	created_at: string;
};

export type NewEntry = Pick<Entry, "url" | "name" | "status"> &
	Partial<Pick<Entry, "competition_id" | "memo" | "result" | "deadline_date" | "event_date_date">>;

export async function entryOr404(db: D1Database, id: string): Promise<Entry> {
	const entry = await first<Entry>(db, "SELECT * FROM competition_entries WHERE id = ?", id);
	if (!entry) throw new HttpError(404, "Entry not found");
	return entry;
}

/** そのコンペが「終わった」とみなせる日。開催日と締切の遅いほう */
function endOf(e: Entry): string | null {
	const days = [parseDate(e.event_date_date), parseDate(e.deadline_date)].filter((d) => d !== null).sort();
	return days.at(-1) ?? null;
}

/**
 * 成果にならなかった応募を消す。見送りは即、応募・結果待ちは期日から GRACE_DAYS を過ぎたら。
 * 日付が分からないものは消さない（本人が手で消す）。
 */
export async function purgeExpired(db: D1Database, userId?: string): Promise<void> {
	const rows = await all<Entry>(
		db,
		`SELECT * FROM competition_entries WHERE status <> 'achieve' ${userId ? "AND user_id = ?" : ""}`,
		...(userId ? [userId] : []),
	);
	const today = todayJst();
	const expired = rows.filter((e) => {
		const end = endOf(e);
		return e.status === "dropped" || (end !== null && diffDays(today, end) > GRACE_DAYS);
	});
	if (expired.length) await db.batch(expired.map((e) => stmt(db, "DELETE FROM competition_entries WHERE id = ?", e.id)));
}

export function entryOut(e: Entry, user: User | undefined, viewerId: string) {
	const end = e.status === "achieve" ? null : endOf(e);
	return {
		id: e.id,
		user_id: e.user_id,
		competition_id: e.competition_id,
		url: e.url,
		name: e.name,
		status: e.status,
		// memo は本人のみ閲覧可（サークル内公開は名前・ステータス・結果まで）
		memo: e.user_id === viewerId ? e.memo : null,
		result: e.result,
		deadline_date: e.deadline_date,
		event_date_date: e.event_date_date,
		activity_id: e.activity_id,
		applied_at: iso(e.applied_at),
		decided_at: iso(e.decided_at),
		expires_in_days: end ? GRACE_DAYS - diffDays(todayJst(), end) : null,
		username: user?.username ?? null,
		display_name: user?.display_name ?? null,
		avatar_url: user?.avatar_url ?? null,
	};
}

/** 成果に到達した応募から、管理者審査に回す活動実績の下書きを作る */
function activityDraft(db: D1Database, e: Pick<Entry, "user_id" | "name" | "url"> & Partial<Entry>) {
	const day = parseDate(e.event_date_date) ?? parseDate(e.deadline_date) ?? new Date().toISOString().slice(0, 10);
	const claim = [`コンペ「${e.name}」で成果を獲得しました。`];
	if (e.result) claim.push(`結果: ${e.result}`);
	if (e.memo) claim.push(`メモ: ${e.memo}`);
	claim.push(`URL: ${e.url}`);
	return insertActivity(db, e.user_id, {
		activity_date_start: day,
		activity_date_end: day,
		event_name: e.name,
		outcome: e.result || "コンペ成果",
		claim_text: claim.join("\n"),
		total_participants: 1,
	});
}

export type EntryResult = { entry: Entry; activityId: string | null };

export const findByUrl = (db: D1Database, userId: string, url: string) =>
	first<Entry>(db, "SELECT * FROM competition_entries WHERE user_id = ? AND url = ?", userId, url);

export async function createEntry(db: D1Database, userId: string, p: NewEntry): Promise<EntryResult> {
	const id = uuid();
	const now = nowDb();
	const achieved = p.status === "achieve";
	const draft = achieved ? activityDraft(db, { ...p, user_id: userId }) : null;
	await db.batch([
		...(draft ? [draft.stmt] : []),
		insert(db, "competition_entries", {
			id,
			user_id: userId,
			...p,
			activity_id: draft?.id,
			decided_at: achieved ? now : null,
			applied_at: now,
			created_at: now,
		}),
	]);
	return { entry: await entryOr404(db, id), activityId: draft?.id ?? null };
}

export async function updateEntry(
	db: D1Database,
	entry: Entry,
	p: { status?: string | null; memo?: string | null; result?: string | null },
): Promise<EntryResult> {
	if (p.status != null && !STATUSES.includes(p.status)) {
		throw new HttpError(422, `status must be one of ${STATUSES.join(", ")}`);
	}
	const next: Entry = {
		...entry,
		memo: p.memo ?? entry.memo,
		result: p.result ?? entry.result,
		status: p.status ?? entry.status,
	};
	if (p.status === "achieve" || p.status === "dropped") next.decided_at = nowDb();
	// 二重生成を防ぐため、下書きが未作成のときだけ作る
	const draft = next.status === "achieve" && entry.status !== "achieve" && !entry.activity_id ? activityDraft(db, next) : null;
	await db.batch([
		...(draft ? [draft.stmt] : []),
		update(db, "competition_entries", entry.id, {
			memo: next.memo,
			result: next.result,
			status: next.status,
			decided_at: next.decided_at,
			activity_id: draft?.id ?? entry.activity_id,
		}),
	]);
	return { entry: await entryOr404(db, entry.id), activityId: draft?.id ?? null };
}
