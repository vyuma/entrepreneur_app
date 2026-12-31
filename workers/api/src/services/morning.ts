// 朝活プログラム。設定した時間帯（JST）にチェックインするとポイントがもらえ、
// 連続日数のボーナスと「朝にすべきことリスト」の消化ぶんが上乗せされる。

import { all, first, insert, isUniqueViolation, num, stmt, uuid } from "../db";
import { len, UserError } from "../http";
import { addDays, jstNow, nowDb } from "../time";
import { pointLog, randInt } from "./points";
import { nameOf, type User } from "./users";

const DEFAULT_POST_TEMPLATE = `おはようございます！ {time} から朝活を始めます 🌅
今日やること:
{tasks}
（{streak}日連続の朝活 / {date}）`;

export type Setting = {
	id: string;
	enabled: number;
	start_minute: number;
	end_minute: number;
	base_points: number;
	roulette_enabled: number;
	roulette_min_points: number;
	roulette_max_points: number;
	task_points: number;
	streak_bonus_per_day: number;
	streak_bonus_max: number;
	lucky_enabled: number;
	lucky_min_points: number;
	lucky_max_points: number;
	post_points: number;
	post_template: string;
};
export type Task = {
	id: string;
	title: string;
	description: string | null;
	sort_order: number;
	is_active: number;
	complete_on_post: number;
};
export type Tip = { id: string; title: string; body: string; sort_order: number; is_active: number };
type Checkin = {
	checkin_date: string;
	points: number;
	streak: number;
	checkin_minute: number;
	lucky_points: number;
	roulette_points: number;
};

export const settingOut = (s: Setting) => ({
	enabled: Boolean(s.enabled),
	start_minute: s.start_minute,
	end_minute: s.end_minute,
	base_points: s.base_points,
	roulette_enabled: Boolean(s.roulette_enabled),
	roulette_min_points: s.roulette_min_points,
	roulette_max_points: s.roulette_max_points,
	task_points: s.task_points,
	streak_bonus_per_day: s.streak_bonus_per_day,
	streak_bonus_max: s.streak_bonus_max,
	lucky_enabled: Boolean(s.lucky_enabled),
	lucky_min_points: s.lucky_min_points,
	lucky_max_points: s.lucky_max_points,
	post_points: s.post_points,
	post_template: s.post_template,
});
export const taskOut = (t: Task) => ({
	id: t.id,
	title: t.title,
	description: t.description,
	sort_order: t.sort_order,
	is_active: Boolean(t.is_active),
	complete_on_post: Boolean(t.complete_on_post),
});
export const tipOut = (t: Tip) => ({
	id: t.id,
	title: t.title,
	body: t.body,
	sort_order: t.sort_order,
	is_active: Boolean(t.is_active),
});

const hhmm = (minute: number): string =>
	`${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

/** 朝活設定。まだ無ければ既定値で作る */
export async function getSettings(db: D1Database): Promise<Setting> {
	const found = await first<Setting>(db, "SELECT * FROM morning_settings LIMIT 1");
	if (found) return found;
	const setting: Setting = {
		id: uuid(),
		enabled: 1,
		start_minute: 360,
		end_minute: 480,
		base_points: 5,
		roulette_enabled: 1,
		roulette_min_points: 1,
		roulette_max_points: 5,
		task_points: 1,
		streak_bonus_per_day: 1,
		streak_bonus_max: 5,
		lucky_enabled: 1,
		lucky_min_points: 3,
		lucky_max_points: 10,
		post_points: 3,
		post_template: DEFAULT_POST_TEMPLATE,
	};
	await insert(db, "morning_settings", setting).run();
	return setting;
}

function isOpen(s: Setting, minute: number): boolean {
	if (!s.enabled) return false;
	if (s.start_minute <= s.end_minute) return s.start_minute <= minute && minute < s.end_minute;
	// 終了が開始より前なら日をまたぐ時間帯とみなす（例 23:00-01:00）
	return minute >= s.start_minute || minute < s.end_minute;
}

/** 基礎ポイントの取りうる範囲。固定なら同じ値 */
function baseRange(s: Setting): [number, number] {
	if (!s.roulette_enabled) return [s.base_points, s.base_points];
	const low = Math.max(s.roulette_min_points, 0);
	return [low, Math.max(s.roulette_max_points, low)];
}

/** 基礎ポイント + 連続ボーナス（初日は 0）。base を省くとルーレットの上限で見積もる */
const pointsFor = (s: Setting, streak: number, base = baseRange(s)[1]): number =>
	base + Math.min(Math.max(streak - 1, 0) * s.streak_bonus_per_day, s.streak_bonus_max);

function rollLucky(s: Setting): number {
	if (!s.lucky_enabled) return 0;
	const low = Math.max(s.lucky_min_points, 0);
	return randInt(low, Math.max(s.lucky_max_points, low));
}

const activeTasks = (db: D1Database) =>
	all<Task>(db, "SELECT * FROM morning_tasks WHERE is_active = 1 ORDER BY sort_order, created_at");

const checkins = (db: D1Database, userId: string) =>
	all<Checkin>(db, "SELECT * FROM morning_checkins WHERE user_id = ? ORDER BY checkin_date DESC", userId);

const checkinOf = (db: D1Database, userId: string, day: string) =>
	first<Checkin>(db, "SELECT * FROM morning_checkins WHERE user_id = ? AND checkin_date = ?", userId, day);

async function doneTaskIds(db: D1Database, userId: string, day: string): Promise<Set<string>> {
	const rows = await all<{ task_id: string }>(
		db,
		"SELECT task_id FROM morning_task_dones WHERE user_id = ? AND done_date = ?",
		userId,
		day,
	);
	return new Set(rows.map((r) => r.task_id));
}

export async function status(db: D1Database, user: User) {
	const now = jstNow();
	const [s, history, done, tasks, tips, post] = await Promise.all([
		getSettings(db),
		checkins(db, user.id),
		doneTaskIds(db, user.id, now.today),
		activeTasks(db),
		all<Tip>(db, "SELECT * FROM morning_tips WHERE is_active = 1 ORDER BY sort_order, created_at"),
		first<{ content: string }>(
			db,
			"SELECT content FROM morning_posts WHERE user_id = ? AND post_date = ?",
			user.id,
			now.today,
		),
	]);
	const last = history[0];
	const checkin = last?.checkin_date === now.today ? last : null;
	const streak = last && (checkin || last.checkin_date === addDays(now.today, -1)) ? last.streak : 0;
	// 未チェックインなら「今日入ると何日連続になるか」で見積もる
	const effective = checkin ? streak : streak + 1;
	const [low, high] = baseRange(s);

	// 宣言なので、まだ終わっていない項目だけを並べる（全部済みなら全項目）
	const rest = tasks.filter((t) => !done.has(t.id));
	const lines = (rest.length ? rest : tasks).slice(0, 5).map((t) => `・${t.title}`);
	const draft = (s.post_template || DEFAULT_POST_TEMPLATE)
		.replaceAll("{name}", () => nameOf(user))
		.replaceAll("{date}", now.today.replaceAll("-", "/"))
		.replaceAll("{time}", hhmm(now.minute))
		.replaceAll("{streak}", String(Math.max(effective, 1)))
		.replaceAll("{tasks}", () => lines.join("\n"));

	return {
		enabled: Boolean(s.enabled),
		start_at: hhmm(s.start_minute),
		end_at: hhmm(s.end_minute),
		now_at: hhmm(now.minute),
		is_open: isOpen(s, now.minute),
		checked_in_today: checkin !== null,
		checkin_at: checkin ? hhmm(checkin.checkin_minute) : null,
		streak,
		longest_streak: Math.max(0, ...history.map((c) => c.streak)),
		total_days: history.length,
		today_points: checkin ? checkin.points : pointsFor(s, effective),
		base_points: s.base_points,
		roulette_enabled: Boolean(s.roulette_enabled),
		roulette_min: low,
		roulette_max: high,
		task_points: s.task_points,
		next_points: pointsFor(s, effective + 1),
		recent_dates: history.slice(0, 30).map((c) => c.checkin_date),
		tasks: tasks.map((t) => ({
			id: t.id,
			title: t.title,
			description: t.description,
			done: done.has(t.id),
			complete_on_post: Boolean(t.complete_on_post),
		})),
		tips: tips.map(tipOut),
		done_count: tasks.length - rest.length,
		// 過去に朝活したことがあるのに連続が 0 → 次のチェックインはラッキーチャンス
		lucky_pending: Boolean(s.lucky_enabled) && history.length > 0 && !checkin && streak === 0,
		lucky_enabled: Boolean(s.lucky_enabled),
		lucky_min: s.lucky_min_points,
		lucky_max: s.lucky_max_points,
		posted_today: post !== null,
		post_points: s.post_points,
		post_draft: post ? post.content : draft,
	};
}

export async function checkin(db: D1Database, user: User): Promise<{ record: Checkin; newly: boolean }> {
	const now = jstNow();
	const s = await getSettings(db);
	const existing = await checkinOf(db, user.id, now.today);
	if (existing) return { record: existing, newly: false };

	if (!s.enabled) throw new UserError("朝活プログラムは現在停止中です");
	if (!isOpen(s, now.minute)) {
		throw new UserError(`朝活の受付時間は ${hhmm(s.start_minute)}〜${hhmm(s.end_minute)} です`);
	}

	const last = (await checkins(db, user.id))[0];
	const continued = last?.checkin_date === addDays(now.today, -1);
	const streak = continued ? last.streak + 1 : 1;
	// 初回チェックインの人はラッキーチャンスの対象外（切れた連続が無いので）
	const lucky = continued || !last ? 0 : rollLucky(s);
	const base = randInt(...baseRange(s));
	const record: Checkin = {
		checkin_date: now.today,
		points: pointsFor(s, streak, base) + lucky,
		streak,
		checkin_minute: now.minute,
		lucky_points: lucky,
		roulette_points: base,
	};
	let reason = `morning:${streak}日連続 ${hhmm(now.minute)}`;
	if (s.roulette_enabled) reason += ` ルーレット${base}pt`;
	if (lucky) reason += ` +ラッキー${lucky}pt`;

	try {
		await db.batch([
			insert(db, "morning_checkins", { id: uuid(), user_id: user.id, ...record, created_at: nowDb() }),
			pointLog(db, { userId: user.id, points: record.points, reason, period: now }),
		]);
	} catch (err) {
		const raced = isUniqueViolation(err) ? await checkinOf(db, user.id, now.today) : null;
		if (raced) return { record: raced, newly: false };
		throw err;
	}
	return { record, newly: true };
}

const taskDone = (db: D1Database, userId: string, task: Task, points: number, now: ReturnType<typeof jstNow>) => [
	insert(db, "morning_task_dones", {
		id: uuid(),
		user_id: userId,
		task_id: task.id,
		done_date: now.today,
		points,
		created_at: nowDb(),
	}),
	...(points ? [pointLog(db, { userId, points, reason: `morning_task:${task.title}`, period: now })] : []),
];

/**
 * 朝活宣言を記録する。Discord への送信は呼び出し側が行う。
 * complete_on_post のタスクは同時にクリア扱いにする。
 */
export async function createPost(
	db: D1Database,
	user: User,
	raw: string,
): Promise<{ id: string; content: string; points: number }> {
	const now = jstNow();
	const content = raw.trim();
	if (!content) throw new UserError("投稿する文章が空です");
	if (len(content) > 1900) throw new UserError("投稿は1900文字までです");
	if (!(await checkinOf(db, user.id, now.today))) throw new UserError("先に朝活チェックインをしてください");

	const [s, tasks, done] = await Promise.all([getSettings(db), activeTasks(db), doneTaskIds(db, user.id, now.today)]);
	const clearing = tasks.filter((t) => t.complete_on_post && !done.has(t.id));
	const id = uuid();
	try {
		await db.batch([
			insert(db, "morning_posts", {
				id,
				user_id: user.id,
				post_date: now.today,
				content,
				points: s.post_points,
				channel_id: user.discord_channel_id,
				created_at: nowDb(),
			}),
			...(s.post_points
				? [pointLog(db, { userId: user.id, points: s.post_points, reason: "morning_post:朝活宣言", period: now })]
				: []),
			...clearing.flatMap((t) => taskDone(db, user.id, t, s.task_points, now)),
		]);
	} catch (err) {
		if (isUniqueViolation(err)) throw new UserError("今日はすでに投稿済みです");
		throw err;
	}
	return { id, content, points: s.post_points + clearing.length * s.task_points };
}

/** タスクの消化状態を切り替え、獲得（取り消しなら負の）ポイントを返す。チェックインした当日のみ */
export async function toggleTask(db: D1Database, user: User, taskId: string, done: boolean): Promise<number> {
	const now = jstNow();
	const s = await getSettings(db);
	const task = await first<Task>(db, "SELECT * FROM morning_tasks WHERE id = ? AND is_active = 1", taskId);
	if (!task) throw new UserError("タスクが見つかりません");
	if (!(await checkinOf(db, user.id, now.today))) throw new UserError("先に朝活チェックインをしてください");

	if (done) {
		try {
			await db.batch(taskDone(db, user.id, task, s.task_points, now));
		} catch (err) {
			if (isUniqueViolation(err)) return 0;
			throw err;
		}
		return s.task_points;
	}

	const existing = await first<{ id: string; points: number }>(
		db,
		"SELECT id, points FROM morning_task_dones WHERE user_id = ? AND task_id = ? AND done_date = ?",
		user.id,
		taskId,
		now.today,
	);
	if (!existing) return 0;
	await db.batch([
		stmt(db, "DELETE FROM morning_task_dones WHERE id = ?", existing.id),
		...(existing.points
			? [pointLog(db, { userId: user.id, points: -existing.points, reason: `morning_task_undo:${task.title}`, period: now })]
			: []),
	]);
	return -existing.points || 0;
}

export const hasTaskHistory = async (db: D1Database, taskId: string): Promise<boolean> =>
	(await num(db, "SELECT COUNT(*) AS v FROM morning_task_dones WHERE task_id = ?", taskId)) > 0;
