"""Adds rows to two databases of SQLite, and says when a transaction is complete. Or tells what is in them.

    python rows.py work SEED FOLDER full|extra
    python rows.py look FOLDER
"""

import hashlib
import json
import random
import sqlite3
import sys

MODES = ("delete", "wal")


def text(row):
    size = int.from_bytes(hashlib.sha256(str(row).encode()).digest()[:2], "little") % 3000
    return f"row {row} " * (size // 8 + 1)


def connect(folder, mode, synchronous="extra"):
    database = sqlite3.connect(f"{folder}/{mode}.db", isolation_level=None, timeout=30)
    database.execute(f"pragma journal_mode = {mode}")
    # With "full" and the journal "delete", SQLite itself may lose the last transaction in a power cut: it does not make
    # safe that the journal is gone. "extra" does.
    database.execute(f"pragma synchronous = {synchronous}")
    database.execute("create table if not exists rows (id integer primary key, text text, changed integer)")
    database.execute("create index if not exists texts on rows (text)")
    return database


def work(seed, folder, synchronous):
    numbers = random.Random(seed)
    databases = {mode: connect(folder, mode, synchronous) for mode in MODES}
    last = {mode: database.execute("select coalesce(max(id), 0) from rows").fetchone()[0] for mode, database in databases.items()}
    while True:
        mode = numbers.choice(MODES)
        database = databases[mode]
        first = last[mode] + 1
        last[mode] += numbers.randrange(1, 20)
        database.execute("begin immediate")
        for row in range(first, last[mode] + 1):
            database.execute("insert into rows values (?, ?, 0)", (row, text(row)))
        database.execute("update rows set changed = changed + 1 where id = ?", (numbers.randrange(1, last[mode] + 1),))
        database.execute("commit")
        print("committed", mode, last[mode], flush=True)


def look(folder):
    found = {}
    for mode in MODES:
        try:
            database = connect(folder, mode)
            problems = [row[0] for row in database.execute("pragma integrity_check")]
            rows = database.execute("select id, text from rows order by id").fetchall()
            wrong = [row for number, (row, content) in enumerate(rows, 1) if row != number or content != text(row)]
            found[mode] = {"problems": [] if problems == ["ok"] else problems[:5], "rows": len(rows), "wrong": wrong[:5]}
            database.close()
        except sqlite3.Error as error:
            found[mode] = {"problems": [str(error)], "rows": 0, "wrong": []}
    print(json.dumps(found))


if __name__ == "__main__":
    if sys.argv[1] == "work":
        work(int(sys.argv[2]), sys.argv[3], sys.argv[4])
    else:
        look(sys.argv[2])
