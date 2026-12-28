// The database that is built into Node.
const { DatabaseSync } = require('node:sqlite');

const db = new DatabaseSync('/tmp/test.db');
console.log(db.prepare('PRAGMA journal_mode=WAL').get());
db.exec('CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT)');
const insert = db.prepare('INSERT INTO people (name) VALUES (?)');
db.exec('BEGIN');
for (let i = 0; i < 1000; i++) insert.run(`person ${i}`);
db.exec('COMMIT');
console.log(db.prepare('SELECT count(*) AS count, max(id) AS id FROM people').get());
console.log(db.prepare("SELECT name FROM people WHERE name LIKE '%99' ORDER BY id LIMIT 3").all());
db.close();
