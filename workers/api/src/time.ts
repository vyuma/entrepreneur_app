// 日付の扱い。旧実装に合わせて
// - DB の日時は UTC の "YYYY-MM-DD HH:MM:SS[.ffffff]"（タイムゾーン表記なし）
// - ログインボーナス・朝活・締切などの「今日」は JST
// - ポイントの集計月（承認・手動付与・賞）は UTC

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

/** DB に保存する現在時刻 */
export function nowDb(now: Date = new Date()): string {
	return now.toISOString().replace("T", " ").replace("Z", "000");
}

/** DB の日時を API のレスポンス形式（ISO 8601）にする */
export function iso(value: string): string;
export function iso(value: string | null): string | null;
export function iso(value: string | null): string | null {
	return value === null ? null : value.replace(" ", "T").replace(/\.0+$/, "");
}

export function parseDb(value: string): Date {
	return new Date(`${value.replace(" ", "T").replace(/(\.\d{3})\d+$/, "$1")}Z`);
}

export type JstNow = { today: string; year: number; month: number; minute: number };

export function jstNow(now: Date = new Date()): JstNow {
	const j = new Date(now.getTime() + JST_OFFSET_MS);
	return {
		today: j.toISOString().slice(0, 10),
		year: j.getUTCFullYear(),
		month: j.getUTCMonth() + 1,
		minute: j.getUTCHours() * 60 + j.getUTCMinutes(),
	};
}

export const todayJst = (now?: Date): string => jstNow(now).today;

export function utcPeriod(now: Date = new Date()): { year: number; month: number } {
	return { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1 };
}

export function addDays(day: string, delta: number): string {
	return new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);
}

/** a - b（日数） */
export function diffDays(a: string, b: string): number {
	return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS);
}

export function isDate(value: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const d = new Date(`${value}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** 先頭10文字を日付として読む。読めなければ null */
export function parseDate(value: string | null | undefined): string | null {
	const head = value?.slice(0, 10);
	return head && isDate(head) ? head : null;
}
