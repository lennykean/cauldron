<?php
// The program behind `php -S`.
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if ($path === '/static.txt') return false;
header('X-Test: yes');
session_start();
$_SESSION['visits'] = ($_SESSION['visits'] ?? 0) + 1;
echo $_SERVER['REQUEST_METHOD'], " $path ", json_encode($_GET), ' ', json_encode($_POST), ' ', $_SESSION['visits'], "\n";
