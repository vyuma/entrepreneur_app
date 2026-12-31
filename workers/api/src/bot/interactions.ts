// Discord のスラッシュコマンド・ボタン・モーダル（HTTP Interactions）。
// 状態は custom_id に入れてあるので、デプロイや時間経過でボタンが効かなくなることはない。

import { all, first, insert, uuid } from "../db";
import { type Embed, sendDm, truncate } from "../discord";
import type { Env } from "../env";
import { HttpError, UserError } from "../http";
import * as act from "../services/activities";
import * as comp from "../services/competitions";
import * as entries from "../services/entries";
import * as goals from "../services/goals";
import { formatDuration, MAX_MINUTES, parseMinutes, praiseFor } from "../services/time-parse";
import * as todos from "../services/todos";
import { findUser, type User, userById } from "../services/users";
import { nowDb } from "../time";

const GREEN = 0x2ea84a;
const ORANGE = 0xe85a1c;
const BLUE = 0x1d6fce;
const LIST_LIMIT = 15;
/** 残り日数がこれ以下なら色を変えて急かす */
const URGENT_DAYS = 7;
/** プルダウンに出す目標の上限（Discord の上限 25 から「紐づけない」を引いた数） */
const GOAL_OPTION_LIMIT = 24;
const NO_GOAL = "__none__";

const EPHEMERAL = 64;
const LOGIN_FIRST = "アプリにログインしていません。先にWebアプリでログインしてください。";

type Option = { name: string; value: string | number; focused?: boolean };
type DiscordUser = { id: string; username: string; global_name?: string | null };
export type Interaction = {
	type: number;
	token: string;
	application_id: string;
	user?: DiscordUser;
	member?: { user: DiscordUser; permissions: string; nick?: string | null };
	data?: {
		name?: string;
		options?: Option[];
		custom_id?: string;
		values?: string[];
		components?: { components?: { custom_id: string; value: string }[] }[];
	};
};
type Message = { content?: string; embeds?: Embed[]; components?: unknown[]; flags?: number };
type Response = { type: number; data?: unknown };

const reply = (message: Message): Response => ({ type: 4, data: message });
const whisper = (content: string, extra: Message = {}): Response => reply({ content, ...extra, flags: EPHEMERAL });

const row = (...components: unknown[]) => ({ type: 1, components });
const button = (style: number, label: string, emoji: string, custom_id: string) => ({
	type: 2,
	style,
	label,
	emoji: { name: emoji },
	custom_id,
});
const link = (env: Env) => ({ type: 2, style: 5, label: "アプリで開く", url: `${env.APP_URL}/todos` });

type Input = { id: string; label: string; value?: string; placeholder?: string; required?: boolean; long?: boolean; max: number };
const modal = (custom_id: string, title: string, inputs: Input[]): Response => ({
	type: 9,
	data: {
		custom_id,
		title,
		components: inputs.map((i) =>
			row({
				type: 4,
				custom_id: i.id,
				label: i.label,
				style: i.long ? 2 : 1,
				required: i.required ?? false,
				max_length: i.max,
				...(i.value && { value: [...i.value].slice(0, i.max).join("") }),
				...(i.placeholder && { placeholder: i.placeholder }),
			}),
		),
	},
});

// --- 表示 ---

const PRIORITIES = [
	{ word: "低", mark: "⚪ 低" },
	{ word: "中", mark: "🟡 中" },
	{ word: "高", mark: "🔴 高" },
];
const markOf = (priority: number): string => (PRIORITIES[priority] ?? PRIORITIES[1]).mark;
/** 「高 / 中 / 低」を数値にする。読めなければ中 */
function parsePriority(value: string | undefined): number {
	const i = PRIORITIES.findIndex((p) => p.word === value?.trim());
	return i < 0 ? 1 : i;
}

const GOAL_MARKS: Record<string, string> = { active: "🎯", achieved: "🏆", dropped: "🗂️" };

function deadlineText(g: goals.Goal): string {
	const left = goals.daysLeft(g);
	if (left === null || !g.target_date) return "期限なし";
	const day = g.target_date.replaceAll("-", "/");
	if (left < 0) return `${day}（${-left}日超過）`;
	return left === 0 ? `${day}（今日まで）` : `${day}（あと${left}日）`;
}

function progressText(g: goals.Goal, progress: goals.Progress): string | null {
	const p = progress.get(g.id);
	if (!p) return null;
	const filled = Math.round((p.done / p.total) * 10);
	return `${"█".repeat(filled)}${"░".repeat(10 - filled)} ${p.done}/${p.total}`;
}

async function goalMessage(env: Env, g: goals.Goal, withActions = true): Promise<Message> {
	const left = goals.daysLeft(g);
	const progress = progressText(g, await goals.todoProgress(env.DB, g.user_id));
	const fields = [{ name: "期限", value: deadlineText(g), inline: true }];
	if (progress) fields.push({ name: "TODO の進捗", value: progress, inline: true });
	return {
		embeds: [
			{
				title: `${GOAL_MARKS[g.status] ?? "🎯"} ${g.title}`,
				description: g.detail || "（詳細は未入力）",
				color: g.status === "achieved" ? GREEN : left !== null && left <= URGENT_DAYS ? ORANGE : BLUE,
				fields,
				footer: { text: `アプリで編集・達成: ${env.APP_URL}/todos` },
			},
		],
		components: withActions
			? [
					row(
						button(1, "詳細・期限を入力", "📝", `goal:edit:${g.id}`),
						button(2, "TODO を追加", "✅", `goal:addtodo:${g.id}`),
						button(3, "達成した", "🏆", `goal:achieve:${g.id}`),
						link(env),
					),
				]
			: [],
	};
}

const goalTitle = async (env: Env, id: string | null): Promise<string | null> =>
	id ? ((await first<{ title: string }>(env.DB, "SELECT title FROM goals WHERE id = ?", id))?.title ?? null) : null;

async function todoMessage(env: Env, t: todos.Todo, withActions = true): Promise<Message> {
	const title = await goalTitle(env, t.goal_id);
	const fields = [{ name: "優先度", value: markOf(t.priority), inline: true }];
	if (title) fields.push({ name: "目標", value: `🎯 ${title}`, inline: true });

	const components: unknown[] = [];
	if (withActions) {
		const active = await all<goals.Goal>(
			env.DB,
			"SELECT * FROM goals WHERE user_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT ?",
			t.user_id,
			GOAL_OPTION_LIMIT,
		);
		const options = active.map((g) => ({ id: g.id, title: g.title }));
		// 達成済みの目標に紐づいている場合も、現在値として選択肢に残す
		if (t.goal_id && title && !options.some((o) => o.id === t.goal_id)) {
			options.unshift({ id: t.goal_id, title });
			options.splice(GOAL_OPTION_LIMIT);
		}
		if (options.length) {
			components.push(
				row({
					type: 3,
					custom_id: `todo:goal:${t.id}`,
					placeholder: "目標を選ぶ",
					options: [
						{ label: "目標に紐づけない", value: NO_GOAL, default: !t.goal_id },
						...options.map((o) => ({
							label: [...o.title].slice(0, 100).join(""),
							value: o.id,
							emoji: { name: "🎯" },
							default: o.id === t.goal_id,
						})),
					],
				}),
			);
		}
		components.push(
			row(button(1, "詳細を入力", "📝", `todo:edit:${t.id}`), button(3, "完了にする", "✅", `todo:done:${t.id}`), link(env)),
		);
	}
	return {
		embeds: [
			{
				title: `${t.is_done ? "✅" : "📝"} ${t.title}`,
				description: t.detail || "（詳細は未入力）",
				// 優先度が高いものは色でも目立たせる
				color: t.priority === 2 ? ORANGE : GREEN,
				fields,
				footer: { text: `アプリで編集・チェック: ${env.APP_URL}/todos` },
			},
		],
		components,
	};
}

/** Embed 全体で 6000 文字までなので、一覧では詳細を短く切る */
const listField = (name: string, lines: string[]) => ({
	name: truncate(name, 250),
	value: truncate(lines.join("\n"), 300),
	inline: false,
});

// --- コマンド ---

type Ctx = { env: Env; ctx: ExecutionContext; i: Interaction; user: DiscordUser };

async function appUser({ env, user }: Ctx, message = "アプリにログインしていません。"): Promise<User> {
	const found = await findUser(env.DB, user.id);
	if (!found) throw new UserError(message);
	return found;
}

/** 「考え中…」を先に返し、結果はあとから書き込む（外部 API を待つと 3 秒の制限を超えうるため） */
function deferred({ env, ctx, i }: Ctx, ephemeral: boolean, work: () => Promise<Message>): Response {
	const finish = async () => {
		let message: Message;
		try {
			message = await work();
		} catch (err) {
			message = { content: errorText(err) };
		}
		const res = await fetch(
			`https://discord.com/api/v10/webhooks/${i.application_id}/${i.token}/messages/@original`,
			{ method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(message) },
		);
		if (!res.ok) console.error("コマンドの結果を返せませんでした", i.data?.name, res.status, env.APP_URL);
	};
	ctx.waitUntil(finish());
	return { type: 5, data: ephemeral ? { flags: EPHEMERAL } : {} };
}

function errorText(err: unknown): string {
	if (err instanceof HttpError && typeof err.detail === "string") return err.detail;
	console.error("Discord の操作に失敗", err);
	return "処理に失敗しました。";
}

const commands: Record<string, (c: Ctx, opt: (name: string) => string | number | undefined) => Promise<Response>> = {
	async todo(c, opt) {
		const user = await appUser(c, LOGIN_FIRST);
		const todo = await todos.createTodo(c.env.DB, user.id, {
			title: String(opt("title") ?? ""),
			priority: opt("priority") as number | undefined,
			goalId: opt("goal") as string | undefined,
			source: "discord",
		});
		return whisper(
			"TODO を作成しました。詳細は「詳細を入力」から、紐づける目標は下のプルダウンから選べます。",
			await todoMessage(c.env, todo),
		);
	},

	async todos(c) {
		const user = await appUser(c);
		const open = (await todos.listTodos(c.env.DB, user.id)).filter((t) => !t.is_done);
		const titles = new Map((await goals.listGoals(c.env.DB, user.id)).map((g) => [g.id, g.title]));
		const embed: Embed = {
			title: "未完了の TODO",
			color: GREEN,
			footer: {
				text:
					open.length > LIST_LIMIT
						? `ほか ${open.length - LIST_LIMIT} 件。全部見る: ${c.env.APP_URL}/todos`
						: `アプリで編集・チェック: ${c.env.APP_URL}/todos`,
			},
		};
		if (open.length) {
			embed.fields = open.slice(0, LIST_LIMIT).map((t) => {
				const goal = t.goal_id && titles.get(t.goal_id);
				return listField(`${markOf(t.priority)}｜${t.title}`, [...(goal ? [`🎯 ${goal}`] : []), t.detail || "—"]);
			});
		} else embed.description = "未完了の TODO はありません 🎉";
		return reply({ embeds: [embed], flags: EPHEMERAL });
	},

	async goal(c, opt) {
		const user = await appUser(c, LOGIN_FIRST);
		const goal = await goals.createGoal(c.env.DB, user.id, {
			title: String(opt("goal") ?? ""),
			targetDate: goals.parseTargetDate(opt("deadline") as string | undefined),
			source: "discord",
		});
		return whisper(
			"目標を立てました。詳細・期限や、この目標に紐づく TODO は下のボタンから足せます。",
			await goalMessage(c.env, goal),
		);
	},

	async goals(c) {
		const user = await appUser(c);
		const items = (await goals.listGoals(c.env.DB, user.id)).filter((g) => g.status !== "dropped");
		const progress = await goals.todoProgress(c.env.DB, user.id);
		const embed: Embed = { title: "目標", color: BLUE };
		if (items.length) {
			embed.fields = items.slice(0, LIST_LIMIT).map((g) => {
				const p = progressText(g, progress);
				return listField(`${GOAL_MARKS[g.status] ?? "🎯"} ${g.title}`, [
					deadlineText(g),
					...(p ? [p] : []),
					g.detail || "—",
				]);
			});
			embed.footer = {
				text:
					items.length > LIST_LIMIT
						? `ほか ${items.length - LIST_LIMIT} 件。全部見る: ${c.env.APP_URL}/todos`
						: `アプリで編集・達成: ${c.env.APP_URL}/todos`,
			};
		} else embed.description = "まだ目標がありません。`/goal 目標` で立てられます。";
		return reply({ embeds: [embed], flags: EPHEMERAL });
	},

	async time(c, opt) {
		// 時間・分の指定があればそれを優先し、無ければテキストを解析する
		let total = Number(opt("時間") ?? 0) * 60 + Number(opt("分") ?? 0);
		if (total === 0) total = parseMinutes(String(opt("テキスト") ?? ""));
		total = Math.min(total, MAX_MINUTES);
		if (total <= 0) {
			return whisper(
				"記録する時間を読み取れませんでした。`時間` か `分` を指定するか、「3時間20分」のように入力してください。",
			);
		}
		const user = await appUser(c);
		await insert(c.env.DB, "time_logs", { id: uuid(), user_id: user.id, minutes: total, created_at: nowDb() }).run();
		return reply({
			embeds: [
				{
					title: `⏱️ ${formatDuration(total)}を記録しました！`,
					description: praiseFor(total),
					color: GREEN,
					footer: { text: `記録を見る: ${c.env.APP_URL}/dashboard` },
				},
			],
		});
	},

	async competitions(c) {
		return deferred(c, false, async () => {
			let items: comp.Competition[];
			try {
				items = (await comp.listCompetitions(c.env, { upcoming: true, sort: "deadline" })).data.slice(0, 3);
			} catch {
				return { content: "コンペ情報を取得できませんでした。時間をおいてお試しください。" };
			}
			const embed: Embed = { title: "締切が近いコンペ", color: GREEN };
			if (items.length) {
				embed.fields = items.map((k) => {
					const deadline = k.deadline_date || k.event_date_date || "日程未定";
					const prize = k.prize || (k.prize_amount ? `${k.prize_amount.toLocaleString("en-US")}円` : "—");
					return {
						name: truncate(k.name || "（名称不明）", 250),
						value: truncate(`締切: ${deadline}\n賞金: ${truncate(prize, 300)}\n${k.url ?? ""}`, 1000),
						inline: false,
					};
				});
			} else embed.description = "締切が近いコンペは見つかりませんでした。";
			return { embeds: [embed] };
		});
	},

	async entry(c, opt) {
		return deferred(c, true, async () => {
			const url = String(opt("url") ?? "").trim();
			const user = await appUser(c, LOGIN_FIRST);
			if (await entries.findByUrl(c.env.DB, user.id, url)) return { content: "このコンペは既に登録済みです。" };
			// 同じ URL のコンペがあればメタ情報を補完する。取得できなくても登録は通す
			const known = await comp
				.listCompetitions(c.env, { upcoming: false, sort: "deadline" })
				.then((r) => r.data.find((k) => k.url === url))
				.catch(() => undefined);
			const { entry } = await entries.createEntry(c.env.DB, user.id, {
				competition_id: known?.id,
				url,
				name: String(opt("name") || known?.name || url),
				status: "challenge",
				deadline_date: known?.deadline_date,
				event_date_date: known?.event_date_date,
			});
			return { content: truncate(`「${entry.name}」を応募として登録しました。`, 2000) };
		});
	},
};

/** /todo の「目標」の候補。表示はタイトル、実値は目標 ID */
async function autocomplete({ env, user, i }: Ctx): Promise<Response> {
	const typed = String(i.data?.options?.find((o) => o.focused)?.value ?? "").toLowerCase();
	const found = await findUser(env.DB, user.id);
	const rows = found
		? await all<{ id: string; title: string }>(
				env.DB,
				"SELECT id, title FROM goals WHERE user_id = ? AND status = 'active' ORDER BY created_at DESC",
				found.id,
			)
		: [];
	return {
		type: 8,
		data: {
			choices: rows
				.filter((g) => g.title.toLowerCase().includes(typed))
				.slice(0, 25)
				.map((g) => ({ name: [...g.title].slice(0, 100).join(""), value: g.id })),
		},
	};
}

// --- ボタン・プルダウン・モーダル（custom_id は「種類:操作:対象ID」） ---

type Handler = (c: Ctx, id: string, input: (name: string) => string) => Promise<Response>;

function assertReviewer({ i }: Ctx): void {
	const perms = BigInt(i.member?.permissions ?? "0");
	const ADMINISTRATOR = 1n << 3n;
	const MANAGE_GUILD = 1n << 5n;
	if (!(perms & (ADMINISTRATOR | MANAGE_GUILD))) throw new UserError("管理権限を持つユーザーのみ操作できます。");
}

async function reviewActivity(c: Ctx, id: string, decision: Parameters<typeof act.review>[2]): Promise<Response> {
	const { env, ctx, i } = c;
	const activity = await act.review(env.DB, id, decision, { onlyPending: true });
	const user = await userById(env.DB, activity.user_id);
	const approved = activity.status === "approved";
	if (user) {
		const reviewer = { id: c.user.id, name: i.member?.nick || c.user.global_name || c.user.username };
		const result = approved
			? `活動実績が承認されました。付与ポイント: ${activity.points_awarded ?? 0} pt`
			: "活動実績は却下されました。";
		ctx.waitUntil(
			Promise.all([
				act.syncMessage(env, activity, user, reviewer).catch((e) => console.error("申請メッセージの更新に失敗", id, e)),
				sendDm(env, user.discord_id, result).catch((e) => console.warn("審査結果の DM に失敗", id, String(e))),
			]),
		);
	}
	return whisper(approved ? `承認しました。${activity.points_awarded ?? 0} pt を付与しました。` : "却下しました。");
}

const PRIORITY_INPUT = { id: "priority", label: "優先度（高 / 中 / 低）", max: 2 };

const handlers: Record<string, Handler> = {
	async "activity:approve"(c, id) {
		assertReviewer(c);
		return modal(`activity:points:${id}`, "ポイントを入力", [
			{ id: "points", label: "付与ポイント", placeholder: "10", required: true, max: 5 },
		]);
	},
	async "activity:points"(c, id, input) {
		assertReviewer(c);
		const raw = input("points").trim();
		if (!/^\d+$/.test(raw)) return whisper("0以上の整数を入力してください。");
		return reviewActivity(c, id, { approve: true, points: Number(raw) });
	},
	async "activity:reject"(c, id) {
		assertReviewer(c);
		return reviewActivity(c, id, { approve: false });
	},

	async "todo:edit"(c, id) {
		const t = await todos.getTodo(c.env.DB, (await appUser(c)).id, id);
		return modal(`todo:save:${id}`, "TODO の詳細を入力", [
			{ id: "title", label: "タイトル", value: t.title, required: true, max: todos.TITLE_MAX },
			{
				id: "detail",
				label: "詳細（任意）",
				value: t.detail ?? "",
				placeholder: "メモ・手順・期限などを自由に書けます",
				long: true,
				max: todos.DETAIL_MAX,
			},
			{ ...PRIORITY_INPUT, value: (PRIORITIES[t.priority] ?? PRIORITIES[1]).word },
		]);
	},
	async "todo:save"(c, id, input) {
		const todo = await todos.updateTodo(c.env.DB, (await appUser(c)).id, id, {
			title: input("title"),
			detail: input("detail"),
			priority: parsePriority(input("priority")),
		});
		return whisper("TODO を更新しました。", await todoMessage(c.env, todo));
	},
	async "todo:done"(c, id) {
		const todo = await todos.setDone(c.env.DB, (await appUser(c)).id, id, true);
		return whisper("完了にしました 🎉", await todoMessage(c.env, todo, false));
	},
	async "todo:goal"(c, id) {
		const chosen = c.i.data?.values?.[0] ?? NO_GOAL;
		const todo = await todos.updateTodo(c.env.DB, (await appUser(c)).id, id, { goalId: chosen === NO_GOAL ? "" : chosen });
		const title = await goalTitle(c.env, todo.goal_id);
		// 同じメッセージを書き換えて、選択が反映された状態を見せる
		return {
			type: 7,
			data: {
				content: title ? `目標「${title}」に紐づけました。` : "目標の紐づけを外しました。",
				...(await todoMessage(c.env, todo)),
			},
		};
	},

	async "goal:edit"(c, id) {
		const g = await goals.getGoal(c.env.DB, (await appUser(c)).id, id);
		return modal(`goal:save:${id}`, "目標の詳細を入力", [
			{ id: "title", label: "目標", value: g.title, required: true, max: goals.TITLE_MAX },
			{
				id: "detail",
				label: "詳細（任意）",
				value: g.detail ?? "",
				placeholder: "達成の基準・そのために何をするかなど",
				long: true,
				max: goals.DETAIL_MAX,
			},
			{
				id: "deadline",
				label: "期限（任意・2026-12-31 の形式）",
				value: g.target_date ?? "",
				placeholder: "2026-12-31",
				max: 10,
			},
		]);
	},
	async "goal:save"(c, id, input) {
		const targetDate = goals.parseTargetDate(input("deadline"));
		const goal = await goals.updateGoal(c.env.DB, (await appUser(c)).id, id, {
			title: input("title"),
			detail: input("detail"),
			targetDate,
			// 期限欄を空にしたら期限を外す
			clearTargetDate: targetDate === null,
		});
		return whisper("目標を更新しました。", await goalMessage(c.env, goal));
	},
	async "goal:addtodo"(c, id) {
		await goals.getGoal(c.env.DB, (await appUser(c)).id, id);
		return modal(`goal:savetodo:${id}`, "この目標に TODO を追加", [
			{ id: "title", label: "やること", placeholder: "例: 事業計画の1章を書く", required: true, max: todos.TITLE_MAX },
			{ id: "detail", label: "詳細（任意）", long: true, max: todos.DETAIL_MAX },
			{ ...PRIORITY_INPUT, value: "中" },
		]);
	},
	async "goal:savetodo"(c, id, input) {
		const user = await appUser(c);
		await todos.createTodo(c.env.DB, user.id, {
			title: input("title"),
			detail: input("detail"),
			priority: parsePriority(input("priority")),
			goalId: id,
			source: "discord",
		});
		return whisper("目標に TODO を追加しました。", await goalMessage(c.env, await goals.getGoal(c.env.DB, user.id, id)));
	},
	async "goal:achieve"(c, id) {
		const goal = await goals.setGoalStatus(c.env.DB, (await appUser(c)).id, id, "achieved");
		return whisper("目標を達成しました！おめでとうございます 🎉", await goalMessage(c.env, goal, false));
	},
};

async function dispatch(c: Ctx): Promise<Response> {
	const { data, type } = c.i;
	if (type === 4) return autocomplete(c);
	if (type === 2) {
		const command = data?.name && Object.hasOwn(commands, data.name) ? commands[data.name] : null;
		if (command) return command(c, (name) => data?.options?.find((o) => o.name === name)?.value);
	}
	if (type === 3 || type === 5) {
		const [kind, action, id] = (data?.custom_id ?? "").split(":");
		const key = `${kind}:${action}`;
		if (id && Object.hasOwn(handlers, key)) {
			const inputs = data?.components?.flatMap((r) => r.components ?? []) ?? [];
			return handlers[key](c, id, (name) => inputs.find((x) => x.custom_id === name)?.value ?? "");
		}
		return whisper("このボタンは古くなっています。もう一度コマンドから操作してください。");
	}
	return whisper("対応していない操作です。");
}

export async function handleInteraction(env: Env, ctx: ExecutionContext, i: Interaction): Promise<Response> {
	if (i.type === 1) return { type: 1 };
	const user = i.member?.user ?? i.user;
	if (!user) return whisper("対応していない操作です。");
	try {
		return await dispatch({ env, ctx, i, user });
	} catch (err) {
		return i.type === 4 ? { type: 8, data: { choices: [] } } : whisper(errorText(err));
	}
}

const fromHex = (hex: string): Uint8Array<ArrayBuffer> | null =>
	/^([0-9a-f]{2})+$/i.test(hex) ? Uint8Array.from(hex.match(/../g) ?? [], (b) => Number.parseInt(b, 16)) : null;

/** Discord から送られたリクエストか（Ed25519 署名）を確かめる */
export async function verifySignature(publicKey: string, signature: string, timestamp: string, body: string): Promise<boolean> {
	const key = fromHex(publicKey);
	const sig = fromHex(signature);
	if (!key || !sig) return false;
	try {
		const imported = await crypto.subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
		return await crypto.subtle.verify("Ed25519", imported, sig, new TextEncoder().encode(timestamp + body));
	} catch {
		return false;
	}
}
