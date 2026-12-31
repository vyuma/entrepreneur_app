import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "./env";
import { isDate } from "./time";

export class HttpError extends Error {
	constructor(
		readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 503,
		readonly detail: unknown,
	) {
		super(typeof detail === "string" ? detail : JSON.stringify(detail));
	}
}

/** 入力が不正・条件を満たさないときに利用者へ見せるエラー。API では 400、Bot ではそのまま返信する */
export class UserError extends HttpError {
	constructor(message: string) {
		super(400, message);
	}
}

type Ctx = Context<AppEnv>;

function validate<T extends z.ZodType>(schema: T, value: unknown, where: "body" | "query"): z.output<T> {
	const res = schema.safeParse(value);
	if (res.success) return res.data;
	throw new HttpError(
		422,
		res.error.issues.map((i) => ({ type: i.code, loc: [where, ...i.path.map(String)], msg: i.message })),
	);
}

export async function body<T extends z.ZodType>(c: Ctx, schema: T): Promise<z.output<T>> {
	let raw: unknown;
	try {
		raw = await c.req.json();
	} catch {
		throw new HttpError(422, [{ type: "json_invalid", loc: ["body"], msg: "JSON decode error" }]);
	}
	return validate(schema, raw, "body");
}

export function query<T extends z.ZodRawShape>(c: Ctx, shape: T): z.output<z.ZodObject<T>> {
	return validate(z.object(shape), c.req.query(), "query") as z.output<z.ZodObject<T>>;
}

export const discordId = (c: Ctx): string => query(c, { discord_id: z.string() }).discord_id;

/** 文字数は絵文字などを 1 文字と数える（Python の len と同じ） */
export const len = (s: string): number => [...s].length;

export const str = (min: number, max = Number.POSITIVE_INFINITY) =>
	z.string().refine((s) => len(s) >= min && len(s) <= max, {
		message: max === Number.POSITIVE_INFINITY ? `${min}文字以上で入力してください` : `${min}〜${max}文字で入力してください`,
	});

export const int = (min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) => z.number().int().min(min).max(max);

export const day = z.string().refine(isDate, { message: "日付は YYYY-MM-DD で指定してください" });

export const queryInt = (def: number, min: number, max: number) =>
	z
		.string()
		.regex(/^-?\d+$/)
		.transform(Number)
		.pipe(int(min, max))
		.default(def);

export const queryBool = (def: boolean) =>
	z
		.string()
		.toLowerCase()
		.refine((s) => ["true", "1", "yes", "on", "false", "0", "no", "off"].includes(s))
		.transform((s) => ["true", "1", "yes", "on"].includes(s))
		.default(def);

export function safeEqual(a: string, b: string): boolean {
	const enc = new TextEncoder();
	const x = enc.encode(a);
	const y = enc.encode(b);
	return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}
