// 朝活プログラム。/admin/* は管理者のみ

import { Hono } from "hono";
import { z } from "zod";
import { all, first, insert, run, stmt, update, uuid } from "../db";
import { postMorningDeclaration } from "../discord";
import type { AppEnv } from "../env";
import { body, discordId, HttpError, int, str } from "../http";
import * as service from "../services/morning";
import { requireAdmin, userOr404 } from "../services/users";
import { nowDb } from "../time";

export const morning = new Hono<AppEnv>();

morning.get("/status", async (c) => c.json(await service.status(c.env.DB, await userOr404(c.env.DB, discordId(c)))));

morning.post("/checkin", async (c) => {
	const user = await userOr404(c.env.DB, discordId(c));
	const { record, newly } = await service.checkin(c.env.DB, user);
	return c.json({
		newly_checked_in: newly,
		points: record.points,
		streak: record.streak,
		lucky_points: record.lucky_points,
		roulette_points: record.roulette_points,
		status: await service.status(c.env.DB, user),
	});
});

morning.post("/tasks/:id/toggle", async (c) => {
	const id = discordId(c);
	const { done } = await body(c, z.object({ done: z.boolean() }));
	const user = await userOr404(c.env.DB, id);
	const delta = await service.toggleTask(c.env.DB, user, c.req.param("id"), done);
	return c.json({ delta_points: delta, status: await service.status(c.env.DB, user) });
});

/** 朝活宣言を自分の times チャンネルに投稿する */
morning.post("/post", async (c) => {
	const id = discordId(c);
	const { content } = await body(c, z.object({ content: str(1, 1900) }));
	const user = await userOr404(c.env.DB, id);
	if (!user.discord_channel_id) {
		throw new HttpError(400, "投稿先の times チャンネルが見つかりません。運営に連絡してください。");
	}
	const post = await service.createPost(c.env.DB, user, content);
	// 送信に失敗しても記録とポイントは残す（二重投稿を防ぐため）。投稿できたかは message_id の有無で判別できる
	let posted = false;
	try {
		const messageId = await postMorningDeclaration(c.env, user.discord_channel_id, user.discord_id, post.content);
		await run(c.env.DB, "UPDATE morning_posts SET message_id = ? WHERE id = ?", messageId, post.id);
		posted = true;
	} catch (err) {
		console.error("朝活宣言の投稿に失敗", user.id, err);
	}
	return c.json({ posted, points: post.points, status: await service.status(c.env.DB, user) });
});

// --- 管理者 ---

const admin = new Hono<AppEnv>();
admin.use(async (c, next) => {
	await requireAdmin(c.env, discordId(c));
	await next();
});

admin.get("/settings", async (c) => c.json(service.settingOut(await service.getSettings(c.env.DB))));

admin.put("/settings", async (c) => {
	const p = await body(
		c,
		z.object({
			enabled: z.boolean(),
			start_minute: int(0, 1439),
			end_minute: int(0, 1440),
			base_points: int(0, 1000),
			roulette_enabled: z.boolean().default(true),
			roulette_min_points: int(0, 1000).default(1),
			roulette_max_points: int(0, 1000).default(5),
			task_points: int(0, 1000),
			streak_bonus_per_day: int(0, 1000),
			streak_bonus_max: int(0, 10000),
			lucky_enabled: z.boolean().default(true),
			lucky_min_points: int(0, 10000).default(10),
			lucky_max_points: int(0, 10000).default(30),
			post_points: int(0, 1000).default(10),
			post_template: z.string().default(""),
		}),
	);
	if (p.start_minute === p.end_minute) throw new HttpError(422, "開始時刻と終了時刻を同じにはできません");
	if (p.roulette_min_points > p.roulette_max_points) throw new HttpError(422, "ルーレットの下限が上限を超えています");
	if (p.lucky_min_points > p.lucky_max_points) throw new HttpError(422, "ラッキーチャンスの下限が上限を超えています");
	const { id } = await service.getSettings(c.env.DB);
	await update(c.env.DB, "morning_settings", id, { ...p, updated_at: nowDb() }).run();
	return c.json(service.settingOut(await service.getSettings(c.env.DB)));
});

const common = { sort_order: int().default(0), is_active: z.boolean().default(true) };
const taskBody = z.object({
	title: str(1, 120),
	description: z.string().nullable().default(null),
	complete_on_post: z.boolean().default(false),
	...common,
});
const tipBody = z.object({ title: str(1, 120), body: str(1), ...common });

const LIST = "ORDER BY sort_order, created_at";

admin.get("/tasks", async (c) =>
	c.json((await all<service.Task>(c.env.DB, `SELECT * FROM morning_tasks ${LIST}`)).map(service.taskOut)),
);
admin.get("/tips", async (c) =>
	c.json((await all<service.Tip>(c.env.DB, `SELECT * FROM morning_tips ${LIST}`)).map(service.tipOut)),
);

const getTask = async (db: D1Database, id: string) => {
	const task = await first<service.Task>(db, "SELECT * FROM morning_tasks WHERE id = ?", id);
	if (!task) throw new HttpError(404, "Task not found");
	return task;
};
const getTip = async (db: D1Database, id: string) => {
	const tip = await first<service.Tip>(db, "SELECT * FROM morning_tips WHERE id = ?", id);
	if (!tip) throw new HttpError(404, "Tip not found");
	return tip;
};

admin.post("/tasks", async (c) => {
	const id = uuid();
	await insert(c.env.DB, "morning_tasks", { id, ...(await body(c, taskBody)), created_at: nowDb() }).run();
	return c.json(service.taskOut(await getTask(c.env.DB, id)), 201);
});
admin.post("/tips", async (c) => {
	const id = uuid();
	await insert(c.env.DB, "morning_tips", { id, ...(await body(c, tipBody)), created_at: nowDb() }).run();
	return c.json(service.tipOut(await getTip(c.env.DB, id)), 201);
});

admin.put("/tasks/:id", async (c) => {
	const p = await body(c, taskBody);
	const { id } = await getTask(c.env.DB, c.req.param("id"));
	await update(c.env.DB, "morning_tasks", id, p).run();
	return c.json(service.taskOut(await getTask(c.env.DB, id)));
});
admin.put("/tips/:id", async (c) => {
	const p = await body(c, tipBody);
	const { id } = await getTip(c.env.DB, c.req.param("id"));
	await update(c.env.DB, "morning_tips", id, p).run();
	return c.json(service.tipOut(await getTip(c.env.DB, id)));
});

admin.delete("/tasks/:id", async (c) => {
	const { id } = await getTask(c.env.DB, c.req.param("id"));
	// 消化記録が残っているタスクは履歴を壊さないよう非表示にとどめる
	const sql = (await service.hasTaskHistory(c.env.DB, id))
		? "UPDATE morning_tasks SET is_active = 0 WHERE id = ?"
		: "DELETE FROM morning_tasks WHERE id = ?";
	await stmt(c.env.DB, sql, id).run();
	return c.body(null, 204);
});
admin.delete("/tips/:id", async (c) => {
	const { id } = await getTip(c.env.DB, c.req.param("id"));
	await stmt(c.env.DB, "DELETE FROM morning_tips WHERE id = ?", id).run();
	return c.body(null, 204);
});

morning.route("/admin", admin);
