<?php

declare(strict_types=1);

fwrite(STDOUT, "Password: ");
$password = fgets(STDIN);
if (!is_string($password)) {
    fwrite(STDERR, "Unable to read password\n");
    exit(1);
}
$password = rtrim($password, "\r\n");
if ($password === '') {
    fwrite(STDERR, "Password is required\n");
    exit(1);
}

echo password_hash($password, PASSWORD_DEFAULT), PHP_EOL;
