"""旧 SQLite (back/app.db) の中身を D1 に移す。

    python3 scripts/sqlite_to_d1.py --db ../../back/app.db --out /tmp/seed        # SQL を書き出すだけ
    python3 scripts/sqlite_to_d1.py --db ../../back/app.db --apply <DATABASE_ID>   # D1 の中身を入れ替える
    （--local を付けると cf dev のローカル D1 が対象）

- 対象テーブルを空にしてから入れ直すので、何度流しても SQLite と同じ内容になる
- 並び順を保つため rowid 順に入れる
- 投入後に全テーブルの件数を突き合わせる
"""

import argparse
import json
import re
import sqlite3
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MAX_CHUNK_BYTES = 60_000  # cf の引数 1 つの上限（128KB）に余裕を持たせる


def literal(value) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, (int, float)):
        return repr(value)
    return "'" + str(value).replace("'", "''") + "'"


def tables(conn: sqlite3.Connection) -> list[str]:
    """外部キーの参照先が先に来る順のテーブル名。"""
    rest = {
        n: set(re.findall(r"REFERENCES (\w+)", s)) - {n}
        for n, s in conn.execute("SELECT name, sql FROM sqlite_master WHERE type='table'")
        if n != "alembic_version" and not n.startswith("sqlite_")
    }
    order: list[str] = []
    while rest:
        ready = [n for n, refs in rest.items() if refs <= set(order)]
        if not ready:
            raise SystemExit(f"外部キーが循環しています: {sorted(rest)}")
        order += ready
        for n in ready:
            del rest[n]
    return order


def statements(conn: sqlite3.Connection, order: list[str]) -> list[str]:
    out = [f"DELETE FROM {t};" for t in ["sent_reminders", *reversed(order)]]
    for t in order:
        cols = [r[1] for r in conn.execute(f'PRAGMA table_info("{t}")')]
        names = ", ".join(f'"{c}"' for c in cols)
        for row in conn.execute(f'SELECT {names} FROM "{t}" ORDER BY rowid'):
            out.append(f"INSERT INTO {t} ({names}) VALUES ({', '.join(map(literal, row))});")
    return out


def query(database: str, sql: str, local: bool):
    # cf d1 query はリモート専用。ローカルは cf d1 raw --local を使う
    cmd = ["npx", "cf", "d1", "raw" if local else "query", database, *(["--local"] if local else []), f"--sql={sql}"]
    res = subprocess.run(cmd, capture_output=True, text=True, cwd=ROOT)
    if res.returncode != 0:
        raise SystemExit(f"D1 への実行に失敗しました:\n{(res.stderr or res.stdout)[-1500:]}")
    return res.stdout


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--db", required=True)
    p.add_argument("--apply", metavar="DATABASE_ID")
    p.add_argument("--local", action="store_true")
    p.add_argument("--out", help="書き出し先の SQL ファイル")
    a = p.parse_args()

    # 稼働中の DB でも一貫した内容を読めるよう、メモリにバックアップを取ってから処理する
    src = sqlite3.connect(f"file:{a.db}?mode=ro", uri=True)
    conn = sqlite3.connect(":memory:")
    src.backup(conn)

    order = tables(conn)
    sqls = statements(conn, order)
    counts = {t: conn.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0] for t in order}
    print(f"{len(order)} テーブル / {sum(counts.values())} 行", file=sys.stderr)
    if a.out:
        Path(a.out).write_text("\n".join(sqls) + "\n")
    if not a.apply:
        return

    chunk: list[str] = []
    size = 0
    for i, s in enumerate([*sqls, None]):
        n = len(s.encode()) if s else 0
        if chunk and (s is None or size + n > MAX_CHUNK_BYTES):
            query(a.apply, "\n".join(chunk), a.local)
            print(f"  {i}/{len(sqls)} 文", file=sys.stderr)
            chunk, size = [], 0
        if s:
            chunk.append(s)
            size += n

    raw = query(
        a.apply,
        "SELECT " + ", ".join(f"(SELECT COUNT(*) FROM {t}) AS {t}" for t in order),
        a.local,
    )
    numbers = [int(x) for x in re.findall(r"(?<![\w.\"])\d+(?=\s*[,\]}])", json.dumps(json.loads(raw[raw.index("[" if raw.lstrip().startswith("[") else "{"):])))]
    want = list(counts.values())
    if not any(numbers[i : i + len(want)] == want for i in range(len(numbers))):
        raise SystemExit(f"件数が一致しません。\n期待: {counts}\n結果: {raw[:1500]}")
    print("件数の一致を確認しました", file=sys.stderr)


if __name__ == "__main__":
    main()
