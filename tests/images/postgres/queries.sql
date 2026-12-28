CREATE TABLE people (id serial PRIMARY KEY, name text NOT NULL UNIQUE, born date, city text);
CREATE TABLE visits (person int REFERENCES people ON DELETE CASCADE, at timestamptz, minutes numeric(6, 2) CHECK (minutes > 0));
INSERT INTO people (name, born, city) VALUES ('Ann', '1990-02-03', 'Oslo'), ('Bob', '1985-11-30', 'Rome'), ('Cy', NULL, 'Oslo') RETURNING id, name;
INSERT INTO visits SELECT 1 + i % 3, '2024-01-01 00:00Z'::timestamptz + i * interval '7 hours', 1 + i % 50 FROM generate_series(1, 1000) i;
SELECT name, count(*), sum(minutes), max(at) AT TIME ZONE 'UTC' AS last FROM people JOIN visits ON person = id GROUP BY name ORDER BY name;
SELECT city, array_agg(name ORDER BY name), avg(age('2024-01-01', born)) FROM people GROUP BY city ORDER BY city;
SELECT name, rank() OVER (ORDER BY born NULLS LAST), lag(name) OVER (ORDER BY name) FROM people ORDER BY name;
WITH RECURSIVE f(a, b) AS (VALUES (0, 1) UNION ALL SELECT b, a + b FROM f WHERE b < 50) SELECT string_agg(a::text, ' ') FROM f;
UPDATE people SET city = upper(city) WHERE born IS NOT NULL RETURNING name, city;
DELETE FROM people WHERE name = 'Cy';
SELECT count(*) FROM visits;
INSERT INTO people (name) VALUES ('Ann');
INSERT INTO visits VALUES (99, '2024-01-01 00:00Z', 1);
INSERT INTO visits VALUES (1, '2024-01-01 00:00Z', -1);
SELECT 1 / 0;
SELEC;
INSERT INTO people (name, city) VALUES ('Ann', 'Bern') ON CONFLICT (name) DO UPDATE SET city = excluded.city RETURNING city;

BEGIN;
INSERT INTO people (name) VALUES ('Dee');
SAVEPOINT here;
INSERT INTO people (name) VALUES ('Eve');
ROLLBACK TO here;
SELECT name FROM people ORDER BY name;
ROLLBACK;
SELECT count(*) FROM people;

CREATE INDEX visits_at ON visits (at);
ANALYZE;
EXPLAIN (COSTS OFF) SELECT * FROM visits WHERE at = '2024-01-05 00:00Z';
EXPLAIN (COSTS OFF) SELECT name, sum(minutes) FROM people JOIN visits ON person = id GROUP BY name ORDER BY 2 DESC LIMIT 1;

CREATE TABLE documents (data jsonb);
INSERT INTO documents SELECT jsonb_build_object('n', i, 'tags', array[i % 3, i % 5]) FROM generate_series(1, 100) i;
SELECT data -> 'tags', data ->> 'n' FROM documents WHERE data @> '{"tags": [2, 4]}' ORDER BY (data ->> 'n')::int LIMIT 3;
SELECT jsonb_path_query_array('{"a": [1, 2, 3]}', '$.a[*] ? (@ > 1)');
SELECT 'The quick foxes'::text ~* 'QUICK', to_tsvector('english', 'The quick foxes jumped') @@ to_tsquery('fox & jump'), md5('text'), 'ä' < 'z';
SELECT 0.1 + 0.2, 0.1::float8 + 0.2::float8, 2 ^ 0.5, 10 ^ 40::numeric, sqrt(2::numeric), pi(), 7 / 2, 7 % -3, round(2.5), round(2.5::float8);
\d people
