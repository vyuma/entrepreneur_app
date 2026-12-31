// 管理者向け API。内部トークンに加えて discord_id ベースの権限照合を行う

import { type Context, Hono } from "hono";
import { z } from "zod";
import { all, first, insert, num, stmt, update, uuid } from "../db";
import type { AppEnv } from "../env";
import { body, day, discordId, HttpError, int, query, queryBool, queryInt, str } from "../http";
import { pointLog } from "../services/points";
import {
	type Actor,
	getActor,
	MINUTES_BY_USER,
	nameOf,
	POINTS_BY_USER,
	requireAdmin,
	requireMaster,
	resolveRole,
	sumByUser,
	type User,
	userById,
	usersById,
} from "../services/users";
import { iso, jstNow, nowDb, utcPeriod } from "../time";
import { type InternalEvent, internalEventOut } from "./work";

export const admin = new Hono<AppEnv>();

type Ctx = Context<AppEnv>;
const adminOf = (c: Ctx) => requireAdmin(c.env, discordId(c));

const audit = (
	db: D1Database,
	actor: Actor,
	action: string,
	t: { type: string; id?: string; detail?: string },
): D1PreparedStatement =>
	insert(db, "admin_audit_logs", {
		id: uuid(),
		actor_discord_id: actor.discordId,
		actor_role: actor.role,
		action,
		target_type: t.type,
		target_id: t.id,
		detail: t.detail,
		created_at: nowDb(),
	});

async function target(c: Ctx, id: string): Promise<User> {
	const user = await userById(c.env.DB, id);
	if (!user) throw new HttpError(404, "User not found");
	return user;
}

const adminUserOut = (u: User, points = 0, hours = 0) => ({
	id: u.id,
	discord_id: u.discord_id,
	username: u.username,
	display_name: u.display_name,
	avatar_url: u.avatar_url,
	role: u.role,
	portfolio_public: Boolean(u.portfolio_public),
	deleted_at: iso(u.deleted_at),
	created_at: iso(u.created_at),
	total_points: points,
	total_hours: hours,
});

/** 自分の権限。権限が無くても 200 を返す（フロントの表示制御用） */
admin.get("/me", async (c) => {
	const a = await getActor(c.env, discordId(c));
	return c.json({ discord_id: a.discordId, role: a.role, is_admin: a.isAdmin, is_master: a.isMaster });
});

// --- ユーザー管理 ---

admin.get("/users", async (c) => {
	const actor = await adminOf(c);
	const { include_deleted } = query(c, { include_deleted: queryBool(true) });
	const db = c.env.DB;
	const [users, points, minutes] = await Promise.all([
		all<User>(
			db,
			`SELECT * FROM users ${include_deleted ? "" : "WHERE deleted_at IS NULL"} ORDER BY created_at DESC`,
		),
		sumByUser(db, POINTS_BY_USER),
		sumByUser(db, MINUTES_BY_USER),
	]);
	return c.json(
		users.map((u) => {
			const hours = Math.floor((minutes.get(u.id) ?? 0) / 60);
			const out = adminUserOut(u, (points.get(u.id) ?? 0) + hours, hours);
			// master は表示上も master として見せる
			return actor.isMaster && actor.discordId === u.discord_id ? { ...out, role: actor.role } : out;
		}),
	);
});

/** 論理削除。ポイント履歴・活動実績は監査のため残す */
admin.delete("/users/:id", async (c) => {
	const actor = await adminOf(c);
	const db = c.env.DB;
	const user = await target(c, c.req.param("id"));
	if (user.deleted_at) throw new HttpError(409, "既に削除済みです");
	if (user.id === actor.user?.id) throw new HttpError(400, "自分自身は削除できません");
	if (resolveRole(c.env, user, user.discord_id) === "master") throw new HttpError(403, "master は削除できません");
	if (user.role === "admin" && !actor.isMaster) throw new HttpError(403, "管理者を削除できるのは master のみです");
	const patch = { deleted_at: nowDb(), portfolio_public: 0 };
	await db.batch([
		update(db, "users", user.id, patch),
		audit(db, actor, "delete_user", { type: "user", id: user.id, detail: user.username }),
	]);
	return c.json(adminUserOut({ ...user, ...patch }));
});

admin.post("/users/:id/restore", async (c) => {
	const actor = await adminOf(c);
	const db = c.env.DB;
	const user = await target(c, c.req.param("id"));
	await db.batch([
		update(db, "users", user.id, { deleted_at: null }),
		audit(db, actor, "restore_user", { type: "user", id: user.id, detail: user.username }),
	]);
	return c.json(adminUserOut({ ...user, deleted_at: null }));
});

admin.patch("/users/:id/portfolio", async (c) => {
	const actor = await adminOf(c);
	const p = await body(c, z.object({ public: z.boolean() }));
	const db = c.env.DB;
	const user = await target(c, c.req.param("id"));
	const patch = { portfolio_public: Number(p.public) };
	await db.batch([
		update(db, "users", user.id, patch),
		audit(db, actor, "set_portfolio_visibility", {
			type: "user",
			id: user.id,
			detail: `public=${p.public ? "True" : "False"}`,
		}),
	]);
	return c.json(adminUserOut({ ...user, ...patch }));
});

/** 権限の付与・剥奪は master のみ */
admin.patch("/users/:id/role", async (c) => {
	const actor = await requireMaster(c.env, discordId(c));
	const { role } = await body(c, z.object({ role: z.string() }));
	if (role !== "admin" && role !== "member") throw new HttpError(422, "role は admin か member のみ指定できます");
	const db = c.env.DB;
	const user = await target(c, c.req.param("id"));
	if (user.discord_id === actor.discordId) throw new HttpError(400, "master 自身の権限は変更できません");
	await db.batch([
		update(db, "users", user.id, { role }),
		audit(db, actor, "set_role", { type: "user", id: user.id, detail: `${user.username} -> ${role}` }),
	]);
	return c.json(adminUserOut({ ...user, role }));
});

// --- ポイント付与 ---

type Log = {
	id: string;
	user_id: string;
	points: number;
	reason: string;
	reference_id: string | null;
	period_year: number;
	period_month: number;
	created_at: string;
};
const logOut = (l: Log, u: User | undefined) => ({
	...l,
	created_at: iso(l.created_at),
	username: u?.username ?? null,
	display_name: u?.display_name ?? null,
});

/** ポイントを手動で付与する（マイナス指定で減算） */
admin.post("/points", async (c) => {
	const actor = await adminOf(c);
	const p = await body(c, z.object({ user_id: z.string(), points: int(), reason: str(1, 200) }));
	const db = c.env.DB;
	const user = await target(c, p.user_id);
	if (user.deleted_at) throw new HttpError(400, "削除済みユーザーには付与できません");
	if (p.points === 0) throw new HttpError(422, "0 は指定できません");
	const id = uuid();
	await db.batch([
		pointLog(db, { id, userId: user.id, points: p.points, reason: `manual:${p.reason}`, period: utcPeriod() }),
		audit(db, actor, "grant_points", {
			type: "user",
			id: user.id,
			detail: `${p.points > 0 ? "+" : ""}${p.points}pt / ${p.reason}`,
		}),
	]);
	const log = (await first<Log>(db, "SELECT * FROM point_logs WHERE id = ?", id)) as Log;
	return c.json(logOut(log, user), 201);
});

admin.get("/points/history", async (c) => {
	await adminOf(c);
	const { user_id, limit } = query(c, { user_id: z.string().optional(), limit: queryInt(100, 1, 500) });
	const db = c.env.DB;
	const [logs, users] = await Promise.all([
		all<Log>(
			db,
			`SELECT * FROM point_logs ${user_id ? "WHERE user_id = ?" : ""} ORDER BY created_at DESC LIMIT ?`,
			...(user_id ? [user_id] : []),
			limit,
		),
		usersById(db),
	]);
	return c.json(logs.map((l) => logOut(l, users.get(l.user_id))));
});

// --- 自団体イベント ---

admin.post("/internal-events", async (c) => {
	const actor = await adminOf(c);
	const p = await body(
		c,
		z.object({
			name: z.string(),
			event_date: day,
			event_end_date: day.nullish(),
			venue: z.string().nullish(),
			description: z.string().nullish(),
		}),
	);
	const db = c.env.DB;
	const id = uuid();
	await db.batch([
		insert(db, "internal_events", { id, ...p, created_by: actor.user?.id, created_at: nowDb() }),
		audit(db, actor, "create_event", { type: "event", detail: p.name }),
	]);
	const event = (await first<InternalEvent>(db, "SELECT * FROM internal_events WHERE id = ?", id)) as InternalEvent;
	return c.json(internalEventOut(event), 201);
});

admin.delete("/internal-events/:id", async (c) => {
	const actor = await adminOf(c);
	const db = c.env.DB;
	const event = await first<InternalEvent>(db, "SELECT * FROM internal_events WHERE id = ?", c.req.param("id"));
	if (!event) throw new HttpError(404, "Event not found");
	await db.batch([
		audit(db, actor, "delete_event", { type: "event", id: event.id, detail: event.name }),
		stmt(db, "DELETE FROM internal_events WHERE id = ?", event.id),
	]);
	return c.body(null, 204);
});

// --- 統計（グラフ用） ---

admin.get("/stats", async (c) => {
	await adminOf(c);
	const { months } = query(c, { months: queryInt(12, 1, 36) });
	const db = c.env.DB;
	const [users, minutes, monthly, entries, achievements] = await Promise.all([
		all<User>(db, "SELECT * FROM users ORDER BY rowid"),
		sumByUser(db, MINUTES_BY_USER),
		all<{ user_id: string; period: string; points: number }>(
			db,
			`SELECT user_id, printf('%04d-%02d', period_year, period_month) AS period, SUM(points) AS points
			 FROM point_logs GROUP BY user_id, period`,
		),
		num(db, "SELECT COUNT(*) AS v FROM competition_entries"),
		num(db, "SELECT COUNT(*) AS v FROM competition_entries WHERE status = 'achieve'"),
	]);
	const active = users.filter((u) => u.deleted_at === null);

	// 直近 months ヶ月（データが無い月も 0 で埋める）
	const now = jstNow();
	const periods = Array.from({ length: months }, (_, i) =>
		new Date(Date.UTC(now.year, now.month - months + i, 1)).toISOString().slice(0, 7),
	);
	const sum = (rows: { points: number }[]) => rows.reduce((s, r) => s + r.points, 0);
	const totalMinutes = [...minutes.values()].reduce((s, m) => s + m, 0);
	const totalHours = Math.floor(totalMinutes / 60);

	return c.json({
		total_members: users.length,
		active_members: active.length,
		deleted_members: users.length - active.length,
		admin_count: active.filter((u) => u.role === "admin").length,
		total_points: sum(monthly) + totalHours,
		total_hours: totalHours,
		total_entries: entries,
		total_achievements: achievements,
		monthly_points: periods.map((period) => ({ period, points: sum(monthly.filter((r) => r.period === period)) })),
		// 累積メンバー数
		monthly_members: periods.map((period) => ({
			period,
			points: users.filter((u) => u.created_at.slice(0, 7) <= period).length,
		})),
		member_trends: active
			.map((u) => {
				const mine = monthly.filter((r) => r.user_id === u.id);
				return {
					user_id: u.id,
					name: nameOf(u),
					total_points: sum(mine) + Math.floor((minutes.get(u.id) ?? 0) / 60),
					monthly: periods.map((period) => ({ period, points: mine.find((r) => r.period === period)?.points ?? 0 })),
				};
			})
			.sort((a, b) => b.total_points - a.total_points),
	});
});

admin.get("/audit-logs", async (c) => {
	await adminOf(c);
	const { limit } = query(c, { limit: queryInt(100, 1, 500) });
	const rows = await all<{ created_at: string }>(
		c.env.DB,
		"SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT ?",
		limit,
	);
	return c.json(rows.map((r) => ({ ...r, created_at: iso(r.created_at) })));
});
