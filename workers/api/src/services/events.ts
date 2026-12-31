// NueStar 主催コンペ。申込 → 承認 → スライド提出 → 相互投票 → 集計 → 結果発表

import { all, first } from "../db";
import { HttpError } from "../http";
import { iso } from "../time";
import { type Actor, nameOf, type User, usersById } from "./users";

export const PHASES = ["entry", "voting", "closed", "published"];

export type Event = {
	id: string;
	name: string;
	description: string | null;
	event_date: string | null;
	venue: string | null;
	phase: string;
	slide_required: number;
	start_time: string | null;
	buffer_seconds: number;
	created_at: string;
};
export type Entry = {
	id: string;
	event_id: string;
	user_id: string;
	title: string;
	summary: string | null;
	team_name: string | null;
	presenters: string | null;
	talk_seconds: number;
	qa_seconds: number;
	order_index: number | null;
	scheduled_at: string | null;
	status: string;
	slide_url: string | null;
	reject_reason: string | null;
	created_at: string;
};
export type Award = {
	id: string;
	event_id: string;
	entry_id: string;
	name: string;
	note: string | null;
	points: number;
	created_at: string;
};
type Vote = { voter_id: string; entry_id: string };

export async function eventOr404(db: D1Database, id: string): Promise<Event> {
	const event = await first<Event>(db, "SELECT * FROM nuestar_events WHERE id = ?", id);
	if (!event) throw new HttpError(404, "イベントが見つかりません");
	return event;
}

export async function entryOr404(db: D1Database, id: string, eventId: string): Promise<Entry> {
	const entry = await first<Entry>(db, "SELECT * FROM nuestar_event_entries WHERE id = ?", id);
	if (!entry) throw new HttpError(404, "申込が見つかりません");
	if (entry.event_id !== eventId) throw new HttpError(400, "イベントが一致しません");
	return entry;
}

export const myEntry = (db: D1Database, eventId: string, userId: string) =>
	first<Entry>(db, "SELECT * FROM nuestar_event_entries WHERE event_id = ? AND user_id = ?", eventId, userId);

const entriesOf = (db: D1Database, eventId: string) =>
	all<Entry>(db, "SELECT * FROM nuestar_event_entries WHERE event_id = ? ORDER BY rowid", eventId);
const votesOf = (db: D1Database, eventId: string) =>
	all<Vote>(db, "SELECT voter_id, entry_id FROM nuestar_event_votes WHERE event_id = ?", eventId);

const orderOf = (e: Entry): number => e.order_index ?? 1_000_000;

/** 発表順に並べる。未設定は末尾に回し、申込順で安定させる */
export const sortEntries = (entries: Entry[]): Entry[] =>
	entries.toSorted((a, b) => orderOf(a) - orderOf(b) || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));

export async function approvedEntries(db: D1Database, eventId: string): Promise<Entry[]> {
	return (await entriesOf(db, eventId)).filter((e) => e.status === "approved");
}

/** "HH:MM" を 0 時からの秒にする */
export function parseHhmm(value: string | null | undefined): number | null {
	const m = value?.match(/^\s*(\d{1,2})\s*:\s*(\d{1,2})\s*$/);
	if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
	return Number(m[1]) * 3600 + Number(m[2]) * 60;
}

function formatHhmm(seconds: number): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(Math.floor(seconds / 3600) % 24)}:${p(Math.floor(seconds / 60) % 60)}`;
}

function durationLabel(seconds: number): string {
	const m = Math.floor(seconds / 60);
	const s = seconds % 60;
	if (m && s) return `${m}分${s}秒`;
	return m ? `${m}分` : `${s}秒`;
}

/** 各発表の開始・終了時刻。個別に scheduled_at が入っている発表はそこで時刻をリセットする */
export function buildTimetable(event: Pick<Event, "start_time" | "buffer_seconds">, entries: Entry[]) {
	const clamp = (s: number) => Math.min(3600, Math.max(0, s));
	const buffer = Math.max(0, event.buffer_seconds || 0);
	let cursor = parseHhmm(event.start_time);
	return sortEntries(entries).map((e, i) => {
		const duration = clamp(e.talk_seconds) + clamp(e.qa_seconds);
		const fixed = parseHhmm(e.scheduled_at);
		const start = fixed ?? cursor;
		cursor = start === null ? null : start + duration + buffer;
		return {
			entry_id: e.id,
			order: i + 1,
			start_time: start === null ? null : formatHhmm(start),
			end_time: start === null ? null : formatHhmm(start + duration),
			talk_seconds: e.talk_seconds,
			qa_seconds: e.qa_seconds,
			duration_seconds: duration,
			duration_label: durationLabel(duration),
			is_fixed: fixed !== null,
		};
	});
}

function summarize(event: Event, entries: Entry[], votes: Vote[], me: User | null) {
	const approved = entries.filter((e) => e.status === "approved");
	return {
		id: event.id,
		name: event.name,
		description: event.description,
		event_date: event.event_date,
		venue: event.venue,
		phase: event.phase,
		slide_required: Boolean(event.slide_required),
		start_time: event.start_time,
		buffer_seconds: event.buffer_seconds,
		created_at: iso(event.created_at),
		total_seconds:
			approved.reduce((sum, e) => sum + e.talk_seconds + e.qa_seconds, 0) +
			Math.max(0, approved.length - 1) * (event.buffer_seconds || 0),
		entry_count: entries.length,
		approved_count: approved.length,
		vote_count: votes.length,
		my_entry_status: (me && entries.find((e) => e.user_id === me.id)?.status) ?? null,
		has_voted: Boolean(me && votes.some((v) => v.voter_id === me.id)),
	};
}

export async function summary(db: D1Database, event: Event, actor: Actor) {
	const [entries, votes] = await Promise.all([entriesOf(db, event.id), votesOf(db, event.id)]);
	return summarize(event, entries, votes, actor.user);
}

export type AwardOut = {
	id: string;
	entry_id: string;
	name: string;
	note: string | null;
	points: number;
	created_at: string;
	entry_title: string | null;
	winner_name: string | null;
};

export function entryOut(
	e: Entry,
	user: User | null | undefined,
	extra: { vote_count?: number; rank?: number; voted_by_me?: boolean; awards?: AwardOut[] } = {},
) {
	return {
		id: e.id,
		event_id: e.event_id,
		user_id: e.user_id,
		title: e.title,
		summary: e.summary,
		team_name: e.team_name,
		presenters: e.presenters,
		talk_seconds: e.talk_seconds,
		qa_seconds: e.qa_seconds,
		order_index: e.order_index,
		scheduled_at: e.scheduled_at,
		status: e.status,
		slide_url: e.slide_url,
		reject_reason: e.reject_reason,
		created_at: iso(e.created_at),
		username: user?.username ?? null,
		display_name: user?.display_name ?? null,
		avatar_url: user?.avatar_url ?? null,
		vote_count: extra.vote_count ?? null,
		rank: extra.rank ?? null,
		voted_by_me: extra.voted_by_me ?? false,
		awards: extra.awards ?? [],
	};
}

export async function detail(db: D1Database, eventId: string, actor: Actor) {
	const event = await eventOr404(db, eventId);
	const [entries, votes, users, awards] = await Promise.all([
		entriesOf(db, eventId),
		votesOf(db, eventId),
		usersById(db),
		all<Award>(db, "SELECT * FROM nuestar_event_awards WHERE event_id = ? ORDER BY rowid", eventId),
	]);
	const me = actor.user;
	// 結果は「発表済み」または管理者のみ
	const visible = event.phase === "published" || actor.isAdmin;
	const count = (entryId: string) => votes.filter((v) => v.entry_id === entryId).length;
	const myVote = me ? votes.find((v) => v.voter_id === me.id) : undefined;

	const approved = entries.filter((e) => e.status === "approved");
	// 得票順の順位（同数は同順位）
	const rankOf = (e: Entry) => 1 + approved.filter((o) => count(o.id) > count(e.id)).length;

	const awardList: AwardOut[] = awards.map((a) => {
		const entry = entries.find((e) => e.id === a.entry_id);
		const owner = entry && users.get(entry.user_id);
		return {
			id: a.id,
			entry_id: a.entry_id,
			name: a.name,
			note: a.note,
			points: a.points,
			created_at: iso(a.created_at),
			entry_title: entry?.title ?? null,
			winner_name: owner ? nameOf(owner) : null,
		};
	});

	// 結果発表後は順位順、それ以外は発表順
	const ordered =
		event.phase === "published"
			? approved.toSorted((a, b) => rankOf(a) - rankOf(b) || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))
			: sortEntries(approved);
	const mine = me ? entries.find((e) => e.user_id === me.id) : undefined;
	const voted = new Set(votes.map((v) => v.voter_id));

	return {
		event: summarize(event, entries, votes, me),
		entries: ordered.map((e) =>
			entryOut(e, users.get(e.user_id), {
				voted_by_me: myVote?.entry_id === e.id,
				...(visible && { vote_count: count(e.id), rank: rankOf(e), awards: awardList.filter((a) => a.entry_id === e.id) }),
			}),
		),
		my_entry: mine ? entryOut(mine, users.get(mine.user_id)) : null,
		my_vote_entry_id: myVote?.entry_id ?? null,
		results_visible: visible,
		is_admin: actor.isAdmin,
		// 以下 2 つは管理者のみ
		pending_entries: actor.isAdmin
			? entries.filter((e) => e.status !== "approved").map((e) => entryOut(e, users.get(e.user_id)))
			: [],
		voters: actor.isAdmin
			? [...users.values()]
					.filter((u) => u.deleted_at === null)
					.map((u) => ({ user_id: u.id, name: nameOf(u), voted: voted.has(u.id) }))
					.sort((a, b) => Number(a.voted) - Number(b.voted) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
			: [],
		timetable: buildTimetable(event, approved),
		awards: visible ? awardList : [],
	};
}
