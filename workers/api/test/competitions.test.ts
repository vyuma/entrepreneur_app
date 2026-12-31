import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { first } from "../src/db";

const api = exports.default as unknown as { fetch: typeof fetch };
const HOUR = 60 * 60 * 1000;
afterEach(() => vi.unstubAllGlobals());

it("コンペ一覧: 新しければそのまま、少し古ければ裏で更新、古すぎれば待つ、失敗時は古いものを返す", async () => {
	let version = 0;
	let down = false;
	vi.stubGlobal("fetch", async () => {
		if (down) return new Response("x", { status: 502 });
		return Response.json([{ id: ++version }]);
	});
	const get = async () => {
		const res = await api.fetch("https://x/api/competitions", { headers: { "x-internal-token": "test-secret" } });
		return ((await res.json()) as { items: { id: number }[] }).items[0].id;
	};
	const age = (hours: number) => env.DB.prepare("UPDATE api_cache SET fetched_at = ?").bind(Date.now() - hours * HOUR).run();
	const stored = async () => JSON.parse((await first<{ body: string }>(env.DB, "SELECT body FROM api_cache"))!.body)[0].id;

	expect(await get()).toBe(1);
	expect(await get()).toBe(1);

	await age(1);
	expect(await get()).toBe(1);
	await vi.waitFor(async () => expect(await stored()).toBe(2));

	await age(7);
	expect(await get()).toBe(3);

	down = true;
	await age(7);
	expect(await get()).toBe(3);
});
