CREATE FUNCTION fib(n int) RETURNS int LANGUAGE plpgsql AS $$
BEGIN
  IF n < 2 THEN RETURN n; END IF;
  RETURN fib(n - 1) + fib(n - 2);
END $$;
SELECT fib(15);

CREATE TABLE items (id int PRIMARY KEY, price int);
CREATE TABLE history (item int, before int, after int);
CREATE FUNCTION remember() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO history VALUES (NEW.id, OLD.price, NEW.price);
  RETURN NEW;
END $$;
CREATE TRIGGER remember BEFORE UPDATE ON items FOR EACH ROW EXECUTE FUNCTION remember();
INSERT INTO items VALUES (1, 10), (2, 20);
UPDATE items SET price = price * 2;
SELECT * FROM history ORDER BY item;

DO $$
BEGIN
  INSERT INTO items VALUES (1, 1);
EXCEPTION WHEN unique_violation THEN
  RAISE NOTICE 'caught: %', SQLERRM;
END $$;

CREATE VIEW cheap AS SELECT * FROM items WHERE price < 30;
CREATE MATERIALIZED VIEW total AS SELECT sum(price) FROM items;
SELECT * FROM cheap;
SELECT * FROM total;

CREATE TABLE parts (day date, n int) PARTITION BY RANGE (day);
CREATE TABLE parts_1 PARTITION OF parts FOR VALUES FROM ('2024-01-01') TO ('2024-02-01');
CREATE TABLE parts_2 PARTITION OF parts FOR VALUES FROM ('2024-02-01') TO ('2024-03-01');
INSERT INTO parts SELECT '2024-01-01'::date + i, i FROM generate_series(0, 59) i;
SELECT tableoid::regclass, count(*) FROM parts GROUP BY 1 ORDER BY 1;

CREATE EXTENSION pgcrypto;
CREATE EXTENSION pg_trgm;
SELECT encode(digest('text', 'sha256'), 'hex'), similarity('postgres', 'postgrey');
