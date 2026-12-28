// Creates, fills, indexes and queries tables in an in-memory SQLite database.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "sqlite3.h"
#include "wosix.h"

static sqlite3 *db;
static unsigned long hash = 5381;

static void run(const char *sql) {
  char *message = NULL;
  if (sqlite3_exec(db, sql, NULL, NULL, &message) != SQLITE_OK) {
    printf("error: %s in %s\n", message, sql);
    exit(1);
  }
}

static int row(void *context, int count, char **values, char **names) {
  (void)context, (void)names;
  for (int i = 0; i < count; i++)
    for (const char *p = values[i] ? values[i] : "null"; *p; p++)
      hash = hash * 33 + (unsigned char)*p;
  return 0;
}

static void query(const char *sql) {
  char *message = NULL;
  if (sqlite3_exec(db, sql, row, NULL, &message) != SQLITE_OK) {
    printf("error: %s in %s\n", message, sql);
    exit(1);
  }
}

int main(int argc, char **argv) {
  // Like a server that moves to the background. Not used in the benchmark.
  if (argc > 1 && fork() > 0) return 0;
  if (sqlite3_open(":memory:", &db) != SQLITE_OK) return 1;
  run("CREATE TABLE items(id INTEGER PRIMARY KEY, grp INTEGER, price REAL, name TEXT);"
      "CREATE TABLE grps(id INTEGER PRIMARY KEY, title TEXT);");
  sqlite3_stmt *insert;
  sqlite3_prepare_v2(db, "INSERT INTO items(grp, price, name) VALUES(?,?,?)", -1, &insert, NULL);
  run("BEGIN");
  unsigned seed = 42;
  char name[64];
  for (int i = 0; i < 10000; i++) {
    seed = seed * 1103515245u + 12345u;
    snprintf(name, sizeof name, "item %u of box %d", (seed >> 8) % 100000, i % 97);
    sqlite3_bind_int(insert, 1, (int)((seed >> 16) % 50));
    sqlite3_bind_double(insert, 2, ((seed >> 4) % 10000) / 100.0);
    sqlite3_bind_text(insert, 3, name, -1, SQLITE_TRANSIENT);
    if (sqlite3_step(insert) != SQLITE_DONE) return 2;
    sqlite3_reset(insert);
  }
  sqlite3_finalize(insert);
  run("WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i < 49)"
      "INSERT INTO grps SELECT i, 'group ' || i FROM n;");
  run("COMMIT; CREATE INDEX by_group ON items(grp, price);");
  query("SELECT grp, count(*), round(sum(price), 2), max(name) FROM items GROUP BY grp");
  query("SELECT g.title, avg(i.price) FROM items i JOIN grps g ON g.id = i.grp"
        " WHERE i.price > 25 GROUP BY g.title ORDER BY 2 DESC");
  query("SELECT count(*) FROM items WHERE name LIKE '%box 4%' OR name LIKE '%99%'");
  query("SELECT name FROM items ORDER BY name DESC LIMIT 200");
  run("UPDATE items SET price = price * 1.1 WHERE grp % 3 = 0;"
      "DELETE FROM items WHERE id % 7 = 0;");
  query("SELECT count(*), round(sum(price), 2) FROM items");
  printf("sqlite %08lx\n", hash);
  return sqlite3_close(db);
}
