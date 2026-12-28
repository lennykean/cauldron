<?php
// A small notebook: pages for people, JSON for programs, and SQLite behind both. It runs in the
// web server that PHP has for development.
declare(strict_types=1);

const HOME = '/tmp/notes';
@mkdir(HOME);
$db = new PDO('sqlite:' . HOME . '/notes.db', options: [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_TIMEOUT => 20]);
$db->exec('PRAGMA journal_mode = WAL');
$db->exec('CREATE TABLE IF NOT EXISTS people (name TEXT PRIMARY KEY, password TEXT NOT NULL)');
$db->exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, author TEXT NOT NULL, text TEXT NOT NULL)');
session_save_path(HOME);
session_start();

function answer(mixed $value, int $status = 200): never {
    http_response_code($status);
    header('Content-Type: application/json');
    echo json_encode($value, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), "\n";
    exit;
}

$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
$me = $_SESSION['name'] ?? null;
switch ([$_SERVER['REQUEST_METHOD'], $path]) {
    case ['POST', '/register']:
        $add = $db->prepare('INSERT INTO people VALUES (?, ?)');
        try {
            $add->execute([$_POST['name'], password_hash($_POST['password'], PASSWORD_BCRYPT, ['cost' => 4])]);
        } catch (PDOException) {
            answer(['error' => 'this name is taken'], 409);
        }
        answer(['name' => $_POST['name']], 201);
    case ['POST', '/login']:
        $find = $db->prepare('SELECT password FROM people WHERE name = ?');
        $find->execute([$_POST['name']]);
        if (!password_verify($_POST['password'], $find->fetchColumn() ?: '')) answer(['error' => 'wrong password'], 403);
        session_regenerate_id();
        $_SESSION['name'] = $_POST['name'];
        answer(['welcome' => $_POST['name']]);
    case ['POST', '/notes']:
        if (!$me) answer(['error' => 'who are you?'], 401);
        $text = json_decode(file_get_contents('php://input'), true)['text'] ?? $_POST['text'];
        $db->prepare('INSERT INTO notes (author, text) VALUES (?, ?)')->execute([$me, $text]);
        answer(['id' => (int) $db->lastInsertId() > 0], 201);
    case ['GET', '/notes']:
        $notes = $db->query('SELECT author, text FROM notes ORDER BY text')->fetchAll(PDO::FETCH_ASSOC);
        answer(['count' => count($notes), 'first' => $notes[0] ?? null, 'last' => end($notes)]);
    case ['POST', '/upload']:
        $file = $_FILES['file'];
        move_uploaded_file($file['tmp_name'], HOME . '/' . basename($file['name']));
        answer(['name' => $file['name'], 'size' => $file['size'], 'sha1' => sha1_file(HOME . '/' . $file['name'])]);
    case ['GET', '/']:
        header('Cache-Control: no-store');
        ob_start('ob_gzhandler');
        ?><!doctype html>
<title>Notes</title>
<h1>Hello <?= htmlspecialchars($me ?? 'stranger') ?></h1>
<?php foreach ($db->query('SELECT * FROM notes ORDER BY text LIMIT 3') as $note): ?>
<p><b><?= htmlspecialchars($note['author']) ?></b>: <?= nl2br(htmlspecialchars($note['text'])) ?></p>
<?php endforeach;
        exit;
    default:
        answer(['error' => "there is no $path"], 404);
}
