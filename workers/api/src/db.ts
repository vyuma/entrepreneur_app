export type Value = string | number | boolean | null | undefined;

const bind = (v: Value) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v);

export function stmt(db: D1Database, sql: string, ...params: Value[]): D1PreparedStatement {
	const s = db.prepare(sql);
	return params.length ? s.bind(...params.map(bind)) : s;
}

export async function all<T>(db: D1Database, sql: string, ...params: Value[]): Promise<T[]> {
	return (await stmt(db, sql, ...params).all<T>()).results;
}

export async function first<T>(db: D1Database, sql: string, ...params: Value[]): Promise<T | null> {
	return stmt(db, sql, ...params).first<T>();
}

/** 1 列だけの集計値。行が無い・NULL なら 0 */
export async function num(db: D1Database, sql: string, ...params: Value[]): Promise<number> {
	return (await first<{ v: number | null }>(db, sql, ...params))?.v ?? 0;
}

export async function run(db: D1Database, sql: string, ...params: Value[]): Promise<number> {
	return (await stmt(db, sql, ...params).run()).meta.changes;
}

export function insert(db: D1Database, table: string, row: Record<string, Value>): D1PreparedStatement {
	const keys = Object.keys(row);
	return stmt(
		db,
		`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
		...Object.values(row),
	);
}

export function update(db: D1Database, table: string, id: string, row: Record<string, Value>): D1PreparedStatement {
	const keys = Object.keys(row);
	return stmt(
		db,
		`UPDATE ${table} SET ${keys.map((k) => `"${k}" = ?`).join(", ")} WHERE id = ?`,
		...Object.values(row),
		id,
	);
}

export const uuid = (): string => crypto.randomUUID();

export const isUniqueViolation = (err: unknown): boolean => String(err).includes("UNIQUE constraint failed");
