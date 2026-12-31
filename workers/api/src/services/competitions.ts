// nuestar コンペ API の取得層。取得元が落ちているときは最後に成功した内容を返す。
// - 30 分以内: キャッシュをそのまま返す
// - 6 時間以内: キャッシュをすぐ返し、裏で取り直す（次に開いた人から新しくなる）
// - それより古い: 取り直すまで待つ

import { waitUntil } from "cloudflare:workers";
import { first, run } from "../db";
import type { Env } from "../env";
import { HttpError } from "../http";

const TTL_MS = 30 * 60 * 1000;
const STALE_MS = 6 * 60 * 60 * 1000;

export type Competition = {
	id?: number;
	name?: string;
	url?: string;
	deadline_date?: string | null;
	event_date_date?: string | null;
	prize?: string | null;
	prize_amount?: number | null;
} & Record<string, unknown>;

type Cached = { body: string; fetched_at: number };

async function cachedFetch<T>(env: Env, path: string, params: Record<string, string | undefined>): Promise<{ data: T; at: string }> {
	const qs = new URLSearchParams();
	for (const k of Object.keys(params).sort()) if (params[k] !== undefined) qs.set(k, params[k]);
	const key = `${env.COMPETITION_API_URL}${path}?${qs}`;

	const cached = await first<Cached>(env.DB, "SELECT body, fetched_at FROM api_cache WHERE key = ?", key);
	const use = (c: Cached) => ({ data: JSON.parse(c.body) as T, at: new Date(c.fetched_at).toISOString() });
	const age = cached ? Date.now() - cached.fetched_at : Number.POSITIVE_INFINITY;
	if (cached && age < TTL_MS) return use(cached);
	if (cached && age < STALE_MS) {
		waitUntil(refresh(env, key).catch((err) => console.warn("コンペ API の更新に失敗", String(err))));
		return use(cached);
	}

	try {
		return use(await refresh(env, key));
	} catch (err) {
		if (cached) {
			console.warn("コンペ API に失敗したためキャッシュを使用", String(err));
			return use(cached);
		}
		throw new HttpError(503, `コンペ情報を取得できませんでした: ${err instanceof Error ? err.message : err}`);
	}
}

/** 取得元から読み直してキャッシュに保存する */
async function refresh(env: Env, key: string): Promise<Cached> {
	const res = await fetch(key, {
		headers: env.ADMIN_API_TOKEN ? { "x-admin-token": env.ADMIN_API_TOKEN } : {},
		signal: AbortSignal.timeout(10_000),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const fresh = { body: await res.text(), fetched_at: Date.now() };
	JSON.parse(fresh.body);
	try {
		await run(
			env.DB,
			"INSERT OR REPLACE INTO api_cache (key, body, fetched_at) VALUES (?, ?, ?)",
			key,
			fresh.body,
			fresh.fetched_at,
		);
	} catch (err) {
		console.warn("コンペ API のキャッシュ保存に失敗", String(err));
	}
	return fresh;
}

export const listCompetitions = (env: Env, p: { type?: string; upcoming: boolean; sort: string }) =>
	cachedFetch<Competition[]>(env, "/api/competitions", { type: p.type, upcoming: String(p.upcoming), sort: p.sort });

export const searchCompetitions = (env: Env, q: string, limit: number) =>
	cachedFetch<{ query?: string; interpretation?: string; count?: number; results?: Competition[] }>(env, "/api/search", {
		q,
		limit: String(limit),
	});

/** 検索語ごとにキャッシュが増え続けないよう、古いものを消す */
export const pruneCache = (env: Env) =>
	run(env.DB, "DELETE FROM api_cache WHERE fetched_at < ?", Date.now() - 7 * 24 * 60 * 60 * 1000);
