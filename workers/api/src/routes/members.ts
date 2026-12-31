// ユーザー・メンバー一覧・プロフィール・ポイント・ティア・ログインボーナス

import { Hono } from "hono";
import { z } from "zod";
import { all, first, insert, isUniqueViolation, num, stmt, update, uuid } from "../db";
import { createUserChannel, discordEnabled, postAdminNotification, postChannelWelcome, postIntro } from "../discord";
import type { AppEnv, Env } from "../env";
import { body, discordId, HttpError, query, queryInt, str } from "../http";
import * as bonus from "../services/login-bonus";
import { currentTier, displayTier, isTier, unlockedTiers } from "../services/tiers";
import {
	MINUTES_BY_USER,
	nameOf,
	POINTS_BY_USER,
	snsLinks,
	sumByUser,
	totals,
	type User,
	userById,
	userOr404,
	userOut,
} from "../services/users";
import { iso, nowDb, parseDb } from "../time";

// --- /api/users ---

export const users = new Hono<AppEnv>();

/** 新規ユーザーの times チャンネル作成・案内・管理者への通知 */
async function setupNewUser(env: Env, user: User): Promise<void> {
	if (!discordEnabled(env)) return;
	try {
		const channelId = await createUserChannel(env, user.discord_id, user.username);
		await stmt(env.DB, "UPDATE users SET discord_channel_id = ? WHERE id = ?", channelId, user.id).run();
		await postChannelWelcome(env, channelId, user.discord_id, user.username).catch((e) =>
			console.error("案内の投稿に失敗", user.id, e),
		);
		await postAdminNotification(env, user.discord_id, user.username, iso(user.created_at));
	} catch (err) {
		console.error("新規ユーザーの Discord 準備に失敗", user.id, err);
	}
}

users.post("/", async (c) => {
	const p = await body(
		c,
		z.object({
			discord_id: z.string(),
			username: z.string(),
			display_name: z.string().nullish(),
			avatar_url: z.string().nullish(),
		}),
	);
	const db = c.env.DB;
	try {
		await insert(db, "users", { id: uuid(), ...p, role: "member", portfolio_public: 0, created_at: nowDb() }).run();
	} catch (err) {
		if (!isUniqueViolation(err)) throw err;
		return c.json(userOut(await userOr404(db, p.discord_id)));
	}
	const user = await userOr404(db, p.discord_id);
	c.executionCtx.waitUntil(setupNewUser(c.env, user));
	return c.json(userOut(user));
});

users.get("/me", async (c) => c.json(userOut(await userOr404(c.env.DB, discordId(c)))));

users.patch("/:id/channel", async (c) => {
	const p = await body(c, z.object({ discord_channel_id: z.string() }));
	const user = await userOr404(c.env.DB, c.req.param("id"));
	await update(c.env.DB, "users", user.id, p).run();
	return c.json(userOut({ ...user, ...p }));
});

// --- /api/profile ---

export const profile = new Hono<AppEnv>();

profile.put("/", async (c) => {
	const id = discordId(c);
	const p = await body(
		c,
		z.object({
			display_name: z.string().nullish(),
			bio: z.string().nullish(),
			business_desc: z.string().nullish(),
			sns_links: z.record(z.string(), z.unknown()).nullish(),
		}),
	);
	const before = await userOr404(c.env.DB, id);
	const user: User = {
		...before,
		display_name: p.display_name ?? before.display_name,
		bio: p.bio ?? before.bio,
		business_desc: p.business_desc ?? before.business_desc,
		sns_links: p.sns_links ? JSON.stringify(p.sns_links) : before.sns_links,
	};
	await update(c.env.DB, "users", user.id, {
		display_name: user.display_name,
		bio: user.bio,
		business_desc: user.business_desc,
		sns_links: user.sns_links,
	}).run();
	if (discordEnabled(c.env)) {
		c.executionCtx.waitUntil(
			postIntro(c.env, {
				discordId: user.discord_id,
				name: nameOf(user),
				bio: user.bio ?? "",
				business: user.business_desc ?? "",
				sns: snsLinks(user) ?? {},
				avatarUrl: user.avatar_url ?? "",
			}).catch((e) => console.error("自己紹介の投稿に失敗", user.id, e)),
		);
	}
	return c.json(userOut(user));
});

// --- /api/members ---

export const members = new Hono<AppEnv>();

type Skill = { id: string; user_id: string; label: string; source: string };
const skillOut = (s: Skill) => ({ id: s.id, label: s.label, source: s.source });

const memberOut = (u: User, points: number, minutes: number, skills: string[], achievements: number) => {
	const hours = Math.floor(minutes / 60);
	return {
		id: u.id,
		discord_id: u.discord_id,
		username: u.username,
		display_name: u.display_name,
		avatar_url: u.avatar_url,
		bio: u.bio,
		business_desc: u.business_desc,
		sns_links: snsLinks(u),
		created_at: iso(u.created_at),
		total_points: points + hours,
		total_hours: hours,
		skills,
		achievement_count: achievements,
		portfolio_public: Boolean(u.portfolio_public),
	};
};

async function listMembers(db: D1Database, sort: string) {
	const [rows, points, minutes, achievements, skills] = await Promise.all([
		all<User>(db, "SELECT * FROM users WHERE deleted_at IS NULL ORDER BY rowid"),
		sumByUser(db, POINTS_BY_USER),
		sumByUser(db, MINUTES_BY_USER),
		sumByUser(db, "SELECT user_id, COUNT(*) AS v FROM competition_entries WHERE status = 'achieve' GROUP BY user_id"),
		all<Skill>(db, "SELECT * FROM user_skills ORDER BY rowid"),
	]);
	const list = rows.map((u) =>
		memberOut(
			u,
			points.get(u.id) ?? 0,
			minutes.get(u.id) ?? 0,
			skills.filter((s) => s.user_id === u.id).map((s) => s.label),
			achievements.get(u.id) ?? 0,
		),
	);
	const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	if (sort === "points") list.sort((a, b) => b.total_points - a.total_points);
	else if (sort === "hours") list.sort((a, b) => b.total_hours - a.total_hours);
	else if (sort === "achievements") list.sort((a, b) => b.achievement_count - a.achievement_count);
	else if (sort === "name") list.sort((a, b) => cmp(nameOf(a).toLowerCase(), nameOf(b).toLowerCase()));
	else list.sort((a, b) => cmp(b.created_at, a.created_at));
	return list;
}

members.get("/", async (c) => c.json(await listMembers(c.env.DB, c.req.query("sort") ?? "created_at")));

members.get("/ranking", async (c) => {
	const { limit } = query(c, { limit: queryInt(20, 0, 1000) });
	return c.json((await listMembers(c.env.DB, "points")).slice(0, limit));
});

members.get("/skills", async (c) => {
	const rows = await all<{ label: string }>(c.env.DB, "SELECT DISTINCT label FROM user_skills ORDER BY label");
	return c.json(rows.map((r) => r.label));
});

members.get("/skills/me", async (c) => {
	const user = await userOr404(c.env.DB, discordId(c));
	const rows = await all<Skill>(c.env.DB, "SELECT * FROM user_skills WHERE user_id = ? ORDER BY rowid", user.id);
	return c.json(rows.map(skillOut));
});

members.post("/skills", async (c) => {
	const id = discordId(c);
	const label = (await body(c, z.object({ label: str(1, 40) }))).label.trim();
	const db = c.env.DB;
	const user = await userOr404(db, id);
	const existing = await first<Skill>(db, "SELECT * FROM user_skills WHERE user_id = ? AND label = ?", user.id, label);
	if (existing) return c.json(skillOut(existing), 201);
	const skill: Skill = { id: uuid(), user_id: user.id, label, source: "self" };
	await insert(db, "user_skills", { ...skill, created_at: nowDb() }).run();
	return c.json(skillOut(skill), 201);
});

members.delete("/skills/:id", async (c) => {
	const db = c.env.DB;
	const user = await userOr404(db, discordId(c));
	const skill = await first<Skill>(db, "SELECT * FROM user_skills WHERE id = ?", c.req.param("id"));
	if (!skill) throw new HttpError(404, "Skill not found");
	if (skill.user_id !== user.id) throw new HttpError(403, "削除できるのは本人のみです");
	await stmt(db, "DELETE FROM user_skills WHERE id = ?", skill.id).run();
	return c.body(null, 204);
});

members.get("/:id", async (c) => {
	const db = c.env.DB;
	const user = await userById(db, c.req.param("id"));
	if (!user || user.deleted_at) throw new HttpError(404, "Member not found");
	const [sum, achievements, skills] = await Promise.all([
		totals(db, user.id),
		num(db, "SELECT COUNT(*) AS v FROM competition_entries WHERE user_id = ? AND status = 'achieve'", user.id),
		all<Skill>(db, "SELECT * FROM user_skills WHERE user_id = ? ORDER BY rowid", user.id),
	]);
	return c.json(memberOut(user, sum.activity, sum.minutes, skills.map((s) => s.label), achievements));
});

// --- /api/points ---

export const points = new Hono<AppEnv>();

points.get("/me", async (c) => {
	const db = c.env.DB;
	const user = await userOr404(db, discordId(c));
	const [sum, activities, logs] = await Promise.all([
		totals(db, user.id),
		num(db, "SELECT COUNT(*) AS v FROM activities WHERE user_id = ?", user.id),
		all<{ points: number; reason: string; period_year: number; period_month: number; created_at: string }>(
			db,
			`SELECT points, reason, period_year, period_month, created_at FROM point_logs
			 WHERE user_id = ? ORDER BY created_at DESC`,
			user.id,
		),
	]);
	return c.json({
		total_points: sum.total,
		activity_points: sum.activity,
		time_points: sum.hours,
		days_since_joined: Math.floor((Date.now() - parseDb(user.created_at).getTime()) / 86_400_000),
		total_minutes: sum.minutes,
		total_activities: activities,
		logs: logs.map((l) => ({ ...l, created_at: iso(l.created_at) })),
	});
});

// --- /api/time-logs ---

export const timeLogs = new Hono<AppEnv>();

timeLogs.get("/summary", async (c) => {
	const db = c.env.DB;
	const user = await userOr404(db, discordId(c));
	const [monthly, recent] = await Promise.all([
		all<{ month: string; minutes: number }>(
			db,
			`SELECT strftime('%Y-%m', created_at) AS month, SUM(minutes) AS minutes FROM time_logs
			 WHERE user_id = ? GROUP BY month ORDER BY month`,
			user.id,
		),
		all<{ minutes: number; created_at: string }>(
			db,
			"SELECT minutes, created_at FROM time_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 10",
			user.id,
		),
	]);
	const thisMonth = new Date().toISOString().slice(0, 7);
	return c.json({
		total_minutes: monthly.reduce((sum, m) => sum + m.minutes, 0),
		month_minutes: monthly.find((m) => m.month === thisMonth)?.minutes ?? 0,
		monthly: monthly.map((m) => ({
			year: Number(m.month.slice(0, 4)),
			month: Number(m.month.slice(5)),
			minutes: m.minutes,
		})),
		recent_logs: recent.map((r) => ({ minutes: r.minutes, created_at: iso(r.created_at) })),
	});
});

// --- /api/tier ---

export const tier = new Hono<AppEnv>();

const tierState = (preference: string | null, total: number) => ({
	total_points: total,
	current_tier: currentTier(total),
	display_tier: displayTier(preference, total),
	preference,
	unlocked: unlockedTiers(total),
});

tier.get("/", async (c) => {
	const user = await userOr404(c.env.DB, discordId(c));
	return c.json(tierState(user.display_tier, (await totals(c.env.DB, user.id)).total));
});

/** 表示ティアを変更する。到達済みの色のみ。null で「現在ランクに自動追従」に戻る */
tier.put("/", async (c) => {
	const id = discordId(c);
	const wanted = (await body(c, z.object({ tier: z.string().nullish() }))).tier ?? null;
	const user = await userOr404(c.env.DB, id);
	const { total } = await totals(c.env.DB, user.id);
	if (wanted !== null) {
		if (!isTier(wanted)) throw new HttpError(422, "存在しないランクです");
		if (!unlockedTiers(total).includes(wanted)) throw new HttpError(403, "まだ到達していないランクは選べません");
	}
	await update(c.env.DB, "users", user.id, { display_tier: wanted }).run();
	return c.json(tierState(wanted, total));
});

// --- /api/login-bonus ---

export const loginBonus = new Hono<AppEnv>();

loginBonus.get("/status", async (c) => c.json(await bonus.status(c.env.DB, await userOr404(c.env.DB, discordId(c)))));

loginBonus.post("/claim", async (c) => {
	const user = await userOr404(c.env.DB, discordId(c));
	const { bonus: b, newly } = await bonus.claim(c.env.DB, user);
	return c.json({
		newly_claimed: newly,
		points: b.points,
		streak: b.streak,
		...bonus.titleFor(b.streak),
		lucky_points: b.lucky_points,
		status: await bonus.status(c.env.DB, user),
	});
});
