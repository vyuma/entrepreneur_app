import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { latestPeriods, postRankings } from "../src/bot/ranking";
import { all, insert } from "../src/db";

const live = { ...env, DISCORD_ENABLED: "true", DISCORD_RANKING_CHANNEL_ID: "900" };
const END = Date.parse("2027-01-03T21:00:00+09:00");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const id = (ms: number) => String(BigInt(ms - 1420070400000) << 22n);
const late = id(END + MIN);

const A = { id: "11" };
const B = { id: "22" };
const BOT = { id: "99", bot: true };
const heart = (count: number) => [{ count, count_details: { normal: count, burst: 0 }, emoji: { id: null, name: "❤️" } }];
const post = (ms: number, author: object, extra = {}) => ({ id: id(ms), type: 0, author, ...extra });

const best = post(END - DAY, A, { reactions: heart(3) });
const onBot = post(END - DAY + 1, BOT, { reactions: heart(1) });
const inThread = post(END - 2 * DAY, B);
let messages: Record<string, ReturnType<typeof post>[]>;
let sent: { content: string; allowed_mentions: unknown }[];
let paths: string[];
let failSend: boolean;

beforeEach(async () => {
	failSend = false;
	sent = [];
	paths = [];
	messages = {
		"1": [
			post(END - 7 * DAY - 1, B), // 期間より前
			post(END - 7 * DAY, B),
			best,
			onBot,
			post(END - MIN, A, { type: 7 }), // 参加通知
			post(END, B), // 期間より後
		],
		"2": [post(END - DAY, B)], // 非公開
		"5": [inThread],
		"6": [post(END - DAY, B)], // 非公開チャンネルのスレッド
	};
	vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
		const url = new URL(input);
		const path = url.pathname.replace("/api/v10", "");
		paths.push(path);
		if (init?.method === "POST") {
			if (failSend) return new Response("x", { status: 500 });
			sent.push(JSON.parse(String(init.body)));
			return Response.json({ id: "posted" });
		}
		if (path === "/guilds/100/roles") return Response.json([{ id: "100", permissions: "1024" }]);
		if (path === "/guilds/100/channels")
			return Response.json([
				{ id: "1", type: 0, last_message_id: late },
				{ id: "2", type: 0, last_message_id: late, permission_overwrites: [{ id: "100", allow: "0", deny: "1024" }] },
				{ id: "3", type: 4 },
			]);
		if (path === "/guilds/100/threads/active")
			return Response.json({ threads: [{ id: "6", type: 11, parent_id: "2", last_message_id: late }] });
		if (path === "/channels/1/threads/archived/public")
			return Response.json({
				has_more: false,
				threads: [
					{ id: "5", type: 11, parent_id: "1", last_message_id: late, thread_metadata: { archive_timestamp: new Date(END - DAY).toISOString() } },
				],
			});
		if (path.includes("/reactions/")) return Response.json(path.includes(best.id) ? [A, B, BOT] : [B]);
		const m = path.match(/^\/channels\/(\d+)\/messages$/);
		if (m) {
			const after = BigInt(url.searchParams.get("after") ?? 0);
			return Response.json(
				messages[m[1]]
					.filter((x) => BigInt(x.id) > after)
					.slice(0, 100)
					.reverse(),
			);
		}
		return new Response("not found", { status: 404 });
	});
	await env.DB.batch(["rankings", "ranking_counts", "point_logs", "users"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
	// 22 はアプリに未登録。チャンネル 1 は 11 の times
	await insert(env.DB, "users", { id: "u1", discord_id: "11", username: "a", discord_channel_id: "1" }).run();
});
afterEach(() => vi.unstubAllGlobals());

it("週間は日曜21時まで、月間は前月分を1日の21時に発表する（JST）", () => {
	const at = (t: string) => latestPeriods(Date.parse(`${t}+09:00`));
	const show = (p: { key: string; previousKey: string; start: number; end: number }) =>
		[p.key, p.previousKey, ...[p.start, p.end].map((t) => new Date(t + 9 * 60 * MIN).toISOString().slice(0, 16))];
	expect(at("2027-01-03T21:00:00").map(show)).toEqual([
		["weekly:2027-01-03", "weekly:2026-12-27", "2026-12-27T21:00", "2027-01-03T21:00"],
		["monthly:2027-01-01", "monthly:2026-12-01", "2026-12-01T00:00", "2027-01-01T00:00"],
	]);
	expect(at("2027-01-03T20:59:59")[0].key).toBe("weekly:2026-12-27");
	expect(at("2027-01-01T20:59:59")[1].key).toBe("monthly:2026-12-01");
	expect(at("2027-01-01T21:00:00")[1].key).toBe("monthly:2027-01-01");
});

it("公開チャンネルの期間内だけを数え、登録者にポイントを付けて1回だけ発表する", async () => {
	await insert(env.DB, "rankings", {
		key: "weekly:2026-12-27", started_at: 0, total_messages: 2, total_reactions: 4, content: "x", message_id: "x",
	}).run();
	await postRankings(live, END + MIN);
	await postRankings(live, END + 6 * MIN);
	await postRankings(live, END + 60 * MIN);

	const counts = "SELECT discord_id, messages, times_messages t, reactions_given g, reactions_received r FROM ranking_counts";
	expect(await all(env.DB, `${counts} ORDER BY discord_id`)).toEqual([
		{ discord_id: "11", messages: 1, t: 3, g: 0, r: 1 },
		{ discord_id: "22", messages: 2, t: 0, g: 2, r: 0 },
	]);
	expect(sent).toHaveLength(1);
	expect(sent[0].allowed_mentions).toEqual({ parse: [] });
	expect(sent[0].content).toContain("[ポイント履歴](<https://entrepreneur.nuestar.app/points>)");
	expect(sent[0].content).toContain("🥇 <@22> 2件\n🥈 <@11> 1件 **+6pt**");
	expect(sent[0].content).toContain(`https://discord.com/channels/100/1/${best.id}`);
	expect(sent[0].content).toContain("発言 3件（先週比 +50%） ／ スタンプ 2個（先週比 -50%）");
	expect(paths.some((p) => p.startsWith("/channels/2/") || p.startsWith("/channels/6/"))).toBe(false);

	const logs = await all<{ user_id: string; points: number; reason: string }>(env.DB, "SELECT * FROM point_logs");
	expect(logs.every((l) => l.user_id === "u1")).toBe(true);
	expect(logs.map((l) => l.points).sort((a, b) => a - b)).toEqual([5, 6, 10, 10, 10]);
	expect(logs.map((l) => l.reason)).toContain("ranking:週間 times1位");
});

it("月間は前月分を発表し、ポイントは週間の2倍", async () => {
	await postRankings(live, Date.parse("2027-01-01T21:00:00+09:00"));
	expect(sent).toHaveLength(1);
	expect(sent[0].content).toContain("12月の月間ランキング");
	expect(sent[0].content).toContain("**+20pt**");
});

it("100件を超えるチャンネルも最後まで数える", async () => {
	messages["1"] = Array.from({ length: 250 }, (_, i) => post(END - DAY + i, A));
	await postRankings(live, END);
	expect(sent[0].content).toContain("🥇 <@11> 250件 **+10pt**");
});

it("送信に失敗したら20分後に同じ内容で送り直し、ポイントは二重に付けない", async () => {
	const count = async () => (await all(env.DB, "SELECT id FROM point_logs")).length;
	failSend = true;
	await expect(postRankings(live, END)).rejects.toThrow("500");
	const before = await count();
	expect(before).toBeGreaterThan(0);
	failSend = false;
	await postRankings(live, END + 5 * MIN);
	expect(sent).toHaveLength(0);
	await postRankings(live, END + 20 * MIN);
	expect(sent).toHaveLength(1);
	expect(await count()).toBe(before);
});

it("1日以上遅れた回は発表しない", async () => {
	await postRankings(live, END + DAY + MIN);
	expect(sent).toHaveLength(0);
});
