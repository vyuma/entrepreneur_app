import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Interaction, handleInteraction, verifySignature } from "../src/bot/interactions";
import { sendReminders } from "../src/bot/reminders";
import { recordTimeMessage } from "../src/bot/time-message";
import { all, first, insert } from "../src/db";
import type { DiscordGateway } from "../src/index";
import { addDays, nowDb, todayJst } from "../src/time";

const api = exports.default as unknown as { fetch: typeof fetch };
const live = { ...env, DISCORD_ENABLED: "true" };
type Call = { method: string; path: string; body: Record<string, unknown> | null };
let calls: Call[] = [];
let waits: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext;
const settled = () => Promise.all(waits);

beforeEach(async () => {
	calls = [];
	waits = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		if (url.hostname !== "discord.com") return new Response("blocked", { status: 503 });
		calls.push({
			method: init?.method ?? "GET",
			path: url.pathname.replace("/api/v10", ""),
			body: init?.body ? JSON.parse(String(init.body)) : null,
		});
		return Response.json({ id: `m${calls.length}` });
	});
	await env.DB.batch(
		["sent_reminders", "point_logs", "time_logs", "todos", "goals", "activities", "competition_entries", "users"].map((t) =>
			env.DB.prepare(`DELETE FROM ${t}`),
		),
	);
	for (const [id, discord] of [["u1", "11"], ["u2", "22"]]) {
		await insert(env.DB, "users", {
			id,
			discord_id: discord,
			username: `name-${id}`,
			discord_channel_id: `ch-${id}`,
			role: "member",
			portfolio_public: 0,
			created_at: nowDb(),
		}).run();
	}
});
afterEach(() => vi.unstubAllGlobals());

const send = async (i: Partial<Interaction>, user = "11", permissions = "0") =>
	// biome-ignore lint: 応答は形がさまざまなのでテストでは any で読む
	(await handleInteraction(live, ctx, {
		token: "tok",
		application_id: "app",
		member: { user: { id: user, username: "x" }, permissions },
		type: 2,
		...i,
	})) as any;
const command = (name: string, options: Record<string, string | number> = {}, user?: string) =>
	send({ data: { name, options: Object.entries(options).map(([name, value]) => ({ name, value })) } }, user);
const press = (custom_id: string, extra = {}, user?: string, perms?: string) =>
	send({ type: 3, data: { custom_id, ...extra } }, user, perms);
const submit = (custom_id: string, values: Record<string, string>, user?: string, perms?: string) =>
	send(
		{
			type: 5,
			data: { custom_id, components: Object.entries(values).map(([k, value]) => ({ components: [{ custom_id: k, value }] })) },
		},
		user,
		perms,
	);

describe("署名の検証", () => {
	let pair: CryptoKeyPair;
	let publicKey: string;
	const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
	beforeAll(async () => {
		pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
		publicKey = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
	});

	it("正しい署名だけを通す", async () => {
		const sig = hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode('123{"type":1}')));
		expect(await verifySignature(publicKey, sig, "123", '{"type":1}')).toBe(true);
		expect(await verifySignature(publicKey, sig, "124", '{"type":1}')).toBe(false);
		expect(await verifySignature(publicKey, "", "123", '{"type":1}')).toBe(false);
		expect(await verifySignature("zz", sig, "123", '{"type":1}')).toBe(false);
	});

	it("署名の無いリクエストは 401", async () => {
		const res = await api.fetch("https://x/discord/interactions", { method: "POST", body: '{"type":1}' });
		expect(res.status).toBe(401);
	});
});

it("/api は内部トークンが無いと 401", async () => {
	expect((await api.fetch("https://x/api/members")).status).toBe(401);
	const ok = await api.fetch("https://x/api/members", { headers: { "x-internal-token": "test-secret" } });
	expect(ok.status).toBe(200);
});

describe("コマンド", () => {
	it("PING に応答する", async () => expect(await send({ type: 1 })).toEqual({ type: 1 }));

	it("/goal → /todo → プルダウン → 完了", async () => {
		const g = await command("goal", { goal: "起業する", deadline: "2030-01-02" });
		expect(g.data.flags).toBe(64);
		const goal = (await first<{ id: string; target_date: string; source: string }>(env.DB, "SELECT * FROM goals"))!;
		expect(goal).toMatchObject({ target_date: "2030-01-02", source: "discord" });

		const t = await command("todo", { title: "調査", priority: 2 });
		const todo = (await first<{ id: string }>(env.DB, "SELECT * FROM todos"))!;
		const select = t.data.components[0].components[0];
		expect(select.custom_id).toBe(`todo:goal:${todo.id}`);
		expect(select.options.map((o: { value: string }) => o.value)).toEqual(["__none__", goal.id]);

		const linked = await press(`todo:goal:${todo.id}`, { values: [goal.id] });
		expect(linked.type).toBe(7);
		expect(linked.data.content).toContain("起業する");
		const unlinked = await press(`todo:goal:${todo.id}`, { values: ["__none__"] });
		expect(unlinked.data.content).toBe("目標の紐づけを外しました。");

		await press(`todo:done:${todo.id}`);
		expect(await first(env.DB, "SELECT is_done FROM todos")).toEqual({ is_done: 1 });
		expect((await command("todos")).data.embeds[0].description).toContain("未完了の TODO はありません");
	});

	it("モーダルで編集できる。期限を空にすると外れる", async () => {
		await command("goal", { goal: "A", deadline: "2030-01-02" });
		const { id } = (await first<{ id: string }>(env.DB, "SELECT id FROM goals"))!;
		expect((await press(`goal:edit:${id}`)).data.custom_id).toBe(`goal:save:${id}`);
		await submit(`goal:save:${id}`, { title: "B", detail: "d", deadline: "" });
		expect(await first(env.DB, "SELECT title, detail, target_date FROM goals")).toEqual({
			title: "B",
			detail: "d",
			target_date: null,
		});
		await submit(`goal:savetodo:${id}`, { title: "やる", detail: "", priority: "高" });
		expect(await first(env.DB, "SELECT title, priority, goal_id FROM todos")).toEqual({
			title: "やる",
			priority: 2,
			goal_id: id,
		});
	});

	it("他人の TODO は操作できない", async () => {
		await command("todo", { title: "自分の" });
		const { id } = (await first<{ id: string }>(env.DB, "SELECT id FROM todos"))!;
		await press(`todo:done:${id}`, {}, "22");
		expect(await first(env.DB, "SELECT is_done FROM todos")).toEqual({ is_done: 0 });
	});

	it("目標の補完は 25 件まで", async () => {
		for (let i = 0; i < 27; i++) await command("goal", { goal: `目標${i}` });
		const res = await send({ type: 4, data: { name: "todo", options: [{ name: "goal", value: "", focused: true }] } });
		expect(res.data.choices).toHaveLength(25);
		expect((await command("goals")).data.embeds[0].fields).toHaveLength(15);
		await command("todo", { title: "x" });
		const select = (await command("todo", { title: "y" })).data.components[0].components[0];
		expect(select.options).toHaveLength(25);
	});

	it("/time は時間・分・文章から記録し、上限で切る", async () => {
		await command("time", { 時間: 1, 分: 30 });
		await command("time", { テキスト: "3時間20分やった" });
		await command("time", { 時間: 12, 分: 720 });
		const rows = await all<{ minutes: number }>(env.DB, "SELECT minutes FROM time_logs ORDER BY rowid");
		expect(rows.map((r) => r.minutes)).toEqual([90, 200, 720]);
		expect((await command("time")).data.flags).toBe(64);
	});

	it("未ログインの人には案内を返す", async () => {
		expect((await command("todo", { title: "x" }, "99")).data.content).toContain("ログイン");
	});

	it("/entry は考え中を返し、結果をあとから書き込む", async () => {
		expect(await command("entry", { url: "https://ex.com/a", name: "大会" })).toEqual({ type: 5, data: { flags: 64 } });
		await settled();
		expect(calls.at(-1)).toMatchObject({ method: "PATCH", path: "/webhooks/app/tok/messages/@original" });
		expect(calls.at(-1)?.body?.content).toContain("大会");
		waits = [];
		await command("entry", { url: "https://ex.com/a" });
		await settled();
		expect(calls.at(-1)?.body?.content).toContain("既に登録済み");
	});
});

describe("活動実績の審査", () => {
	const ADMIN = String(1 << 5);
	beforeEach(async () => {
		await insert(env.DB, "activities", {
			id: "a1",
			user_id: "u1",
			activity_date_start: "2026-12-01",
			activity_date_end: "2026-12-01",
			event_name: "会",
			outcome: "優勝",
			claim_text: "c",
			total_participants: 3,
			status: "pending",
			discord_message_id: "msg1",
			created_at: nowDb(),
		}).run();
	});

	it("管理権限が無いと審査できない", async () => {
		for (const res of [
			await press("activity:approve:a1"),
			await press("activity:reject:a1"),
			await submit("activity:points:a1", { points: "5" }),
		]) {
			expect(res.data.content).toContain("管理権限");
		}
		expect(await first(env.DB, "SELECT status FROM activities")).toEqual({ status: "pending" });
	});

	it("承認するとポイントが付き、メッセージ更新と DM が送られる。二重承認はしない", async () => {
		expect((await press("activity:approve:a1", {}, "22", ADMIN)).type).toBe(9);
		expect((await submit("activity:points:a1", { points: "-1" }, "22", ADMIN)).data.content).toContain("0以上");
		const [x, y] = await Promise.all([
			submit("activity:points:a1", { points: "8" }, "22", ADMIN),
			submit("activity:points:a1", { points: "8" }, "22", ADMIN),
		]);
		expect([x, y].filter((r) => r.data.content.startsWith("承認しました"))).toHaveLength(1);
		await settled();
		expect(await first(env.DB, "SELECT SUM(points) AS p, COUNT(*) AS n FROM point_logs")).toEqual({ p: 8, n: 1 });
		expect(calls.map((c) => `${c.method} ${c.path}`)).toContain("PATCH /channels/200/messages/msg1");
		expect(calls.some((c) => c.path === "/users/@me/channels")).toBe(true);
	});
});

describe("times の投稿", () => {
	const m = { id: "9", channel_id: "ch-u1", content: "今日は2時間やった", author: { id: "11" } };
	it("本人のチャンネルだけ記録し、同じ投稿は 1 回だけ", async () => {
		await recordTimeMessage(live, m);
		await recordTimeMessage(live, m);
		await recordTimeMessage(live, { ...m, id: "10", channel_id: "other" });
		await recordTimeMessage(live, { ...m, id: "11", author: { id: "11", bot: true } });
		await recordTimeMessage(live, { ...m, id: "12", content: "おはよう" });
		expect(await all(env.DB, "SELECT id, minutes FROM time_logs")).toEqual([{ id: "discord:9", minutes: 120 }]);
		expect(calls).toHaveLength(2);
	});
});

it("締切 3 日前のリマインドは 1 回だけ。無効時は送らない", async () => {
	await insert(env.DB, "competition_entries", {
		id: "e1",
		user_id: "u1",
		name: "大会",
		url: "https://ex.com",
		status: "challenge",
		deadline_date: addDays(todayJst(), 3),
		applied_at: nowDb(),
	}).run();
	await sendReminders(env);
	expect(calls).toHaveLength(0);
	await sendReminders(live);
	await sendReminders(live);
	expect(calls).toHaveLength(1);
	expect(calls[0].path).toBe("/channels/ch-u1/messages");
});

describe("Gateway", () => {
	const ns = (exports as unknown as { DiscordGateway: DurableObjectNamespace<DiscordGateway> }).DiscordGateway;
	/** 偽の Discord。送られてきたものを sent に貯め、server から好きなものを送れる */
	const fakeDiscord = () => {
		const servers: WebSocket[] = [];
		const sent: { op: number; d: Record<string, unknown> }[] = [];
		const urls: string[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/v10/")) return Response.json({ id: "1" });
			urls.push(url);
			const { 0: client, 1: server } = new WebSocketPair();
			server.accept();
			server.addEventListener("message", (e) => sent.push(JSON.parse(e.data as string)));
			servers.push(server);
			return new Response(null, { status: 101, webSocket: client });
		});
		return { servers, sent, urls, push: (o: unknown) => servers.at(-1)?.send(JSON.stringify(o)) };
	};
	const until = (f: () => boolean | Promise<boolean>) => vi.waitFor(async () => expect(await f()).toBe(true), 3000);
	const enable = (o: DiscordGateway) => {
		(o as unknown as { env: typeof live }).env = live;
	};

	it("無効なら接続しない", async () => {
		const d = fakeDiscord();
		await runInDurableObject(ns.getByName("off"), (o: DiscordGateway) => o.ensure());
		expect(d.urls).toHaveLength(0);
	});

	it("接続 → 記録 → 切断 → 続きから再開", async () => {
		const d = fakeDiscord();
		await runInDurableObject(ns.getByName("t1"), async (o: DiscordGateway, state) => {
			enable(o);
			await o.ensure();
			d.push({ op: 10, d: { heartbeat_interval: 40000 } });
			await until(() => d.sent.some((s) => s.op === 2));
			expect(d.sent.find((s) => s.op === 2)?.d.intents).toBe(33280);
			d.push({ op: 0, t: "READY", s: 1, d: { session_id: "S", resume_gateway_url: "wss://resume.discord.gg" } });
			d.push({ op: 0, t: "MESSAGE_CREATE", s: 2, d: { id: "50", channel_id: "ch-u1", content: "30分", author: { id: "11" } } });
			await until(async () => (await first(env.DB, "SELECT id FROM time_logs WHERE id = 'discord:50'")) !== null);
			await until(async () => (await state.storage.get<{ seq: number }>("session"))?.seq === 2);
			expect(await o.status()).toMatchObject({ connected: true, ready: true });

			// Discord からの再接続要求
			d.push({ op: 7, d: null });
			await until(() => d.servers.length === 2);
			expect(d.urls[1]).toContain("resume.discord.gg");
			d.push({ op: 10, d: { heartbeat_interval: 40000 } });
			await until(() => d.sent.some((s) => s.op === 6));
			expect(d.sent.find((s) => s.op === 6)?.d).toMatchObject({ session_id: "S", seq: 2 });

			// サーバー側から切れたら、待ち時間のあとに張り直す
			d.servers[1].close(4000);
			await until(async () => !(await o.status()).connected);
			expect((await state.storage.getAlarm())! - Date.now()).toBeLessThan(5000);
			await state.storage.deleteAll();
			await state.storage.deleteAlarm();
		});
	});

	it("トークンの誤りでは接続を繰り返さない", async () => {
		const d = fakeDiscord();
		await runInDurableObject(ns.getByName("t2"), async (o: DiscordGateway, state) => {
			enable(o);
			await o.ensure();
			d.servers[0].close(4004);
			await until(async () => (await o.status()).fatal === 4004);
			await o.ensure();
			expect(d.urls).toHaveLength(1);
			expect(await state.storage.getAlarm()).toBeNull();
		});
	});
});
