import { insert, uuid } from "../db";
import { nowDb } from "../time";

export function pointLog(
	db: D1Database,
	p: { userId: string; points: number; reason: string; referenceId?: string; period: { year: number; month: number }; id?: string },
): D1PreparedStatement {
	return insert(db, "point_logs", {
		id: p.id ?? uuid(),
		user_id: p.userId,
		points: p.points,
		reason: p.reason,
		reference_id: p.referenceId ?? null,
		period_year: p.period.year,
		period_month: p.period.month,
		created_at: nowDb(),
	});
}

/** low 以上 high 以下の整数 */
export const randInt = (low: number, high: number): number => low + Math.floor(Math.random() * (high - low + 1));
