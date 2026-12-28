<?php
// Strings, arrays, objects, files and other programs.
declare(strict_types=1);

enum Suit: string { case Hearts = 'H'; case Spades = 'S'; }

final readonly class Person implements JsonSerializable {
    public function __construct(public string $name, public ?int $age = null) {}
    public function jsonSerialize(): array { return ['name' => $this->name, 'age' => $this->age]; }
}

echo strtoupper('hello'), ' ', ucwords('a few words'), ' ', strrev('abc'), ' ', preg_match_all('/./u', '日本語'), ' ', sprintf('%05.2f|%-5s|%x', 3.14159, 'ab', 255), "\n";
echo json_encode([new Person('Ann', 30), new Person('Bob'), Suit::Hearts, 'ä/', 1.0], JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT), "\n";
var_dump(json_decode('{"a": [1, 2.5, null]}', true), Suit::tryFrom('X'));
echo implode(',', array_map(fn($x) => $x ** 2, range(1, 5))), ' ', array_sum(array_filter(range(1, 10), fn($x) => $x % 2)), "\n";
[$first, [, $third]] = [1, [2, 3]];
echo "$first $third ", match (true) { $third > 2 => 'large', default => 'small' }, ' ', preg_replace_callback('/\d+/', fn($m) => (string) ($m[0] * 2), 'a1 b22'), "\n";
try {
    intdiv(1, 0);
} catch (DivisionByZeroError $error) {
    echo get_class($error), ': ', $error->getMessage(), "\n";
} finally {
    echo "finally\n";
}
function numbers(int $limit): Generator { for ($i = 0; $i < $limit; $i++) $sent = yield $i => $i * 10; return 'end'; }
foreach ($generator = numbers(3) as $key => $value) echo "$key=$value ";
echo $generator->getReturn(), ' ', PHP_INT_MAX, ' ', 0.1 + 0.2, ' ', 7 % -3, ' ', intdiv(-7, 2), ' ', round(2.5), "\n";
echo hash('sha256', 'text'), ' ', crc32('text'), ' ', base64_encode(gzcompress('aaaa')), ' ', strlen(random_bytes(8)), "\n";
echo date('Y-m-d', 0), ' ', new DateTimeImmutable('2024-02-29 12:00 UTC')->modify('+1 year')->format(DATE_ATOM), "\n";

$file = tempnam(sys_get_temp_dir(), 'php');
file_put_contents($file, "one\ntwo\n");
file_put_contents($file, "three\n", FILE_APPEND | LOCK_EX);
echo count(file($file)), ' ', filesize($file), ' ', trim(file($file)[2]), "\n";
unlink($file);
mkdir('/tmp/folder');
touch('/tmp/folder/file');
echo implode(' ', array_diff(scandir('/tmp/folder'), ['.', '..'])), ' ', var_export(file_exists($file), true), ' ', @file_get_contents('/nosuchfile') === false ? error_get_last()['message'] : '', "\n";

echo shell_exec('echo from a shell'), exec('echo one; echo last; exit 3', $output, $code), " $code\n";
$process = proc_open(['tr', 'a-z', 'A-Z'], [['pipe', 'r'], ['pipe', 'w']], $pipes);
fwrite($pipes[0], 'through a process');
fclose($pipes[0]);
echo stream_get_contents($pipes[1]), ' ', proc_close($process), "\n";

$server = stream_socket_server('tcp://127.0.0.1:0');
$client = stream_socket_client('tcp://' . stream_socket_get_name($server, false));
$connection = stream_socket_accept($server);
fwrite($client, "over TCP\n");
echo fgets($connection);

$db = new PDO('sqlite::memory:');
$db->exec('CREATE TABLE t (n INT); INSERT INTO t VALUES (1), (2), (39)');
echo $db->query('SELECT sum(n) FROM t')->fetchColumn(), "\n";
fwrite(STDERR, "to standard error\n");
exit(3);
