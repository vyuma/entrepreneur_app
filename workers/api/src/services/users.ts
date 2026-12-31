import { all, first, num } from "../db";
import type { Env } from "../env";
import { HttpError } from "../http";
import { iso } from "../time";

export type User = {
	id: string;
	discord_id: string;
	username: string;
	display_name: string | null;
	avatar_url: string | null;
	bio: string | null;
	business_desc: string | null;
	sns_links: string | null;
	discord_channel_id: string | null;
	created_at: string;
	portfolio_public: number;
	role: string;
	deleted_at: string | null;
	display_tier: string | null;
};

export const nameOf = (u: Pick<User, "display_name" | "username">): string => u.display_name || u.username;

export const findUser = (db: D1Database, discordId: string) =>
	first<User>(db, "SELECT * FROM users WHERE discord_id = ?", discordId);

export const userById = (db: D1Database, id: string) => first<User>(db, "SELECT * FROM users WHERE id = ?", id);

export async function userOr404(db: D1Database, discordId: string): Promise<User> {
	const user = await findUser(db, discordId);
	if (!user) throw new HttpError(404, "User not found");
	return user;
}

export async function usersById(db: D1Database): Promise<Map<string, User>> {
	return new Map((await all<User>(db, "SELECT * FROM users ORDER BY rowid")).map((u) => [u.id, u]));
}

export const snsLinks = (u: User): Record<string, unknown> | null => (u.sns_links ? JSON.parse(u.sns_links) : null);

export const userOut = (u: User) => ({
	id: u.id,
	discord_id: u.discord_id,
	username: u.username,
	display_name: u.display_name,
	avatar_url: u.avatar_url,
	bio: u.bio,
	business_desc: u.business_desc,
	sns_links: snsLinks(u),
	discord_channel_id: u.discord_channel_id,
	portfolio_public: Boolean(u.portfolio_public),
	display_tier: u.display_tier,
	created_at: iso(u.created_at),
});

/** 活動などで得たポイントと作業時間（1時間 = 1ポイント） */
export async function totals(db: D1Database, userId: string) {
	const [activity, minutes] = await Promise.all([
		num(db, "SELECT SUM(points) AS v FROM point_logs WHERE user_id = ?", userId),
		num(db, "SELECT SUM(minutes) AS v FROM time_logs WHERE user_id = ?", userId),
	]);
	const hours = Math.floor(minutes / 60);
	return { activity, minutes, hours, total: activity + hours };
}

export async function sumByUser(db: D1Database, sql: string): Promise<Map<string, number>> {
	return new Map((await all<{ user_id: string; v: number }>(db, sql)).map((r) => [r.user_id, r.v]));
}
export const POINTS_BY_USER = "SELECT user_id, SUM(points) AS v FROM point_logs GROUP BY user_id";
export const MINUTES_BY_USER = "SELECT user_id, SUM(minutes) AS v FROM time_logs GROUP BY user_id";

// --- 権限 ---
// master : MASTER_DISCORD_ID で指定された唯一のユーザー。DB を書き換えても奪えない
// admin  : users.role == "admin"
// member : 一般ユーザー（削除済みユーザーは権限を失う）

export type Role = "master" | "admin" | "member";
export type Actor = { discordId: string; role: Role; user: User | null; isAdmin: boolean; isMaster: boolean };

export function resolveRole(env: Env, user: User | null, discordId: string): Role {
	if (env.MASTER_DISCORD_ID && discordId === env.MASTER_DISCORD_ID) return "master";
	return user && user.deleted_at === null && user.role === "admin" ? "admin" : "member";
}

export async function getActor(env: Env, discordId: string): Promise<Actor> {
	const user = await findUser(env.DB, discordId);
	const role = resolveRole(env, user, discordId);
	return { discordId, role, user, isAdmin: role !== "member", isMaster: role === "master" };
}

export async function requireAdmin(env: Env, discordId: string): Promise<Actor> {
	const actor = await getActor(env, discordId);
	if (!actor.isAdmin) throw new HttpError(403, "この操作には管理者権限が必要です");
	return actor;
}

export async function requireMaster(env: Env, discordId: string): Promise<Actor> {
	const actor = await getActor(env, discordId);
	if (!actor.isMaster) throw new HttpError(403, "この操作には master 権限が必要です");
	return actor;
}

