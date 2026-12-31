// 連続ログインボーナス。連続日数に応じて 6pt から最大 10pt まで増える。
// 1日でも空くと連続日数はリセットされ、戻ってきたときはラッキーチャンスで上乗せする。

import { all, first, insert, isUniqueViolation, uuid } from "../db";
import { addDays, jstNow, nowDb } from "../time";
import { pointLog, randInt } from "./points";
import { displayTier } from "./tiers";
import { totals, type User } from "./users";

const REWARDS = [
	{ days: 1, points: 6 },
	{ days: 2, points: 7 },
	{ days: 3, points: 8 },
	{ days: 4, points: 8 },
	{ days: 5, points: 9 },
	{ days: 6, points: 9 },
	{ days: 7, points: 10 },
];
const MAX_POINTS = 10;
const LUCKY_MIN = 3;
const LUCKY_MAX = 10;

const TITLES: [number, string, string][] = [
	[100, "レジェンド", "prismatic"],
	[60, "不屈", "rainbow"],
	[30, "鉄人", "diamond"],
	[14, "皆勤", "sapphire"],
	[7, "常連", "gold"],
	[3, "習慣化", "nuestar"],
	[1, "ルーキー", "entry"],
];

type Bonus = { bonus_date: string; points: number; streak: number; lucky_points: number };

const pointsFor = (streak: number): number => REWARDS.findLast((r) => streak >= r.days)?.points ?? REWARDS[0].points;

export function titleFor(streak: number): { title: string; title_tier: string } {
	const [, title, title_tier] = TITLES.find(([d]) => streak >= d) ?? TITLES[TITLES.length - 1];
	return { title, title_tier };
}

const history = (db: D1Database, userId: string) =>
	all<Bonus>(
		db,
		"SELECT bonus_date, points, streak, lucky_points FROM login_bonuses WHERE user_id = ? ORDER BY bonus_date DESC",
		userId,
	);

export async function status(db: D1Database, user: User) {
	const { today } = jstNow();
	const [rows, sum] = await Promise.all([history(db, user.id), totals(db, user.id)]);
	const last = rows[0];
	const claimed = last?.bonus_date === today;
	const streak = last && (claimed || last.bonus_date === addDays(today, -1)) ? last.streak : 0;
	// 未受取なら「今日受け取ると何ptか」を出す
	const todayStreak = claimed ? streak : streak + 1;

	return {
		claimed_today: claimed,
		streak,
		longest_streak: Math.max(0, ...rows.map((r) => r.streak)),
		total_days: rows.length,
		today_points: pointsFor(Math.max(todayStreak, 1)),
		next_points: pointsFor(todayStreak + 1),
		max_points: MAX_POINTS,
		...titleFor(Math.max(todayStreak, 1)),
		recent_dates: rows.slice(0, 30).map((r) => r.bonus_date),
		rewards: REWARDS,
		total_points: sum.total,
		display_tier: displayTier(user.display_tier, sum.total),
		lucky_pending: rows.length > 0 && !claimed && streak === 0,
		lucky_min: LUCKY_MIN,
		lucky_max: LUCKY_MAX,
	};
}

export async function claim(db: D1Database, user: User): Promise<{ bonus: Bonus; newly: boolean }> {
	const now = jstNow();
	const find = () =>
		first<Bonus>(db, "SELECT * FROM login_bonuses WHERE user_id = ? AND bonus_date = ?", user.id, now.today);
	const existing = await find();
	if (existing) return { bonus: existing, newly: false };

	const last = (await history(db, user.id))[0];
	const continued = last?.bonus_date === addDays(now.today, -1);
	const streak = continued ? last.streak + 1 : 1;
	// 初回の人は対象外（切れた連続が無いので）
	const lucky = continued || !last ? 0 : randInt(LUCKY_MIN, LUCKY_MAX);
	const bonus: Bonus = { bonus_date: now.today, points: pointsFor(streak) + lucky, streak, lucky_points: lucky };

	try {
		await db.batch([
			insert(db, "login_bonuses", { id: uuid(), user_id: user.id, ...bonus, created_at: nowDb() }),
			pointLog(db, {
				userId: user.id,
				points: bonus.points,
				reason: `login_bonus:${streak}日連続${lucky ? ` +ラッキー${lucky}pt` : ""}`,
				period: now,
			}),
		]);
	} catch (err) {
		// 二重押しで同時に届いた場合は、先に入った方を返す
		const raced = isUniqueViolation(err) ? await find() : null;
		if (raced) return { bonus: raced, newly: false };
		throw err;
	}
	return { bonus, newly: true };
}
