// Discord Gateway への常時接続。
//
// 普通のメッセージの受信だけは HTTP で受け取れないため、Durable Object 1 個が WebSocket を張り続ける。
// 外向きの WebSocket は 15 分を超えると退避を防がなくなり、デプロイでも切れるので、
// - セッション ID と受信位置を保存しておき、つなぎ直したら続き（RESUME）から受け取る
// - アラームを 1 分ごとに鳴らし、切れていたら張り直す

import { DurableObject } from "cloudflare:workers";
import { discordEnabled } from "../discord";
import type { Env } from "../env";
import { type ChatMessage, recordTimeMessage } from "./time-message";

const GATEWAY_URL = "wss://gateway.discord.gg";
const GUILD_MESSAGES = 1 << 9;
const MESSAGE_CONTENT = 1 << 15;
const CHECK_MS = 60_000;
const MAX_BACKOFF_MS = 10 * 60_000;
/** 設定の誤り（トークン・Intent など）。つなぎ直しても直らない */
const FATAL_CODES = [4004, 4010, 4011, 4012, 4013, 4014];
/** セッションが無効になったので、最初から接続し直すもの */
const RESET_CODES = [1000, 1001, 4003, 4007, 4009];

type Session = { id: string; url: string; seq: number };
type Payload = { op: number; d: unknown; s?: number | null; t?: string | null };

export class DiscordGateway extends DurableObject<Env> {
	private ws: WebSocket | null = null;
	private opening = false;
	private heartbeat: ReturnType<typeof setTimeout> | null = null;
	private acked = true;
	private ready = false;
	private lastEventAt = 0;

	/** 接続していなければ接続を始める。cron から定期的に呼ばれる */
	async ensure(): Promise<void> {
		if (!discordEnabled(this.env)) return this.stop();
		// 致命的なエラーのあとは、トークンが差し替えられるまで接続しない（失敗を繰り返すとトークンが無効化される）
		const fatal = await this.ctx.storage.get<{ code: number; token: string }>("fatal");
		if (fatal) {
			if (fatal.token === (await this.tokenHash())) {
				console.error("Gateway は設定エラーで停止中", fatal.code);
				return;
			}
			await this.ctx.storage.delete("fatal");
		}
		if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
		const retryAt = (await this.ctx.storage.get<number>("retryAt")) ?? 0;
		if (!this.ws && !this.opening && Date.now() >= retryAt) await this.open();
	}

	async status() {
		return {
			connected: this.ws !== null,
			ready: this.ready,
			lastEventAt: this.lastEventAt ? new Date(this.lastEventAt).toISOString() : null,
			fatal: (await this.ctx.storage.get<{ code: number }>("fatal"))?.code ?? null,
			failures: (await this.ctx.storage.get<number>("failures")) ?? 0,
		};
	}

	async alarm(): Promise<void> {
		await this.ensure();
	}

	private async stop(): Promise<void> {
		this.drop(1000);
		await this.ctx.storage.deleteAll();
		await this.ctx.storage.deleteAlarm();
	}

	private async tokenHash(): Promise<string> {
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.env.DISCORD_BOT_TOKEN));
		return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
	}

	private async open(): Promise<void> {
		this.opening = true;
		try {
			const session = await this.ctx.storage.get<Session>("session");
			const base = (session?.url ?? GATEWAY_URL).replace(/^wss:/, "https:").replace(/\/$/, "");
			const res = await fetch(`${base}/?v=10&encoding=json`, { headers: { Upgrade: "websocket" } });
			const ws = res.webSocket;
			if (!ws) {
				// 古い再開用 URL が使えなくなっている可能性があるので、次は最初から接続する
				await this.ctx.storage.delete("session");
				throw new Error(`WebSocket を開けませんでした (${res.status})`);
			}
			ws.accept();
			this.ws = ws;
			this.acked = true;
			this.ready = false;
			// 受信順を保つため、1 件ずつ処理する
			let queue = Promise.resolve();
			ws.addEventListener("message", (e) => {
				queue = queue
					.then(() => this.receive(ws, JSON.parse(e.data as string) as Payload))
					.catch((err) => console.error("Gateway の受信処理に失敗", err));
				this.ctx.waitUntil(queue);
			});
			ws.addEventListener("close", (e) => this.ctx.waitUntil(this.closed(ws, e.code)));
			ws.addEventListener("error", () => this.ctx.waitUntil(this.closed(ws, 1006)));
		} catch (err) {
			console.warn("Gateway に接続できませんでした", String(err));
			await this.backoff();
		} finally {
			this.opening = false;
		}
	}

	private send(op: number, d: unknown): void {
		this.ws?.send(JSON.stringify({ op, d }));
	}

	/** 手元の接続を捨てる。1000 以外で閉じるとセッションが残り、続きから再開できる */
	private drop(code: number): void {
		const ws = this.ws;
		this.ws = null;
		this.ready = false;
		if (this.heartbeat) clearTimeout(this.heartbeat);
		this.heartbeat = null;
		try {
			ws?.close(code);
		} catch {
			// すでに閉じている
		}
	}

	private async reconnect(): Promise<void> {
		this.drop(4000);
		await this.open();
	}

	private async backoff(): Promise<void> {
		const failures = ((await this.ctx.storage.get<number>("failures")) ?? 0) + 1;
		const wait = Math.min(2 ** failures * 1000, MAX_BACKOFF_MS);
		await this.ctx.storage.put({ failures, retryAt: Date.now() + wait });
		await this.ctx.storage.setAlarm(Date.now() + wait);
	}

	private async closed(ws: WebSocket, code: number): Promise<void> {
		// 自分で捨てた接続からの通知は無視する
		if (this.ws !== ws) return;
		console.warn("Gateway が切断されました", code);
		this.drop(code === 1006 ? 4000 : code);
		if (FATAL_CODES.includes(code)) {
			console.error("Gateway の設定エラー。トークンと Message Content Intent を確認してください", code);
			await this.ctx.storage.put("fatal", { code, token: await this.tokenHash() });
			await this.ctx.storage.deleteAlarm();
			return;
		}
		if (RESET_CODES.includes(code)) await this.ctx.storage.delete("session");
		await this.backoff();
	}

	private beat(ws: WebSocket, interval: number, seqOf: () => Promise<number | null>, delay = interval): void {
		this.heartbeat = setTimeout(async () => {
			if (this.ws !== ws) return;
			if (!this.acked) {
				console.warn("Gateway の応答が途絶えたため接続し直します");
				await this.reconnect();
				return;
			}
			this.acked = false;
			this.send(1, await seqOf());
			this.beat(ws, interval, seqOf);
		}, delay);
	}

	private async receive(ws: WebSocket, p: Payload): Promise<void> {
		if (this.ws !== ws) return;
		const session = await this.ctx.storage.get<Session>("session");
		const seq = async () => (await this.ctx.storage.get<Session>("session"))?.seq ?? null;

		switch (p.op) {
			case 10: {
				const interval = (p.d as { heartbeat_interval: number }).heartbeat_interval;
				if (this.heartbeat) clearTimeout(this.heartbeat);
				this.beat(ws, interval, seq, interval * Math.random());
				const token = this.env.DISCORD_BOT_TOKEN;
				if (session) this.send(6, { token, session_id: session.id, seq: session.seq });
				else {
					this.send(2, {
						token,
						intents: GUILD_MESSAGES | MESSAGE_CONTENT,
						properties: { os: "linux", browser: "entrepreneur-app", device: "entrepreneur-app" },
					});
				}
				return;
			}
			case 1:
				this.send(1, session?.seq ?? null);
				return;
			case 11:
				this.acked = true;
				return;
			case 7:
				await this.reconnect();
				return;
			case 9:
				if (!p.d) await this.ctx.storage.delete("session");
				this.drop(4000);
				await this.backoff();
				return;
			case 0:
				await this.event(p, session);
		}
	}

	private async event(p: Payload, session: Session | undefined): Promise<void> {
		this.lastEventAt = Date.now();
		if (p.t === "READY") {
			const d = p.d as { session_id: string; resume_gateway_url: string };
			await this.ctx.storage.put("session", { id: d.session_id, url: d.resume_gateway_url, seq: p.s ?? 0 });
		}
		if (p.t === "READY" || p.t === "RESUMED") {
			this.ready = true;
			await this.ctx.storage.delete(["failures", "retryAt"]);
			console.log(`Gateway に接続しました (${p.t})`);
		}
		if (p.t === "MESSAGE_CREATE") {
			await recordTimeMessage(this.env, p.d as ChatMessage).catch((err) => console.error("作業時間の記録に失敗", err));
		}
		// 処理が終わってから受信位置を進める（途中で落ちたら再開時に届き直す。記録側で重複は弾く）
		if (p.t !== "READY" && session && p.s) await this.ctx.storage.put("session", { ...session, seq: p.s });
	}
}
