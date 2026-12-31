// 目標の操作。Discord の /goal とアプリの両方から使う。

import { all, first, insert, stmt, update, uuid } from "../db";
import { len, UserError } from "../http";
import { diffDays, isDate, iso, nowDb, todayJst } from "../time";

export const TITLE_MAX = 200;
export const DETAIL_MAX = 2000;
export const STATUSES = ["active", "achieved", "dropped"];

export type Goal = {
	id: string;
	user_id: string;
	title: string;
	detail: string | null;
	target_date: string | null;
	status: string;
	achieved_at: string | null;
	sort_order: number;
	source: string;
	created_at: string;
};

export type Progress = Map<string, { done: number; total: number }>;

export const goalOut = (g: Goal, progress?: Progress) => ({
	id: g.id,
	title: g.title,
	detail: g.detail,
	target_date: g.target_date,
	status: g.status,
	achieved_at: iso(g.achieved_at),
	source: g.source,
	created_at: iso(g.created_at),
	days_left: daysLeft(g),
	todo_total: progress?.get(g.id)?.total ?? 0,
	todo_done: progress?.get(g.id)?.done ?? 0,
});

function cleanTitle(raw: string): string {
	const title = raw.trim();
	if (!title) throw new UserError("目標を入力してください");
	if (len(title) > TITLE_MAX) throw new UserError(`目標は${TITLE_MAX}文字までです`);
	return title;
}

function cleanDetail(raw: string | null | undefined): string | null {
	const detail = raw?.trim();
	if (!detail) return null;
	if (len(detail) > DETAIL_MAX) throw new UserError(`詳細は${DETAIL_MAX}文字までです`);
	return detail;
}

/** "2026-12-31" / "2026/12/31" を日付にする。空なら null */
export function parseTargetDate(raw: string | null | undefined): string | null {
	const value = raw?.trim().replaceAll("/", "-");
	if (!value) return null;
	if (!isDate(value)) throw new UserError("期限は 2026-12-31 の形式で入力してください");
	return value;
}

/** 期限まであと何日か。期限なしは null、過ぎていれば負の数 */
export const daysLeft = (g: Goal): number | null => (g.target_date ? diffDays(g.target_date, todayJst()) : null);

/** 進行中を上に、その中では期限が近いものを先に（期限なしは最後） */
export const listGoals = (db: D1Database, userId: string) =>
	all<Goal>(
		db,
		`SELECT * FROM goals WHERE user_id = ?
		 ORDER BY status <> 'active', target_date IS NULL, target_date, sort_order, created_at DESC`,
		userId,
	);

/** 本人の目標を取得する。他人のものは見えない */
export async function getGoal(db: D1Database, userId: string, id: string): Promise<Goal> {
	const goal = await first<Goal>(db, "SELECT * FROM goals WHERE id = ? AND user_id = ?", id, userId);
	if (!goal) throw new UserError("目標が見つかりません");
	return goal;
}

export async function createGoal(
	db: D1Database,
	userId: string,
	p: { title: string; detail?: string | null; targetDate?: string | null; source: "app" | "discord" },
): Promise<Goal> {
	const id = uuid();
	const now = nowDb();
	const row = { title: cleanTitle(p.title), detail: cleanDetail(p.detail) };
	// 新しいものを上に出す
	const lowest = await first<{ sort_order: number }>(
		db,
		"SELECT sort_order FROM goals WHERE user_id = ? ORDER BY sort_order LIMIT 1",
		userId,
	);
	await insert(db, "goals", {
		id,
		user_id: userId,
		...row,
		target_date: p.targetDate,
		status: "active",
		sort_order: lowest ? lowest.sort_order - 1 : 0,
		source: p.source,
		created_at: now,
		updated_at: now,
	}).run();
	return getGoal(db, userId, id);
}

/** 渡さなかった（null の）項目は変更しない。詳細は空文字、期限は clearTargetDate で消す */
export async function updateGoal(
	db: D1Database,
	userId: string,
	id: string,
	p: { title?: string | null; detail?: string | null; targetDate?: string | null; clearTargetDate?: boolean },
): Promise<Goal> {
	await getGoal(db, userId, id);
	await update(db, "goals", id, {
		...(p.title != null && { title: cleanTitle(p.title) }),
		...(p.detail != null && { detail: cleanDetail(p.detail) }),
		...(p.clearTargetDate ? { target_date: null } : p.targetDate && { target_date: p.targetDate }),
		updated_at: nowDb(),
	}).run();
	return getGoal(db, userId, id);
}

export async function setGoalStatus(db: D1Database, userId: string, id: string, status: string): Promise<Goal> {
	if (!STATUSES.includes(status)) throw new UserError("状態は active / achieved / dropped のいずれかです");
	await getGoal(db, userId, id);
	const now = nowDb();
	await update(db, "goals", id, { status, achieved_at: status === "achieved" ? now : null, updated_at: now }).run();
	return getGoal(db, userId, id);
}

/** 紐づいていた TODO は消さず、紐づけだけ外す */
export async function deleteGoal(db: D1Database, userId: string, id: string): Promise<void> {
	await getGoal(db, userId, id);
	await db.batch([
		stmt(db, "UPDATE todos SET goal_id = NULL WHERE goal_id = ?", id),
		stmt(db, "DELETE FROM goals WHERE id = ?", id),
	]);
}

export async function todoProgress(db: D1Database, userId: string): Promise<Progress> {
	const rows = await all<{ goal_id: string; done: number; total: number }>(
		db,
		`SELECT goal_id, SUM(is_done) AS done, COUNT(*) AS total FROM todos
		 WHERE user_id = ? AND goal_id IS NOT NULL GROUP BY goal_id`,
		userId,
	);
	return new Map(rows.map((r) => [r.goal_id, r]));
}
