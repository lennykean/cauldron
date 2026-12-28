CREATE DATABASE shop;
USE shop;
CREATE TABLE people (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(50) NOT NULL UNIQUE, born DATE) ENGINE=InnoDB;
CREATE TABLE orders (person INT, total DECIMAL(8, 2), FOREIGN KEY (person) REFERENCES people (id) ON DELETE CASCADE);
INSERT INTO people (name, born) VALUES ('Ann', '1990-02-03'), ('Bob', '1985-11-30'), ('Cy', NULL);
INSERT INTO orders SELECT 1 + seq % 3, seq * 1.5 FROM seq_1_to_1000;
SELECT name, COUNT(*), SUM(total), ROUND(AVG(total), 3) FROM people JOIN orders ON person = id GROUP BY name ORDER BY name;
SELECT name, ROW_NUMBER() OVER (ORDER BY born) AS n, UPPER(name), CHAR_LENGTH('äöü'), DATE_ADD(born, INTERVAL 1 MONTH) FROM people;
WITH RECURSIVE f (a, b) AS (SELECT 0, 1 UNION ALL SELECT b, a + b FROM f WHERE b < 50) SELECT GROUP_CONCAT(a) FROM f;
START TRANSACTION;
DELETE FROM people WHERE name = 'Ann';
SELECT COUNT(*) FROM orders;
ROLLBACK;
SELECT COUNT(*) FROM orders;
INSERT INTO people (name) VALUES ('Bob') ON DUPLICATE KEY UPDATE born = '2000-01-01';
SELECT * FROM people ORDER BY id;
SELECT JSON_VALUE('{"a": [1, 2]}', '$.a[1]'), JSON_OBJECT('k', 1.5), 0.1 + 0.2, 1 / 3, POW(2, 10), MD5('text');
CREATE INDEX total ON orders (total);
EXPLAIN SELECT * FROM people WHERE id = 1;
DELIMITER //
CREATE FUNCTION fib(n INT) RETURNS INT DETERMINISTIC
BEGIN
  DECLARE a, b, i INT DEFAULT 0;
  SET b = 1;
  WHILE i < n DO
    SET b = a + b, a = b - a, i = i + 1;
  END WHILE;
  RETURN a;
END //
DELIMITER ;
SELECT fib(30);
SHOW TABLES;
INSERT INTO people (name) VALUES ('Ann');
