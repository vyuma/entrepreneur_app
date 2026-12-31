// NueStar 主催コンペ

import { type Context, Hono } from "hono";
import { z } from "zod";
import { all, first, insert, isUniqueViolation, stmt, update, uuid } from "../db";
import type { AppEnv } from "../env";
import { body, day, discordId, HttpError, int, str } from "../http";
import * as service from "../services/events";
import { pointLog } from "../services/points";
import { type Actor, getActor, requireAdmin, type User, userById } from "../services/users";
import { nowDb, utcPeriod } from "../time";

export const events = new Hono<AppEnv>();

type Ctx = Context<AppEnv>;
const actorOf = (c: Ctx) => getActor(c.env, discordId(c));
const adminOf = (c: Ctx) => requireAdmin(c.env, discordId(c));

function me(actor: Actor): User {
	if (!actor.user) throw new HttpError(404, "ユーザーが見つかりません");
	return actor.user;
}

events.get("/", async (c) => {
	const actor = await actorOf(c);
	const rows = await all<service.Event>(c.env.DB, "SELECT * FROM nuestar_events ORDER BY created_at DESC");
	return c.json(await Promise.all(rows.map((e) => service.summary(c.env.DB, e, actor))));
});

const eventFields = {
	description: z.string().nullish(),
	event_date: day.nullish(),
	venue: z.string().nullish(),
	start_time: z.string().nullish(),
};

events.post("/", async (c) => {
	const actor = await adminOf(c);
	const p = await body(
		c,
		z.object({
			name: str(1, 100),
			slide_required: z.boolean().default(true),
			buffer_seconds: int(0, 1800).default(60),
			...eventFields,
		}),
	);
	const id = uuid();
	await insert(c.env.DB, "nuestar_events", {
		id,
		...p,
		phase: "entry",
		created_by: actor.user?.id,
		created_at: nowDb(),
	}).run();
	return c.json(await service.summary(c.env.DB, await service.eventOr404(c.env.DB, id), actor), 201);
});

events.patch("/:id", async (c) => {
	const actor = await adminOf(c);
	const p = await body(
		c,
		z.object({
			name: z.string().nullish(),
			slide_required: z.boolean().nullish(),
			phase: z.string().nullish(),
			buffer_seconds: int(0, 1800).nullish(),
			...eventFields,
		}),
	);
	const event = await service.eventOr404(c.env.DB, c.req.param("id"));
	if (p.phase != null && !service.PHASES.includes(p.phase)) {
		throw new HttpError(422, `phase は ${service.PHASES.join(", ")} のいずれかです`);
	}
	// 送られてきた項目だけ更新する。null で消せるのは任意の項目だけ
	const patch = Object.fromEntries(
		Object.entries(p).filter(([k, v]) => v !== undefined && (v !== null || k in eventFields)),
	);
	if (Object.keys(patch).length) await update(c.env.DB, "nuestar_events", event.id, patch).run();
	return c.json(await service.summary(c.env.DB, await service.eventOr404(c.env.DB, event.id), actor));
});

events.delete("/:id", async (c) => {
	await adminOf(c);
	const db = c.env.DB;
	const { id } = await service.eventOr404(db, c.req.param("id"));
	await db.batch([
		stmt(db, "DELETE FROM nuestar_event_awards WHERE event_id = ?", id),
		stmt(db, "DELETE FROM nuestar_event_votes WHERE event_id = ?", id),
		stmt(db, "DELETE FROM nuestar_event_entries WHERE event_id = ?", id),
		stmt(db, "DELETE FROM nuestar_events WHERE id = ?", id),
	]);
	return c.body(null, 204);
});

events.get("/:id", async (c) => c.json(await service.detail(c.env.DB, c.req.param("id"), await actorOf(c))));

// --- 申込 ---

events.post("/:id/entries", async (c) => {
	const actor = await actorOf(c);
	const p = await body(
		c,
		z.object({
			title: str(1, 120),
			summary: z.string().nullish(),
			team_name: str(1, 80),
			presenters: str(1, 200),
			talk_seconds: int(10, 3600),
			qa_seconds: int(0, 3600).default(0),
		}),
	);
	const db = c.env.DB;
	const event = await service.eventOr404(db, c.req.param("id"));
	const user = me(actor);
	if (event.phase !== "entry") throw new HttpError(400, "申込受付は終了しています");
	const id = uuid();
	try {
		await insert(db, "nuestar_event_entries", {
			id,
			event_id: event.id,
			user_id: user.id,
			...p,
			status: "pending",
			created_at: nowDb(),
		}).run();
	} catch (err) {
		if (isUniqueViolation(err)) throw new HttpError(409, "既に申し込み済みです");
		throw err;
	}
	return c.json(service.entryOut(await service.entryOr404(db, id, event.id), user), 201);
});

/** 承認された本人がスライド URL を提出する */
events.put("/:id/entries/me/slide", async (c) => {
	const actor = await actorOf(c);
	const p = await body(c, z.object({ slide_url: str(1) }));
	const db = c.env.DB;
	const event = await service.eventOr404(db, c.req.param("id"));
	const user = me(actor);
	const entry = await service.myEntry(db, event.id, user.id);
	if (!entry) throw new HttpError(404, "申込がありません");
	if (entry.status !== "approved") throw new HttpError(400, "承認後にスライドを提出できます");
	const url = p.slide_url.trim();
	if (!/^https?:\/\//.test(url)) throw new HttpError(422, "URL は http:// または https:// で始めてください");
	await update(db, "nuestar_event_entries", entry.id, { slide_url: url }).run();
	return c.json(service.entryOut({ ...entry, slide_url: url }, user));
});

/** 本人が申込を取り下げる（受付中のみ） */
events.delete("/:id/entries/me", async (c) => {
	const actor = await actorOf(c);
	const db = c.env.DB;
	const event = await service.eventOr404(db, c.req.param("id"));
	const user = me(actor);
	if (event.phase !== "entry") throw new HttpError(400, "受付中のみ取り下げできます");
	const entry = await service.myEntry(db, event.id, user.id);
	if (entry) {
		await db.batch([
			stmt(db, "DELETE FROM nuestar_event_awards WHERE entry_id = ?", entry.id),
			stmt(db, "DELETE FROM nuestar_event_votes WHERE entry_id = ?", entry.id),
			stmt(db, "DELETE FROM nuestar_event_entries WHERE id = ?", entry.id),
		]);
	}
	return c.body(null, 204);
});

events.post("/:id/entries/:entryId/review", async (c) => {
	const actor = await adminOf(c);
	const p = await body(c, z.object({ approve: z.boolean(), reject_reason: z.string().nullish() }));
	const db = c.env.DB;
	const event = await service.eventOr404(db, c.req.param("id"));
	const entry = await service.entryOr404(db, c.req.param("entryId"), event.id);
	await update(db, "nuestar_event_entries", entry.id, {
		status: p.approve ? "approved" : "rejected",
		reject_reason: p.approve ? null : p.reject_reason,
		reviewed_by: actor.user?.id,
		reviewed_at: nowDb(),
	}).run();
	return c.json(service.entryOut(await service.entryOr404(db, entry.id, event.id), await userById(db, entry.user_id)));
});

// --- 投票 ---

/** 1人1票。自分の発表には投票できない。投票済みなら入れ替える */
events.post("/:id/vote", async (c) => {
	const actor = await actorOf(c);
	const p = await body(c, z.object({ entry_id: z.string(), comment: str(0, 200).nullish() }));
	const db = c.env.DB;
	const event = await service.eventOr404(db, c.req.param("id"));
	const user = me(actor);
	if (event.phase !== "voting") throw new HttpError(400, "現在は投票を受け付けていません");
	const entry = await service.entryOr404(db, p.entry_id, event.id);
	if (entry.status !== "approved") throw new HttpError(400, "承認された発表にのみ投票できます");
	if (entry.user_id === user.id) throw new HttpError(400, "自分の発表には投票できません");
	await stmt(
		db,
		`INSERT INTO nuestar_event_votes (id, event_id, voter_id, entry_id, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT (event_id, voter_id) DO UPDATE SET entry_id = excluded.entry_id, comment = excluded.comment`,
		uuid(),
		event.id,
		user.id,
		entry.id,
		p.comment,
		nowDb(),
	).run();
	return c.json(await service.detail(db, event.id, actor));
});

// --- タイムテーブル（管理者のみ） ---

const setOrder = (db: D1Database, ids: string[]) =>
	ids.length
		? db.batch(ids.map((id, i) => stmt(db, "UPDATE nuestar_event_entries SET order_index = ? WHERE id = ?", i + 1, id)))
		: Promise.resolve([]);

events.post("/:id/shuffle", async (c) => {
	const actor = await adminOf(c);
	const db = c.env.DB;
	const event = await service.eventOr404(db, c.req.param("id"));
	const ids = (await service.approvedEntries(db, event.id)).map((e) => e.id);
	for (let i = ids.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[ids[i], ids[j]] = [ids[j], ids[i]];
	}
	await setOrder(db, ids);
	return c.json(await service.detail(db, event.id, actor));
});

/** 発表順を並べ替える。渡されなかった発表は末尾に回す */
events.put("/:id/order", async (c) => {
	const actor = await adminOf(c);
	const p = await body(c, z.object({ entry_ids: z.array(z.string()) }));
	const db = c.env.DB;
	const event = await service.eventOr404(db, c.req.param("id"));
	const approved = service.sortEntries(await service.approvedEntries(db, event.id)).map((e) => e.id);
	const given = [...new Set(p.entry_ids)].filter((id) => approved.includes(id));
	await setOrder(db, [...given, ...approved.filter((id) => !given.includes(id))]);
	return c.json(await service.detail(db, event.id, actor));
});

/** 特定の発表の開始時刻を固定する（null で自動計算に戻す） */
events.put("/:id/entries/:entryId/schedule", async (c) => {
	const actor = await adminOf(c);
	const p = await body(c, z.object({ scheduled_at: z.string().nullish() }));
	const db = c.env.DB;
	const event = await service.eventOr404(db, c.req.param("id"));
	const entry = await service.entryOr404(db, c.req.param("entryId"), event.id);
	const value = p.scheduled_at?.trim() || null;
	if (value !== null && service.parseHhmm(value) === null) throw new HttpError(422, "時刻は HH:MM 形式で入力してください");
	await update(db, "nuestar_event_entries", entry.id, { scheduled_at: value }).run();
	return c.json(await service.detail(db, event.id, actor));
});

events.put("/:id/entries/:entryId/time", async (c) => {
	const actor = await adminOf(c);
	const p = await body(c, z.object({ talk_seconds: int(10, 3600).nullish(), qa_seconds: int(0, 3600).nullish() }));
	const db = c.env.DB;
	const event = await service.eventOr404(db, c.req.param("id"));
	const entry = await service.entryOr404(db, c.req.param("entryId"), event.id);
	await update(db, "nuestar_event_entries", entry.id, {
		talk_seconds: p.talk_seconds ?? entry.talk_seconds,
		qa_seconds: p.qa_seconds ?? entry.qa_seconds,
	}).run();
	return c.json(await service.detail(db, event.id, actor));
});

// --- 賞（管理者のみ） ---

/** 賞を授与する。points を指定するとアントレポイントも同時に付与する */
events.post("/:id/awards", async (c) => {
	const actor = await adminOf(c);
	const p = await body(
		c,
		z.object({ entry_id: z.string(), name: str(1, 60), note: z.string().nullish(), points: int(0, 1000).default(0) }),
	);
	const db = c.env.DB;
	const event = await service.eventOr404(db, c.req.param("id"));
	const entry = await service.entryOr404(db, p.entry_id, event.id);
	if (entry.status !== "approved") throw new HttpError(400, "承認された発表にのみ授与できます");
	const name = p.name.trim();
	await db.batch([
		insert(db, "nuestar_event_awards", {
			id: uuid(),
			event_id: event.id,
			entry_id: entry.id,
			name,
			note: p.note,
			points: p.points,
			created_by: actor.user?.id,
			created_at: nowDb(),
		}),
		...(p.points > 0
			? [
					pointLog(db, {
						userId: entry.user_id,
						points: p.points,
						reason: `award:${event.name}／${name}`,
						referenceId: entry.id,
						period: utcPeriod(),
					}),
				]
			: []),
	]);
	return c.json(await service.detail(db, event.id, actor), 201);
});

/** 賞を取り消す。付与したポイントも打ち消す */
events.delete("/:id/awards/:awardId", async (c) => {
	const actor = await adminOf(c);
	const db = c.env.DB;
	const event = await service.eventOr404(db, c.req.param("id"));
	const award = await first<service.Award>(
		db,
		"SELECT * FROM nuestar_event_awards WHERE id = ? AND event_id = ?",
		c.req.param("awardId"),
		event.id,
	);
	if (!award) throw new HttpError(404, "賞が見つかりません");
	const entry = await service.entryOr404(db, award.entry_id, event.id);
	await db.batch([
		stmt(db, "DELETE FROM nuestar_event_awards WHERE id = ?", award.id),
		...(award.points > 0
			? [
					pointLog(db, {
						userId: entry.user_id,
						points: -award.points,
						reason: `award_revoked:${award.name}`,
						referenceId: entry.id,
						period: utcPeriod(),
					}),
				]
			: []),
	]);
	return c.json(await service.detail(db, event.id, actor));
});
