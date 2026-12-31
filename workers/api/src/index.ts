// アントレアプリの API と Discord Bot。旧 FastAPI + discord.py (back/) の置き換え。
//
// /api/*                : 画面側の Worker からサービスバインディング経由で呼ぶ（X-Internal-Token が必要）
// /discord/interactions : Discord のコマンド・ボタン（公開。Ed25519 署名で検証）

import { Hono } from "hono";
import { DiscordGateway } from "./bot/gateway";
import { type Interaction, handleInteraction, verifySignature } from "./bot/interactions";
import { sendReminders } from "./bot/reminders";
import type { AppEnv, Env } from "./env";
import { HttpError, safeEqual } from "./http";
import { admin } from "./routes/admin";
import { events } from "./routes/events";
import { loginBonus, members, points, profile, tier, timeLogs, users } from "./routes/members";
import { morning } from "./routes/morning";
import { activities, books, competitions, dashboard, goals, portfolio, todos } from "./routes/work";
import { publishPending } from "./services/activities";
import { pruneCache } from "./services/competitions";

export { DiscordGateway };

// ctx.exports の型は設定の entrypoint が文字列だと推論されないので、ここで補う
const gateway = (ctx: ExecutionContext) =>
	(ctx.exports as unknown as { DiscordGateway: DurableObjectNamespace<DiscordGateway> }).DiscordGateway.getByName("main");

const app = new Hono<AppEnv>();

app.onError((err, c) => {
	if (err instanceof HttpError) return c.json({ detail: err.detail }, err.status);
	console.error(c.req.method, c.req.routePath, err);
	return c.json({ detail: "Internal Server Error" }, 500);
});
app.notFound((c) => c.json({ detail: "Not Found" }, 404));

app.post("/discord/interactions", async (c) => {
	const raw = await c.req.text();
	const signature = c.req.header("x-signature-ed25519") ?? "";
	const timestamp = c.req.header("x-signature-timestamp") ?? "";
	if (!(await verifySignature(c.env.DISCORD_APPLICATION_PUBLIC_KEY, signature, timestamp, raw))) {
		return c.text("invalid request signature", 401);
	}
	return c.json(await handleInteraction(c.env, c.executionCtx as ExecutionContext, JSON.parse(raw) as Interaction));
});

app.use("/api/*", async (c, next) => {
	const given = c.req.header("x-internal-token");
	if (!c.env.INTERNAL_API_SECRET || !given || !safeEqual(given, c.env.INTERNAL_API_SECRET)) {
		throw new HttpError(401, "Invalid token");
	}
	await next();
});

app.get("/api/health", async (c) =>
	c.json({
		status: "ok",
		discord_enabled: c.env.DISCORD_ENABLED === "true",
		gateway: await gateway(c.executionCtx as ExecutionContext).status(),
	}),
);

app.route("/api/users", users);
app.route("/api/members", members);
app.route("/api/profile", profile);
app.route("/api/activities", activities);
app.route("/api/time-logs", timeLogs);
app.route("/api/points", points);
app.route("/api/competitions", competitions);
app.route("/api/dashboard", dashboard);
app.route("/api/portfolio", portfolio);
app.route("/api/admin", admin);
app.route("/api/login-bonus", loginBonus);
app.route("/api/tier", tier);
app.route("/api/events", events);
app.route("/api/morning", morning);
app.route("/api/todos", todos);
app.route("/api/goals", goals);
app.route("/api/books", books);

export default {
	fetch: app.fetch,
	async scheduled(_controller, env, ctx) {
		const jobs = { gateway: gateway(ctx).ensure(), activities: publishPending(env), reminders: sendReminders(env), cache: pruneCache(env) };
		const results = await Promise.allSettled(Object.values(jobs));
		results.forEach((r, i) => {
			if (r.status === "rejected") console.error("定期処理に失敗", Object.keys(jobs)[i], r.reason);
		});
	},
} satisfies ExportedHandler<Env>;
