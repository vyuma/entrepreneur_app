// 週間・月間ランキング（発言・times・スタンプ）の発表と、上位者へのポイント付与。
// 常時接続はせず、発表時刻を過ぎた最初の巡回で REST API から集計する。

import { all, first, insert, run } from "../db";
import { DiscordError, discord, discordEnabled, sendMessage } from "../discord";
import type { Env } from "../env";
import { pointLog, randInt } from "../services/points";
import { addDays, jstNow } from "../time";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** これより遅れたら発表しない（デプロイ直後に古い回を発表しないためでもある） */
const LATE_LIMIT = DAY;
const RETRY_AFTER = 20 * MINUTE;
const MAX_ATTEMPTS = 5;
const TOP = 5;

/** 付与するポイント。ranks は各ランキングの 1〜3 位 */
const POINTS = {
	weekly: { ranks: [10, 6, 3], best: 5, surprise: 10 },
	monthly: { ranks: [20, 12, 6], best: 10, surprise: 20 },
};

const DISCORD_EPOCH = 1420070400000;
const VIEW_CHANNEL = 1n << 10n;
/** 全体公開のものだけ数える: テキスト・ボイス・アナウンス・ステージのチャンネル */
const MESSAGE_CHANNELS = [0, 2, 5, 13];
/** スレッドを持てるもの: テキスト・アナウンス・フォーラム・メディア */
const THREAD_PARENTS = [0, 5, 15, 16];
const PRIVATE_THREAD = 12;
const THREAD_TYPES = [10, 11, 12];
/** 通常の投稿と返信。参加通知などのシステムメッセージは数えない */
const COUNTED_MESSAGES = [0, 19];

type Overwrite = { id: string; allow: string; deny: string };
type Channel = {
	id: string;
	type: number;
	parent_id?: string | null;
	last_message_id?: string | null;
	permission_overwrites?: Overwrite[];
	thread_metadata?: { archive_timestamp: string };
};
type User = { id: string; bot?: boolean };
type Reaction = {
	count: number;
	count_details?: { burst: number; normal: number };
	emoji: { id: string | null; name: string | null };
};
type Message = { id: string; type: number; author: User; webhook_id?: string; reactions?: Reaction[] };

type Kind = keyof typeof POINTS;
export type Period = { kind: Kind; key: string; previousKey: string; start: number; end: number; due: number };

const jst = (day: string, hour: number): number => Date.parse(`${day}T00:00:00+09:00`) + hour * 60 * MINUTE;

/** now 以前で最も新しい発表回。週間は日曜 21 時までの 7 日間、月間は前月分を 1 日の 21 時に発表する */
export function latestPeriods(now: number): Period[] {
	// 21 時より前なら前日を起点にする
	const day = jstNow(new Date(now - 21 * 60 * MINUTE)).today;
	const sunday = addDays(day, -new Date(`${day}T00:00:00Z`).getUTCDay());
	const month = `${day.slice(0, 7)}-01`;
	const monthBefore = (d: string) => `${addDays(d, -1).slice(0, 7)}-01`;
	return [
		{
			kind: "weekly",
			key: `weekly:${sunday}`,
			previousKey: `weekly:${addDays(sunday, -7)}`,
			start: jst(addDays(sunday, -7), 21),
			end: jst(sunday, 21),
			due: jst(sunday, 21),
		},
		{
			kind: "monthly",
			key: `monthly:${month}`,
			previousKey: `monthly:${monthBefore(month)}`,
			start: jst(monthBefore(month), 0),
			end: jst(month, 0),
			due: jst(month, 21),
		},
	];
}

export type Count = {
	messages: number;
	/** 自分の times への投稿数（他の人の投稿も含む） */
	times: number;
	given: number;
	received: number;
	early: number;
	night: number;
	/** 他の人の times への投稿数 */
	cheers: number;
	places: Set<string>;
};
export type Stats = {
	people: Map<string, Count>;
	messages: number;
	reactions: number;
	best: { channelId: string; messageId: string; authorId: string; reactions: number } | null;
};

const snowflake = (ms: number): bigint => BigInt(ms - DISCORD_EPOCH) << 22n;

/** 集計中に消された・読めない対象は飛ばす。それ以外の失敗は、欠けた結果を投稿しないよう全体を失敗させる */
async function readable<T>(request: Promise<T>): Promise<T | null> {
	try {
		return await request;
	} catch (err) {
		if (err instanceof DiscordError && (err.status === 403 || err.status === 404)) return null;
		throw err;
	}
}

/** サーバーの全員が見られるチャンネルと、その公開スレッド */
async function publicChannels(env: Env, start: number): Promise<Channel[]> {
	const guild = `/guilds/${env.DISCORD_GUILD_ID}`;
	const roles = await discord<{ id: string; permissions: string }[]>(env, "GET", `${guild}/roles`);
	const base = BigInt(roles.find((r) => r.id === env.DISCORD_GUILD_ID)?.permissions ?? 0);
	const isPublic = (c: Channel) => {
		const o = c.permission_overwrites?.find((x) => x.id === env.DISCORD_GUILD_ID);
		return (((base & ~BigInt(o?.deny ?? 0)) | BigInt(o?.allow ?? 0)) & VIEW_CHANNEL) !== 0n;
	};
	const channels = (await discord<Channel[]>(env, "GET", `${guild}/channels`)).filter(isPublic);
	const parents = channels.filter((c) => THREAD_PARENTS.includes(c.type));
	const parentIds = new Set(parents.map((c) => c.id));

	const { threads } = await discord<{ threads: Channel[] }>(env, "GET", `${guild}/threads/active`);
	const found = threads.filter((t) => t.type !== PRIVATE_THREAD && parentIds.has(t.parent_id ?? ""));
	for (const parent of parents) {
		let before = "";
		for (;;) {
			const page = await readable(
				discord<{ threads: Channel[]; has_more: boolean }>(
					env,
					"GET",
					`/channels/${parent.id}/threads/archived/public?limit=100${before}`,
				),
			);
			// 新しくアーカイブされた順に返る。期間より前にアーカイブされたスレッドに期間内の投稿は無い
			const recent = page?.threads.filter((t) => Date.parse(t.thread_metadata?.archive_timestamp ?? "") >= start) ?? [];
			found.push(...recent);
			if (!page?.has_more || !recent.length || recent.length < page.threads.length) break;
			before = `&before=${encodeURIComponent(recent[recent.length - 1].thread_metadata?.archive_timestamp ?? "")}`;
		}
	}
	const targets = [...channels.filter((c) => MESSAGE_CHANNELS.includes(c.type)), ...found];
	return [...new Map(targets.map((c) => [c.id, c])).values()];
}

/** スタンプを押した人（スーパーリアクションを含む）。1 人が別の絵文字を押したぶんは別々に数える */
async function reactors(env: Env, channelId: string, messageId: string, r: Reaction): Promise<User[]> {
	const emoji = encodeURIComponent(r.emoji.id ? `${r.emoji.name ?? "_"}:${r.emoji.id}` : (r.emoji.name ?? ""));
	const users: User[] = [];
	const counts = [r.count_details?.normal ?? r.count, r.count_details?.burst ?? 0];
	for (const [type, count] of counts.entries()) {
		if (!count) continue;
		let after = "";
		for (;;) {
			const page = await readable(
				discord<User[]>(
					env,
					"GET",
					`/channels/${channelId}/messages/${messageId}/reactions/${emoji}?limit=100&type=${type}${after}`,
				),
			);
			users.push(...(page ?? []));
			if (!page || page.length < 100) break;
			after = `&after=${page[page.length - 1].id}`;
		}
	}
	return users;
}

/**
 * start 以上 end 未満の投稿と、その投稿に付いたスタンプを数える。Bot と自分へのスタンプは除く。
 * timesOwners は times のチャンネル ID → 持ち主の Discord ID
 */
export async function collect(env: Env, start: number, end: number, timesOwners: Map<string, string>): Promise<Stats> {
	const stats: Stats = { people: new Map(), messages: 0, reactions: 0, best: null };
	const person = (id: string): Count => {
		let c = stats.people.get(id);
		if (!c) {
			c = { messages: 0, times: 0, given: 0, received: 0, early: 0, night: 0, cheers: 0, places: new Set() };
			stats.people.set(id, c);
		}
		return c;
	};
	const from = snowflake(start) - 1n;
	const until = snowflake(end);

	for (const channel of await publicChannels(env, start)) {
		if (BigInt(channel.last_message_id ?? 0) <= from) continue;
		// スレッドは親チャンネルのぶんとして数える
		const place = timesOwners.has(channel.id) ? channel.id : (THREAD_TYPES.includes(channel.type) && channel.parent_id) || channel.id;
		const owner = timesOwners.get(place);
		let after = from;
		for (;;) {
			const page = await readable(
				discord<Message[]>(env, "GET", `/channels/${channel.id}/messages?limit=100&after=${after}`),
			);
			if (!page) break;
			for (const m of page) {
				const id = BigInt(m.id);
				if (id > after) after = id;
				if (id >= until) continue;
				const human = !m.author.bot && !m.webhook_id;
				if (human && COUNTED_MESSAGES.includes(m.type)) {
					stats.messages++;
					const p = person(m.author.id);
					const { minute } = jstNow(new Date(Number(id >> 22n) + DISCORD_EPOCH));
					p.messages++;
					p.places.add(place);
					if (minute < 5 * 60) p.night++;
					else if (minute < 9 * 60) p.early++;
					if (owner) person(owner).times++;
					if (owner && owner !== m.author.id) p.cheers++;
				}
				let received = 0;
				for (const r of m.reactions ?? []) {
					for (const user of await reactors(env, channel.id, m.id, r)) {
						if (user.bot || user.id === m.author.id) continue;
						person(user.id).given++;
						received++;
					}
				}
				stats.reactions += received;
				if (!human || !received) continue;
				person(m.author.id).received += received;
				if (received > (stats.best?.reactions ?? 0)) {
					stats.best = { channelId: channel.id, messageId: m.id, authorId: m.author.id, reactions: received };
				}
			}
			if (page.length < 100 || after >= until) break;
		}
	}
	return stats;
}

const RANKINGS = [
	{ key: "messages", title: "💬 発言数", label: "発言数", unit: "件" },
	{ key: "times", title: "🏃 一番動いた times", label: "times", unit: "件" },
	{ key: "given", title: "👍 スタンプを押した数", label: "スタンプを押した数", unit: "個" },
	{ key: "received", title: "💖 スタンプをもらった数", label: "スタンプをもらった数", unit: "個" },
] as const;

/** 狙って取れないよう、毎回どれか 1 つだけを発表時に選ぶ */
const SURPRISES: { name: string; desc: string; score: (c: Count) => number }[] = [
	{ name: "早起き賞", desc: "朝5〜9時の発言が一番多い", score: (c) => c.early },
	{ name: "夜ふかし賞", desc: "夜0〜5時の発言が一番多い", score: (c) => c.night },
	{ name: "応援団長賞", desc: "ほかの人の times への書き込みが一番多い", score: (c) => c.cheers },
	{ name: "顔が広い賞", desc: "一番多くのチャンネルで発言した", score: (c) => c.places.size },
];

/** 発表の最後に 1 つだけ添える、アプリへのさりげない案内。リンクのプレビューが出ないよう <> で囲む */
const HINTS: ((app: string) => string)[] = [
	(app) => `🌅 早起きした日は[朝活](<${app}/morning>)でもポイントがもらえます`,
	(app) => `🎯 次の挑戦を探すなら[締切が近いコンペ](<${app}/competitions>)`,
	(app) => `🎁 アプリを開いた日は[ログインボーナス](<${app}/dashboard>)がもらえます`,
	(app) => `⏱️ 作業した日は \`/time\` で記録すると[ポイント](<${app}/points>)になります`,
];

const pick = <T>(items: T[]): T | undefined => items[randInt(0, items.length - 1)];

const jstDay = (ms: number): string => {
	const d = new Date(ms + 9 * 60 * MINUTE);
	return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
};

export type Totals = { total_messages: number; total_reactions: number };
export type Award = { discordId: string; points: number; reason: string };

/** 発表文と、付与するポイント。ポイントはアプリに登録している人 (members) だけが対象 */
export function announce(
	env: Env,
	period: Period,
	stats: Stats,
	members: Set<string>,
	previous: Totals | null,
): { content: string; awards: Award[] } {
	const weekly = period.kind === "weekly";
	const points = POINTS[period.kind];
	const awards: Award[] = [];
	const award = (discordId: string, amount: number | undefined, label: string): string => {
		if (!amount || !members.has(discordId)) return "";
		awards.push({ discordId, points: amount, reason: `ranking:${weekly ? "週間" : "月間"} ${label}` });
		return ` **+${amount}pt**`;
	};
	const change = (now: number, before: number | undefined) => {
		if (!before) return "";
		const p = Math.round(((now - before) / before) * 100);
		return `（先${weekly ? "週" : "月"}比 ${p > 0 ? "+" : ""}${p}%）`;
	};

	const month = Number(jstNow(new Date(period.start)).month);
	const lines = weekly
		? ["# 📊 今週のランキング", `${jstDay(period.start)} 21時 〜 ${jstDay(period.end)} 21時`]
		: [`# 🏆 ${month}月の月間ランキング`];

	for (const { key, title, label, unit } of RANKINGS) {
		lines.push(`## ${title}`);
		const rows = [...stats.people]
			.map(([id, c]) => ({ id, n: c[key] }))
			.filter((r) => r.n > 0)
			.sort((a, b) => b.n - a.n)
			.slice(0, TOP);
		if (!rows.length) lines.push("ありませんでした");
		for (const r of rows) {
			// 同じ数なら同じ順位
			const rank = rows.findIndex((x) => x.n === r.n);
			const medal = ["🥇", "🥈", "🥉"][rank] ?? `${rank + 1}位`;
			lines.push(`${medal} <@${r.id}> ${r.n}${unit}${award(r.id, points.ranks[rank], `${label}${rank + 1}位`)}`);
		}
	}

	if (stats.best) {
		const { channelId, messageId, authorId, reactions } = stats.best;
		lines.push(
			"## 🔥 一番スタンプが付いた投稿",
			`<@${authorId}> ${reactions}個${award(authorId, points.best, "一番スタンプが付いた投稿")}`,
			`https://discord.com/channels/${env.DISCORD_GUILD_ID}/${channelId}/${messageId}`,
		);
	}

	const surprise = pick(
		SURPRISES.flatMap((s) => {
			const rows = [...stats.people].filter(([id]) => members.has(id)).map(([id, c]) => ({ id, n: s.score(c) }));
			const max = Math.max(0, ...rows.map((r) => r.n));
			return max > 0 ? [{ ...s, winners: rows.filter((r) => r.n === max) }] : [];
		}),
	);
	const winner = surprise && pick(surprise.winners);
	if (surprise && winner) {
		lines.push(
			"## 🎁 サプライズ賞",
			`**${surprise.name}**（${surprise.desc}） <@${winner.id}>${award(winner.id, points.surprise, surprise.name)}`,
		);
	}

	if (awards.length) lines.push(`獲得したポイントは[ポイント履歴](<${env.APP_URL}/points>)に入っています。次のサプライズ賞は発表までひみつ 🤫`);

	lines.push(
		"## 📈 サーバー全体",
		`発言 ${stats.messages}件${change(stats.messages, previous?.total_messages)} ／ スタンプ ${stats.reactions}個${change(stats.reactions, previous?.total_reactions)}`,
		pick(HINTS)?.(env.APP_URL) ?? "",
		"-# 全員が見られるチャンネルだけを集計。Botと、自分の投稿に押したスタンプは除きます。",
	);
	return { content: lines.join("\n"), awards };
}

/** 集計し、件数・ポイント・発表文をまとめて保存する。途中で失敗したら何も残らない */
async function prepare(env: Env, period: Period, now: number): Promise<string> {
	const users = await all<{ id: string; discord_id: string; discord_channel_id: string | null }>(
		env.DB,
		"SELECT id, discord_id, discord_channel_id FROM users WHERE deleted_at IS NULL",
	);
	const userIds = new Map(users.map((u) => [u.discord_id, u.id]));
	const timesOwners = new Map(users.flatMap((u) => (u.discord_channel_id ? [[u.discord_channel_id, u.discord_id]] : [])));
	const stats = await collect(env, period.start, period.end, timesOwners);
	const previous = await first<Totals>(
		env.DB,
		"SELECT total_messages, total_reactions FROM rankings WHERE key = ? AND content IS NOT NULL",
		period.previousKey,
	);
	const { content, awards } = announce(env, period, stats, new Set(userIds.keys()), previous);

	await env.DB.batch([
		...[...stats.people].map(([id, c]) =>
			insert(env.DB, "ranking_counts", {
				ranking_key: period.key,
				discord_id: id,
				messages: c.messages,
				times_messages: c.times,
				reactions_given: c.given,
				reactions_received: c.received,
			}),
		),
		...awards.map((a) =>
			pointLog(env.DB, {
				userId: userIds.get(a.discordId) as string,
				points: a.points,
				reason: a.reason,
				referenceId: period.key,
				period: jstNow(new Date(now)),
			}),
		),
		env.DB.prepare("UPDATE rankings SET total_messages = ?, total_reactions = ?, content = ? WHERE key = ?").bind(
			stats.messages,
			stats.reactions,
			content,
			period.key,
		),
	]);
	return content;
}

async function post(env: Env, channelId: string, period: Period, now: number): Promise<void> {
	// 先に記録して、巡回が重なっても二重に集計しない。途中で失敗したら 20 分後の巡回でやり直す
	const claimed = await run(
		env.DB,
		`INSERT INTO rankings (key, started_at) VALUES (?, ?)
		 ON CONFLICT (key) DO UPDATE SET started_at = excluded.started_at, attempts = attempts + 1
		 WHERE message_id IS NULL AND attempts < ? AND started_at <= excluded.started_at - ?`,
		period.key,
		now,
		MAX_ATTEMPTS,
		RETRY_AFTER,
	);
	if (!claimed) return;

	// 集計が済んでいて投稿だけ失敗していた場合は、同じ発表文を送り直す（ポイントを二重に付けない）
	const saved = await first<{ content: string | null }>(env.DB, "SELECT content FROM rankings WHERE key = ?", period.key);
	const content = saved?.content ?? (await prepare(env, period, now));
	const message = await sendMessage(env, channelId, {
		content,
		// 名前を表示するだけで、通知は飛ばさない
		allowed_mentions: { parse: [] },
		components: [
			{ type: 1, components: [{ type: 2, style: 5, label: "アプリでポイントを見る", url: `${env.APP_URL}/points` }] },
		],
	});
	await run(env.DB, "UPDATE rankings SET message_id = ? WHERE key = ?", message.id, period.key);
}

export async function postRankings(env: Env, now: number = Date.now()): Promise<void> {
	const channelId = env.DISCORD_RANKING_CHANNEL_ID;
	if (!discordEnabled(env) || !channelId) return;
	const errors: unknown[] = [];
	// 回数制限にかからないよう、1 つずつ集計する
	for (const period of latestPeriods(now)) {
		if (now - period.due > LATE_LIMIT) continue;
		try {
			await post(env, channelId, period, now);
		} catch (err) {
			errors.push(err);
		}
	}
	if (errors.length) throw errors[0];
}
