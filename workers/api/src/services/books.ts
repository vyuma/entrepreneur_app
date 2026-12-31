// 共有本棚。書誌情報は openBD（日本の書籍に強い）を先に見て、無ければ Google Books を使う。

import { all, first, insert, isUniqueViolation, run, update, uuid } from "../db";
import type { Env } from "../env";
import { len, UserError } from "../http";
import { iso, nowDb } from "../time";
import { nameOf, type User } from "./users";

const TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const REVIEW_MAX = 2000;
// 国会図書館のサムネイルはブラウザから直接読めない（403）ので「書影なし」と同じ扱いにする。
// 表示用の書影はフロントの /api/book-cover/{isbn} が中継する。
const NDL_THUMBNAIL_PREFIX = "https://ndlsearch.ndl.go.jp/thumbnail/";

export type Metadata = {
	isbn13: string;
	title: string;
	authors: string | null;
	publisher: string | null;
	published_date: string | null;
	cover_url: string | null;
	description: string | null;
	source: string | null;
};
type Book = Omit<Metadata, "source"> & { id: string; created_at: string };

/** ハイフンや空白を除き、10桁なら13桁に変換して返す */
export function normalizeIsbn(raw: string): string {
	let digits = raw.replace(/[^0-9Xx]/g, "");
	const checkDigit = (first12: string) =>
		String((10 - ([...first12].reduce((sum, ch, i) => sum + Number(ch) * (i % 2 ? 3 : 1), 0) % 10)) % 10);
	if (digits.length === 10) {
		const core = `978${digits.slice(0, 9)}`;
		digits = core + checkDigit(core);
	}
	if (digits.length !== 13) throw new UserError("ISBNは10桁または13桁で入力してください");
	if (!/^97[89]/.test(digits)) {
		throw new UserError("書籍のバーコードではありません（978/979 で始まるものを読み取ってください）");
	}
	if (checkDigit(digits.slice(0, 12)) !== digits[12]) {
		throw new UserError("ISBNの読み取りに失敗しました。もう一度お試しください");
	}
	return digits;
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim()) || null;

async function getJson(url: string): Promise<unknown> {
	const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return res.json();
}

type OpenBd = {
	summary?: { title?: string; author?: string; publisher?: string; pubdate?: string; cover?: string };
	onix?: { CollateralDetail?: { TextContent?: { Text?: string }[] } };
};

async function fromOpenBd(isbn: string): Promise<Metadata | null> {
	const item = ((await getJson(`https://api.openbd.jp/v1/get?isbn=${isbn}`)) as (OpenBd | null)[] | null)?.[0];
	const title = text(item?.summary?.title);
	if (!item || !title) return null;
	const contents = item.onix?.CollateralDetail?.TextContent;
	return {
		isbn13: isbn,
		title,
		authors: text(item.summary?.author),
		publisher: text(item.summary?.publisher),
		published_date: text(item.summary?.pubdate),
		cover_url: text(item.summary?.cover),
		// 内容紹介は onix 側にしか無いことが多い
		description: Array.isArray(contents) ? text(contents.find((t) => t.Text)?.Text) : null,
		source: "openBD",
	};
}

type GoogleBooks = {
	items?: {
		volumeInfo?: {
			title?: string;
			authors?: string[];
			publisher?: string;
			publishedDate?: string;
			description?: string;
			imageLinks?: { thumbnail?: string; smallThumbnail?: string };
		};
	}[];
};

async function fromGoogleBooks(isbn: string, apiKey?: string): Promise<Metadata | null> {
	const qs = new URLSearchParams({ q: `isbn:${isbn}`, ...(apiKey && { key: apiKey, country: "JP" }) });
	const info = ((await getJson(`https://www.googleapis.com/books/v1/volumes?${qs}`)) as GoogleBooks).items?.[0]?.volumeInfo;
	const title = text(info?.title);
	if (!info || !title) return null;
	return {
		isbn13: isbn,
		title,
		authors: info.authors?.join("、") || null,
		publisher: text(info.publisher),
		published_date: text(info.publishedDate),
		// http だと混在コンテンツで表示できないため https に寄せる
		cover_url: (info.imageLinks?.thumbnail || info.imageLinks?.smallThumbnail)?.replace("http://", "https://") ?? null,
		description: text(info.description),
		source: "Google Books",
	};
}

const cache = new Map<string, { data: Metadata; at: number }>();

/** ISBN から書誌情報を取得する。force でキャッシュを無視して取り直す */
export async function lookup(env: Env, raw: string, force = false): Promise<Metadata> {
	const isbn = normalizeIsbn(raw);
	const cached = cache.get(isbn);
	if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.data;

	for (const fetcher of [fromOpenBd, (i: string) => fromGoogleBooks(i, env.GOOGLE_BOOKS_API_KEY)]) {
		try {
			const data = await fetcher(isbn);
			if (data) {
				cache.set(isbn, { data, at: Date.now() });
				return data;
			}
		} catch (err) {
			// レート制限などは想定内。次の候補に進む
			console.warn("書誌情報の取得に失敗", isbn, String(err));
		}
	}
	throw new UserError("この ISBN の本が見つかりませんでした。タイトルを入力して登録できます");
}

export const findByIsbn = (db: D1Database, isbn13: string) =>
	first<Book>(db, "SELECT * FROM books WHERE isbn13 = ?", isbn13);

/** 既にある本の、書影と空いている項目を取り直す（あとから出版社が登録することがある） */
async function refreshMetadata(env: Env, book: Book): Promise<void> {
	const isFallback = (url: string) => url.startsWith(NDL_THUMBNAIL_PREFIX);
	const needCover = !book.cover_url || isFallback(book.cover_url);
	let data: Metadata;
	try {
		data = await lookup(env, book.isbn13, needCover);
	} catch {
		return;
	}
	const patch: Partial<Book> = {};
	if (data.cover_url && (!book.cover_url || (needCover && !isFallback(data.cover_url)))) patch.cover_url = data.cover_url;
	for (const key of ["authors", "publisher", "published_date", "description"] as const) {
		if (data[key] && !book[key]) patch[key] = data[key];
	}
	if (Object.keys(patch).length) await update(env.DB, "books", book.id, patch).run();
}

async function getOrCreateBook(env: Env, user: User, raw: string, fallbackTitle?: string | null): Promise<Book> {
	const isbn13 = normalizeIsbn(raw);
	const existing = await findByIsbn(env.DB, isbn13);
	if (existing) {
		await refreshMetadata(env, existing);
		return existing;
	}
	let data: Omit<Metadata, "source">;
	try {
		data = await lookup(env, isbn13);
	} catch (err) {
		// 外部で見つからなくても、タイトルが手入力されていれば登録を通す
		const title = fallbackTitle?.trim();
		if (!title) throw err;
		data = { isbn13, title, authors: null, publisher: null, published_date: null, cover_url: null, description: null };
	}
	const book: Book = {
		id: uuid(),
		isbn13,
		title: [...data.title].slice(0, 300).join(""),
		authors: data.authors,
		publisher: data.publisher,
		published_date: data.published_date,
		cover_url: data.cover_url,
		description: data.description,
		created_at: nowDb(),
	};
	try {
		await insert(env.DB, "books", { ...book, added_by: user.id }).run();
	} catch (err) {
		const raced = isUniqueViolation(err) ? await findByIsbn(env.DB, isbn13) : null;
		if (raced) return raced;
		throw err;
	}
	return book;
}

export async function register(
	env: Env,
	user: User,
	p: { isbn: string; comment?: string | null; title?: string | null },
): Promise<{ bookId: string; newly: boolean }> {
	const book = await getOrCreateBook(env, user, p.isbn, p.title);
	try {
		await insert(env.DB, "book_registrations", {
			id: uuid(),
			user_id: user.id,
			book_id: book.id,
			comment: p.comment?.trim() || null,
			created_at: nowDb(),
		}).run();
	} catch (err) {
		if (isUniqueViolation(err)) return { bookId: book.id, newly: false };
		throw err;
	}
	return { bookId: book.id, newly: true };
}

/** 自分の登録だけ外す。本そのものと他の人の登録は残る */
export async function unregister(db: D1Database, userId: string, bookId: string): Promise<void> {
	if (!(await run(db, "DELETE FROM book_registrations WHERE user_id = ? AND book_id = ?", userId, bookId))) {
		throw new UserError("この本は登録されていません");
	}
}

export async function isRegistered(db: D1Database, userId: string, bookId: string): Promise<boolean> {
	return (
		(await first(db, "SELECT id FROM book_registrations WHERE user_id = ? AND book_id = ?", userId, bookId)) !== null
	);
}

// --- 感想 ---

function cleanReview(raw: string): string {
	const body = raw.trim();
	if (!body) throw new UserError("感想を入力してください");
	if (len(body) > REVIEW_MAX) throw new UserError(`感想は${REVIEW_MAX}文字までです`);
	return body;
}

export async function addReview(db: D1Database, userId: string, bookId: string, raw: string, rating?: number | null) {
	const body = cleanReview(raw);
	if (!(await first(db, "SELECT id FROM books WHERE id = ?", bookId))) throw new UserError("本が見つかりません");
	const now = nowDb();
	await insert(db, "book_reviews", {
		id: uuid(),
		book_id: bookId,
		user_id: userId,
		body,
		rating,
		created_at: now,
		updated_at: now,
	}).run();
}

export async function updateReview(db: D1Database, userId: string, id: string, raw: string, rating?: number | null) {
	const changed = await run(
		db,
		"UPDATE book_reviews SET body = ?, rating = ?, updated_at = ? WHERE id = ? AND user_id = ?",
		cleanReview(raw),
		rating,
		nowDb(),
		id,
		userId,
	);
	if (!changed) throw new UserError("感想が見つかりません");
}

export async function deleteReview(db: D1Database, userId: string, id: string) {
	if (!(await run(db, "DELETE FROM book_reviews WHERE id = ? AND user_id = ?", id, userId))) {
		throw new UserError("感想が見つかりません");
	}
}

// --- 一覧 ---

type Author = Pick<User, "username" | "display_name" | "avatar_url">;
type ReaderRow = Author & { book_id: string; user_id: string; comment: string | null; created_at: string };
type ReviewRow = Author & { id: string; book_id: string; user_id: string; body: string; rating: number | null; created_at: string };

/** 共有本棚。新しく登録された本から順に、登録者と感想つきで返す */
export async function shelf(db: D1Database, meId: string, bookId?: string) {
	const [books, readers, reviews] = await Promise.all([
		bookId
			? all<Book>(db, "SELECT * FROM books WHERE id = ?", bookId)
			: all<Book>(db, "SELECT * FROM books ORDER BY created_at DESC"),
		all<ReaderRow>(
			db,
			`SELECT r.book_id, r.user_id, r.comment, r.created_at, u.username, u.display_name, u.avatar_url
			 FROM book_registrations r JOIN users u ON u.id = r.user_id ORDER BY r.created_at`,
		),
		all<ReviewRow>(
			db,
			`SELECT r.id, r.book_id, r.user_id, r.body, r.rating, r.created_at, u.username, u.display_name, u.avatar_url
			 FROM book_reviews r JOIN users u ON u.id = r.user_id ORDER BY r.created_at DESC`,
		),
	]);
	return books.map((b) => {
		const mine = readers.filter((r) => r.book_id === b.id);
		return {
			id: b.id,
			isbn13: b.isbn13,
			title: b.title,
			authors: b.authors,
			publisher: b.publisher,
			published_date: b.published_date,
			cover_url: b.cover_url,
			description: b.description,
			created_at: iso(b.created_at),
			readers: mine.map((r) => ({
				user_id: r.user_id,
				name: nameOf(r),
				avatar_url: r.avatar_url,
				comment: r.comment,
				created_at: iso(r.created_at),
			})),
			reviews: reviews
				.filter((r) => r.book_id === b.id)
				.map((r) => ({
					id: r.id,
					user_id: r.user_id,
					name: nameOf(r),
					avatar_url: r.avatar_url,
					body: r.body,
					rating: r.rating,
					created_at: iso(r.created_at),
					mine: r.user_id === meId,
				})),
			registered_by_me: mine.some((r) => r.user_id === meId),
		};
	});
}
