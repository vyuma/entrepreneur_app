// TODO リストの操作。Discord の /todo とアプリの両方から使う。

import { all, first, insert, run, update, uuid, type Value } from "../db";
import { len, UserError } from "../http";
import { iso, nowDb } from "../time";

export const TITLE_MAX = 200;
export const DETAIL_MAX = 2000;

export type Todo = {
	id: string;
	user_id: string;
	title: string;
	detail: string | null;
	is_done: number;
	/** 0=低 / 1=中 / 2=高 */
	priority: number;
	goal_id: string | null;
	done_at: string | null;
	sort_order: number;
	source: string;
	created_at: string;
};

export const todoOut = (t: Todo) => ({
	id: t.id,
	title: t.title,
	detail: t.detail,
	is_done: Boolean(t.is_done),
	priority: t.priority,
	goal_id: t.goal_id,
	done_at: iso(t.done_at),
	source: t.source,
	created_at: iso(t.created_at),
});

function cleanTitle(raw: string): string {
	const title = raw.trim();
	if (!title) throw new UserError("タイトルを入力してください");
	if (len(title) > TITLE_MAX) throw new UserError(`タイトルは${TITLE_MAX}文字までです`);
	return title;
}

function cleanDetail(raw: string | null | undefined): string | null {
	const detail = raw?.trim();
	if (!detail) return null;
	if (len(detail) > DETAIL_MAX) throw new UserError(`詳細は${DETAIL_MAX}文字までです`);
	return detail;
}

/** 紐づけ先の目標が本人のものか確かめる。空文字は「紐づけを外す」 */
async function checkGoal(db: D1Database, userId: string, goalId: string | null | undefined): Promise<string | null> {
	if (!goalId) return null;
	if (!(await first(db, "SELECT id FROM goals WHERE id = ? AND user_id = ?", goalId, userId))) {
		throw new UserError("紐づけ先の目標が見つかりません");
	}
	return goalId;
}

/** 未完了を上、その中では優先度の高い順 */
export function listTodos(db: D1Database, userId: string, goalId?: string): Promise<Todo[]> {
	const params: Value[] = goalId === undefined ? [userId] : [userId, goalId];
	return all<Todo>(
		db,
		`SELECT * FROM todos WHERE user_id = ? ${goalId === undefined ? "" : "AND goal_id = ?"}
		 ORDER BY is_done, priority DESC, sort_order, created_at DESC`,
		...params,
	);
}

export async function getTodo(db: D1Database, userId: string, id: string): Promise<Todo> {
	const todo = await first<Todo>(db, "SELECT * FROM todos WHERE id = ? AND user_id = ?", id, userId);
	if (!todo) throw new UserError("TODO が見つかりません");
	return todo;
}

export async function createTodo(
	db: D1Database,
	userId: string,
	p: { title: string; detail?: string | null; priority?: number | null; goalId?: string | null; source: "app" | "discord" },
): Promise<Todo> {
	const id = uuid();
	const now = nowDb();
	const row = {
		title: cleanTitle(p.title),
		detail: cleanDetail(p.detail),
		priority: p.priority ?? 1,
		goal_id: await checkGoal(db, userId, p.goalId),
	};
	const lowest = await first<{ sort_order: number }>(
		db,
		"SELECT sort_order FROM todos WHERE user_id = ? ORDER BY sort_order LIMIT 1",
		userId,
	);
	await insert(db, "todos", {
		id,
		user_id: userId,
		...row,
		is_done: 0,
		sort_order: lowest ? lowest.sort_order - 1 : 0,
		source: p.source,
		created_at: now,
		updated_at: now,
	}).run();
	return getTodo(db, userId, id);
}

/** null の項目は変更しない。詳細と紐づけ先は空文字で消す */
export async function updateTodo(
	db: D1Database,
	userId: string,
	id: string,
	p: { title?: string | null; detail?: string | null; priority?: number | null; goalId?: string | null },
): Promise<Todo> {
	await getTodo(db, userId, id);
	await update(db, "todos", id, {
		...(p.title != null && { title: cleanTitle(p.title) }),
		...(p.detail != null && { detail: cleanDetail(p.detail) }),
		...(p.priority != null && { priority: p.priority }),
		...(p.goalId != null && { goal_id: await checkGoal(db, userId, p.goalId) }),
		updated_at: nowDb(),
	}).run();
	return getTodo(db, userId, id);
}

export async function setDone(db: D1Database, userId: string, id: string, done: boolean): Promise<Todo> {
	await getTodo(db, userId, id);
	const now = nowDb();
	await update(db, "todos", id, { is_done: done, done_at: done ? now : null, updated_at: now }).run();
	return getTodo(db, userId, id);
}

export async function deleteTodo(db: D1Database, userId: string, id: string): Promise<void> {
	if (!(await run(db, "DELETE FROM todos WHERE id = ? AND user_id = ?", id, userId))) {
		throw new UserError("TODO が見つかりません");
	}
}
