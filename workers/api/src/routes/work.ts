// 活動実績・コンペ・ダッシュボード・ポートフォリオ・目標・TODO・本棚

import { Hono } from "hono";
import { z } from "zod";
import { all, insert, stmt, uuid } from "../db";
import type { AppEnv } from "../env";
import { body, day, discordId, HttpError, int, query, queryBool, queryInt, str } from "../http";
import * as act from "../services/activities";
import * as bookService from "../services/books";
import * as comp from "../services/competitions";
import * as entry from "../services/entries";
import * as goalService from "../services/goals";
import { displayTier } from "../services/tiers";
import * as todoService from "../services/todos";
import { snsLinks, totals, type User, userById, userOr404, usersById } from "../services/users";
import { addDays, diffDays, iso, nowDb, parseDate, todayJst } from "../time";

// --- /api/activities ---

export const activities = new Hono<AppEnv>();

activities.get("/", async (c) => {
	const db = c.env.DB;
	const id = c.req.query("discord_id");
	// discord_id なしなら、みんなの承認済み実績
	const rows = id
		? await all<act.Activity>(
				db,
				"SELECT a.* FROM activities a JOIN users u ON u.id = a.user_id WHERE u.discord_id = ? ORDER BY a.created_at DESC",
				id,
			)
		: await all<act.Activity>(db, "SELECT * FROM activities WHERE status = 'approved' ORDER BY created_at DESC");
	return c.json(rows.map(act.activityOut));
});

activities.post("/", async (c) => {
	const id = discordId(c);
	const p = await body(
		c,
		z.object({
			activity_date_start: day,
			activity_date_end: day,
			event_name: z.string(),
			outcome: z.string(),
			claim_text: z.string(),
			total_participants: int(1),
		}),
	);
	const user = await userOr404(c.env.DB, id);
	const created = act.insertActivity(c.env.DB, user.id, p);
	await created.stmt.run();
	c.executionCtx.waitUntil(act.publishPending(c.env, created.id));
	return c.json(act.activityOut(await act.activityOr404(c.env.DB, created.id)), 201);
});

activities.post("/:id/:action{approve|reject}", async (c) => {
	const db = c.env.DB;
	const decision =
		c.req.param("action") === "approve"
			? { approve: true as const, points: (await body(c, z.object({ points: int(0) }))).points }
			: { approve: false as const };
	const user = await userById(db, (await act.activityOr404(db, c.req.param("id"))).user_id);
	if (!user) throw new HttpError(404, "User not found");
	const activity = await act.review(db, c.req.param("id"), decision);
	c.executionCtx.waitUntil(
		act
			.syncMessage(c.env, activity, user, { name: "Management API" })
			.catch((e) => console.error("申請メッセージの更新に失敗", activity.id, e)),
	);
	return c.json(act.activityOut(activity));
});

// --- /api/competitions ---

export const competitions = new Hono<AppEnv>();

competitions.get("/", async (c) => {
	const p = query(c, { type: z.string().optional(), upcoming: queryBool(true), sort: z.string().default("deadline") });
	const { data, at } = await comp.listCompetitions(c.env, p);
	return c.json({ fetched_at: at, count: data.length, items: data });
});

const searchOut = ({ data, at }: Awaited<ReturnType<typeof comp.searchCompetitions>>, q: string) => ({
	fetched_at: at,
	query: q,
	interpretation: data.interpretation ?? "",
	count: data.count ?? 0,
	results: data.results ?? [],
});

competitions.get("/search", async (c) => {
	const { q, limit } = query(c, { q: str(1), limit: queryInt(50, 1, 200) });
	const res = await comp.searchCompetitions(c.env, q, limit);
	return c.json(searchOut(res, res.data.query ?? q));
});

/** ユーザーの活動実績・応募履歴から推薦クエリを自動生成して検索する */
competitions.get("/recommended", async (c) => {
	const p = query(c, { discord_id: z.string(), limit: queryInt(10, 1, 50) });
	const db = c.env.DB;
	const user = await userOr404(db, p.discord_id);
	const [outcomes, names, sum] = await Promise.all([
		all<{ v: string }>(
			db,
			"SELECT outcome AS v FROM activities WHERE user_id = ? AND status = 'approved' ORDER BY created_at DESC LIMIT 5",
			user.id,
		),
		all<{ v: string }>(
			db,
			"SELECT name AS v FROM competition_entries WHERE user_id = ? ORDER BY applied_at DESC LIMIT 5",
			user.id,
		),
		totals(db, user.id),
	]);
	const keywords = [...outcomes, ...names].map((r) => r.v).slice(0, 5);
	const level = sum.activity >= 100 ? "経験者向けで難易度が高い" : "初心者でも参加しやすい";
	const q = keywords.length
		? `${keywords.join("、")} に近い、${level}、締切がまだ先のコンペ`
		: `${level}、締切がまだ先の学生向けコンペ`;
	return c.json(searchOut(await comp.searchCompetitions(c.env, q, p.limit), q));
});

export type InternalEvent = {
	id: string;
	name: string;
	event_date: string;
	event_end_date: string | null;
	venue: string | null;
	description: string | null;
	created_at: string;
};
export const internalEventOut = (e: InternalEvent) => ({
	id: e.id,
	name: e.name,
	event_date: e.event_date,
	event_end_date: e.event_end_date,
	venue: e.venue,
	description: e.description,
	created_at: iso(e.created_at),
});

// 作成・削除は管理者のみ（/api/admin/internal-events）
competitions.get("/internal-events", async (c) =>
	c.json((await all<InternalEvent>(c.env.DB, "SELECT * FROM internal_events ORDER BY event_date")).map(internalEventOut)),
);

/** 応募一覧。サークル内公開。mine=true で自分の応募のみ */
competitions.get("/entries", async (c) => {
	const { discord_id, mine } = query(c, { discord_id: z.string(), mine: queryBool(false) });
	const db = c.env.DB;
	const viewer = await userOr404(db, discord_id);
	await entry.purgeExpired(db);
	const [rows, users] = await Promise.all([
		all<entry.Entry>(
			db,
			`SELECT * FROM competition_entries ${mine ? "WHERE user_id = ?" : ""} ORDER BY applied_at DESC`,
			...(mine ? [viewer.id] : []),
		),
		usersById(db),
	]);
	return c.json(rows.map((e) => entry.entryOut(e, users.get(e.user_id), viewer.id)));
});

competitions.post("/entries", async (c) => {
	const id = discordId(c);
	const p = await body(
		c,
		z.object({
			name: z.string(),
			// 学内表彰など URL が無い成果もあるので任意
			url: z.string().default(""),
			competition_id: int().nullish(),
			memo: z.string().nullish(),
			deadline_date: z.string().nullish(),
			event_date_date: z.string().nullish(),
			status: z.string().default("challenge"),
			result: z.string().nullish(),
		}),
	);
	const db = c.env.DB;
	const user = await userOr404(db, id);
	if (p.status !== "challenge" && p.status !== "achieve") {
		throw new HttpError(422, "status は challenge か achieve のみ指定できます");
	}
	if (p.url && (await entry.findByUrl(db, user.id, p.url))) {
		throw new HttpError(409, "このコンペには既に応募登録済みです");
	}
	const created = await entry.createEntry(db, user.id, p);
	if (created.activityId) c.executionCtx.waitUntil(act.publishPending(c.env, created.activityId));
	return c.json(entry.entryOut(created.entry, user, user.id), 201);
});

competitions.patch("/entries/:id", async (c) => {
	const id = discordId(c);
	const p = await body(
		c,
		z.object({ status: z.string().nullish(), memo: z.string().nullish(), result: z.string().nullish() }),
	);
	const db = c.env.DB;
	const user = await userOr404(db, id);
	const found = await entry.entryOr404(db, c.req.param("id"));
	if (found.user_id !== user.id) throw new HttpError(403, "編集できるのは本人のみです");
	const updated = await entry.updateEntry(db, found, p);
	if (updated.activityId) c.executionCtx.waitUntil(act.publishPending(c.env, updated.activityId));
	return c.json(entry.entryOut(updated.entry, user, user.id));
});

competitions.delete("/entries/:id", async (c) => {
	const db = c.env.DB;
	const user = await userOr404(db, discordId(c));
	const found = await entry.entryOr404(db, c.req.param("id"));
	if (found.user_id !== user.id) throw new HttpError(403, "削除できるのは本人のみです");
	await stmt(db, "DELETE FROM competition_entries WHERE id = ?", found.id).run();
	return c.body(null, 204);
});

// --- /api/dashboard ---

export const dashboard = new Hono<AppEnv>();

const CARD_KEYS = ["time_progress", "entry_summary", "upcoming_deadlines", "week_calendar", "monthly_chart"];

dashboard.get("/summary", async (c) => {
	const db = c.env.DB;
	const user = await userOr404(db, discordId(c));
	await entry.purgeExpired(db, user.id);

	const start = new Date(Date.now() - 6 * 86_400_000);
	const [entries, perDay, prefs] = await Promise.all([
		all<entry.Entry>(db, "SELECT * FROM competition_entries WHERE user_id = ? ORDER BY rowid", user.id),
		all<{ day: string; minutes: number }>(
			db,
			"SELECT date(created_at) AS day, SUM(minutes) AS minutes FROM time_logs WHERE user_id = ? AND created_at >= ? GROUP BY day",
			user.id,
			nowDb(start),
		),
		all<{ card_key: string; visible: number; order: number }>(
			db,
			'SELECT card_key, visible, "order" FROM dashboard_prefs WHERE user_id = ? ORDER BY "order"',
			user.id,
		),
	]);
	const count = (status: string) => entries.filter((e) => e.status === status).length;
	const today = todayJst();
	const startDay = start.toISOString().slice(0, 10);

	return c.json({
		entries: { challenge: count("challenge"), wait: count("wait"), achieve: count("achieve"), dropped: count("dropped") },
		upcoming: entries
			.filter((e) => e.status === "challenge" || e.status === "wait")
			.flatMap((e) => {
				const deadline = parseDate(e.deadline_date);
				if (!deadline || deadline < today) return [];
				return [{ entry_id: e.id, name: e.name, url: e.url, deadline_date: deadline, days_left: diffDays(deadline, today) }];
			})
			.sort((a, b) => a.days_left - b.days_left)
			.slice(0, 3),
		// 直近7日の作業時間
		week: Array.from({ length: 7 }, (_, i) => {
			const date = addDays(startDay, i);
			return { date, minutes: perDay.find((d) => d.day === date)?.minutes ?? 0 };
		}),
		cards: prefs.length
			? prefs.map((p) => ({ ...p, visible: Boolean(p.visible) }))
			: CARD_KEYS.map((card_key, order) => ({ card_key, visible: true, order })),
	});
});

dashboard.put("/prefs", async (c) => {
	const id = discordId(c);
	const { cards } = await body(
		c,
		z.object({
			cards: z.array(z.object({ card_key: z.string(), visible: z.boolean().default(true), order: int(0).default(0) })),
		}),
	);
	const db = c.env.DB;
	const user = await userOr404(db, id);
	const unknown = cards.find((k) => !CARD_KEYS.includes(k.card_key));
	if (unknown) throw new HttpError(422, `unknown card_key: ${unknown.card_key}`);
	await db.batch([
		stmt(db, "DELETE FROM dashboard_prefs WHERE user_id = ?", user.id),
		...cards.map((k) => insert(db, "dashboard_prefs", { id: uuid(), user_id: user.id, ...k })),
	]);
	return c.json(cards.toSorted((a, b) => a.order - b.order));
});

// --- /api/portfolio ---

export const portfolio = new Hono<AppEnv>();

async function buildPortfolio(db: D1Database, user: User) {
	const [sum, approved, achieved, skills] = await Promise.all([
		totals(db, user.id),
		all<act.Activity>(db, "SELECT * FROM activities WHERE user_id = ? AND status = 'approved' ORDER BY rowid", user.id),
		all<entry.Entry>(
			db,
			"SELECT * FROM competition_entries WHERE user_id = ? AND status = 'achieve' ORDER BY rowid",
			user.id,
		),
		all<{ label: string }>(db, "SELECT label FROM user_skills WHERE user_id = ? ORDER BY rowid", user.id),
	]);
	const items = [
		...approved.map((a) => ({
			date: a.activity_date_start,
			kind: "activity",
			title: a.event_name,
			body: a.claim_text as string | null,
			points: a.points_awarded,
			url: null as string | null,
		})),
		...achieved.map((e) => ({
			date: (e.event_date_date || e.deadline_date || e.applied_at).slice(0, 10),
			kind: "achievement",
			title: e.name,
			body: e.result,
			points: null,
			url: e.url as string | null,
		})),
	].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
	return {
		user_id: user.id,
		discord_id: user.discord_id,
		username: user.username,
		display_name: user.display_name,
		avatar_url: user.avatar_url,
		bio: user.bio,
		business_desc: user.business_desc,
		sns_links: snsLinks(user),
		public: Boolean(user.portfolio_public),
		display_tier: displayTier(user.display_tier, sum.total),
		total_points: sum.total,
		total_hours: sum.hours,
		achievement_count: achieved.length,
		skills: skills.map((s) => s.label),
		items,
	};
}

async function visiblePortfolio(db: D1Database, userId: string, viewer: string | undefined) {
	const user = await userById(db, userId);
	if (!user || user.deleted_at) throw new HttpError(404, "User not found");
	// 非公開の場合はログイン済みユーザーのみ閲覧可
	if (!user.portfolio_public && viewer === undefined) throw new HttpError(403, "このポートフォリオは非公開です");
	return buildPortfolio(db, user);
}

portfolio.get("/:id", async (c) =>
	c.json(await visiblePortfolio(c.env.DB, c.req.param("id"), c.req.query("viewer_discord_id"))),
);

portfolio.patch("/:id/visibility", async (c) => {
	const id = discordId(c);
	const p = await body(c, z.object({ public: z.boolean() }));
	const user = await userById(c.env.DB, c.req.param("id"));
	if (!user) throw new HttpError(404, "User not found");
	if (user.discord_id !== id) throw new HttpError(403, "本人のみ変更できます");
	await stmt(c.env.DB, "UPDATE users SET portfolio_public = ? WHERE id = ?", p.public, user.id).run();
	return c.json(await buildPortfolio(c.env.DB, { ...user, portfolio_public: Number(p.public) }));
});

portfolio.get("/:id/markdown", async (c) => {
	const p = await visiblePortfolio(c.env.DB, c.req.param("id"), c.req.query("viewer_discord_id"));
	const lines = [`# ${p.display_name || p.username} のポートフォリオ`, ""];
	if (p.bio) lines.push(p.bio, "");
	lines.push(
		`- 合計ポイント: ${p.total_points} pt`,
		`- 累計作業時間: ${p.total_hours} 時間`,
		`- 受賞・成果: ${p.achievement_count} 件`,
		"",
	);
	if (p.skills.length) lines.push("## スキル", "", p.skills.join(", "), "");
	lines.push("## 活動履歴", "");
	for (const item of p.items) {
		lines.push(`### ${item.date} ${item.kind === "achievement" ? "🏆" : "▸"} ${item.title}`);
		if (item.body) lines.push("", item.body);
		if (item.url) lines.push("", item.url);
		lines.push("");
	}
	return c.json({ markdown: lines.join("\n"), generated_at: new Date().toISOString() });
});

// --- /api/goals ---

export const goals = new Hono<AppEnv>();

goals.get("/", async (c) => {
	const db = c.env.DB;
	const user = await userOr404(db, discordId(c));
	const [rows, progress] = await Promise.all([goalService.listGoals(db, user.id), goalService.todoProgress(db, user.id)]);
	return c.json(rows.map((g) => goalService.goalOut(g, progress)));
});

const goalTitle = str(0, goalService.TITLE_MAX);
const goalDetail = str(0, goalService.DETAIL_MAX).nullish();

goals.post("/", async (c) => {
	const id = discordId(c);
	const p = await body(
		c,
		z.object({ title: str(1, goalService.TITLE_MAX), detail: goalDetail, target_date: day.nullish() }),
	);
	const user = await userOr404(c.env.DB, id);
	const goal = await goalService.createGoal(c.env.DB, user.id, {
		title: p.title,
		detail: p.detail,
		targetDate: p.target_date,
		source: "app",
	});
	return c.json(goalService.goalOut(goal), 201);
});

goals.patch("/:id", async (c) => {
	const id = discordId(c);
	const p = await body(
		c,
		z.object({
			title: goalTitle.nullish(),
			detail: goalDetail,
			target_date: day.nullish(),
			clear_target_date: z.boolean().default(false),
		}),
	);
	const db = c.env.DB;
	const user = await userOr404(db, id);
	const goal = await goalService.updateGoal(db, user.id, c.req.param("id"), {
		title: p.title,
		detail: p.detail,
		targetDate: p.target_date,
		clearTargetDate: p.clear_target_date,
	});
	return c.json(goalService.goalOut(goal, await goalService.todoProgress(db, user.id)));
});

goals.post("/:id/status", async (c) => {
	const id = discordId(c);
	const { status } = await body(c, z.object({ status: z.string() }));
	const db = c.env.DB;
	const user = await userOr404(db, id);
	const goal = await goalService.setGoalStatus(db, user.id, c.req.param("id"), status);
	return c.json(goalService.goalOut(goal, await goalService.todoProgress(db, user.id)));
});

goals.delete("/:id", async (c) => {
	const user = await userOr404(c.env.DB, discordId(c));
	await goalService.deleteGoal(c.env.DB, user.id, c.req.param("id"));
	return c.body(null, 204);
});

// --- /api/todos ---

export const todos = new Hono<AppEnv>();

const todoFields = {
	detail: str(0, todoService.DETAIL_MAX).nullish(),
	priority: int(0, 2).nullish(),
	goal_id: z.string().nullish(),
};

todos.get("/", async (c) => {
	const user = await userOr404(c.env.DB, discordId(c));
	return c.json((await todoService.listTodos(c.env.DB, user.id, c.req.query("goal_id"))).map(todoService.todoOut));
});

todos.post("/", async (c) => {
	const id = discordId(c);
	const { goal_id, ...p } = await body(c, z.object({ title: str(1, todoService.TITLE_MAX), ...todoFields }));
	const user = await userOr404(c.env.DB, id);
	const todo = await todoService.createTodo(c.env.DB, user.id, { ...p, goalId: goal_id, source: "app" });
	return c.json(todoService.todoOut(todo), 201);
});

todos.patch("/:id", async (c) => {
	const id = discordId(c);
	const { goal_id, ...p } = await body(c, z.object({ title: str(0, todoService.TITLE_MAX).nullish(), ...todoFields }));
	const user = await userOr404(c.env.DB, id);
	return c.json(
		todoService.todoOut(await todoService.updateTodo(c.env.DB, user.id, c.req.param("id"), { ...p, goalId: goal_id })),
	);
});

todos.post("/:id/toggle", async (c) => {
	const id = discordId(c);
	const { done } = await body(c, z.object({ done: z.boolean() }));
	const user = await userOr404(c.env.DB, id);
	return c.json(todoService.todoOut(await todoService.setDone(c.env.DB, user.id, c.req.param("id"), done)));
});

todos.delete("/:id", async (c) => {
	const user = await userOr404(c.env.DB, discordId(c));
	await todoService.deleteTodo(c.env.DB, user.id, c.req.param("id"));
	return c.body(null, 204);
});

// --- /api/books ---

export const books = new Hono<AppEnv>();

async function bookOut(db: D1Database, bookId: string, userId: string) {
	const [book] = await bookService.shelf(db, userId, bookId);
	if (!book) throw new HttpError(404, "本が見つかりません");
	return book;
}

books.get("/", async (c) => {
	const user = await userOr404(c.env.DB, discordId(c));
	return c.json(await bookService.shelf(c.env.DB, user.id));
});

books.get("/lookup", async (c) => {
	const { isbn, discord_id } = query(c, { isbn: z.string(), discord_id: z.string() });
	const db = c.env.DB;
	const user = await userOr404(db, discord_id);
	const data = await bookService.lookup(c.env, isbn);
	const book = await bookService.findByIsbn(db, data.isbn13);
	return c.json({
		...data,
		already_on_shelf: book !== null,
		registered_by_me: book !== null && (await bookService.isRegistered(db, user.id, book.id)),
	});
});

/** ISBN で本棚に登録する。同じ本が既にあれば登録者として加わる */
books.post("/", async (c) => {
	const id = discordId(c);
	const p = await body(
		c,
		z.object({ isbn: str(8, 20), comment: str(0, 500).nullish(), title: str(0, 300).nullish() }),
	);
	const user = await userOr404(c.env.DB, id);
	const { bookId, newly } = await bookService.register(c.env, user, p);
	return c.json({ newly_registered: newly, book: await bookOut(c.env.DB, bookId, user.id) }, 201);
});

books.delete("/:id/registration", async (c) => {
	const user = await userOr404(c.env.DB, discordId(c));
	await bookService.unregister(c.env.DB, user.id, c.req.param("id"));
	return c.body(null, 204);
});

const reviewBody = z.object({ body: str(1, bookService.REVIEW_MAX), rating: int(1, 5).nullish() });

books.post("/:id/reviews", async (c) => {
	const id = discordId(c);
	const p = await body(c, reviewBody);
	const user = await userOr404(c.env.DB, id);
	await bookService.addReview(c.env.DB, user.id, c.req.param("id"), p.body, p.rating);
	return c.json(await bookOut(c.env.DB, c.req.param("id"), user.id), 201);
});

books.patch("/:id/reviews/:reviewId", async (c) => {
	const id = discordId(c);
	const p = await body(c, reviewBody);
	const user = await userOr404(c.env.DB, id);
	await bookService.updateReview(c.env.DB, user.id, c.req.param("reviewId"), p.body, p.rating);
	return c.json(await bookOut(c.env.DB, c.req.param("id"), user.id));
});

books.delete("/:id/reviews/:reviewId", async (c) => {
	const user = await userOr404(c.env.DB, discordId(c));
	await bookService.deleteReview(c.env.DB, user.id, c.req.param("reviewId"));
	return c.json(await bookOut(c.env.DB, c.req.param("id"), user.id));
});

