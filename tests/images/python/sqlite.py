"""SQLite in memory and in files, also with a write-ahead log, which needs shared memory."""
import os
import sqlite3
import tempfile
import threading

memory = sqlite3.connect(":memory:")
memory.execute("CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT, age INT)")
memory.executemany("INSERT INTO people (name, age) VALUES (?, ?)", [("Ann", 30), ("Bob", 25), ("Cy", 41)])
print(memory.execute("SELECT name, age FROM people WHERE age > 26 ORDER BY age").fetchall())
print(memory.execute("SELECT count(*), avg(age), group_concat(name, '+') FROM people").fetchone())
memory.create_function("double", 1, lambda x: x * 2)
print(memory.execute("SELECT double(age) FROM people WHERE name = 'Bob'").fetchone())

path = os.path.join(tempfile.mkdtemp(), "test.db")
for mode in ("DELETE", "WAL"):
    db = sqlite3.connect(path)
    print(db.execute(f"PRAGMA journal_mode={mode}").fetchone())
    db.execute("CREATE TABLE IF NOT EXISTS numbers (n INT UNIQUE)")
    with db:
        db.executemany("INSERT OR IGNORE INTO numbers VALUES (?)", ((i,) for i in range(1000)))
    try:
        with db:
            db.execute("INSERT INTO numbers VALUES (5000)")
            db.execute("INSERT INTO numbers VALUES (5)")
    except sqlite3.IntegrityError as error:
        print(error)
    print(db.execute("SELECT count(*), sum(n) FROM numbers").fetchone())
    print(sorted(name for name in os.listdir(os.path.dirname(path))))
    # Somebody else writes, and the first connection sees it.
    other = sqlite3.connect(path)
    with other:
        other.execute("INSERT INTO numbers VALUES (?)", (10_000 if mode == "WAL" else 20_000,))
    other.close()
    print(db.execute("SELECT max(n) FROM numbers").fetchone())
    db.close()


def add(start):
    db = sqlite3.connect(path, timeout=60)
    for i in range(20):
        with db:
            db.execute("INSERT INTO numbers VALUES (?)", (start + i,))
    db.close()


threads = [threading.Thread(target=add, args=(100_000 * (i + 1),)) for i in range(4)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()
db = sqlite3.connect(path)
print(db.execute("SELECT count(*) FROM numbers WHERE n >= 100000").fetchone(), db.execute("PRAGMA integrity_check").fetchone())
