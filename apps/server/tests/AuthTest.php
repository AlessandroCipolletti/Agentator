<?php

declare(strict_types=1);

use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\CsrfSeal;
use Agentator\Server\Auth\Password;
use Agentator\Server\Auth\Throttle;
use Agentator\Server\Auth\Tokens;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;
use Agentator\Server\Storage\PrivateStorage;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';
require_once __DIR__ . '/bootstrap.php';

if (!isset($failures)) {
    $failures = 0;
}

if (!function_exists('expect')) {
    function expect(bool $condition, string $message): void
    {
        global $failures;
        if ($condition) {
            echo "PASS {$message}\n";
            return;
        }
        $failures++;
        echo "FAIL {$message}\n";
    }
}

$token = Tokens::issue();
expect(Tokens::bitLength($token) >= 256, 'session token is at least 256 bits');
expect(Tokens::hash($token) !== $token, 'token hash is not the raw token');
expect(Tokens::equals(Tokens::hash($token), Tokens::hash($token)), 'constant-time hash compare accepts equal hashes');
expect(Tokens::equals(Tokens::hash($token), Tokens::hash(Tokens::issue())) === false, 'constant-time hash compare rejects different hashes');

$hash = password_hash('unit-password', PASSWORD_DEFAULT);
expect(Password::isSupportedHash($hash) === true, 'password hash is recognized');
expect(Password::verify('unit-password', $hash) === true, 'password verify accepts the matching password');
expect(Password::verify('wrong-password', $hash) === false, 'password verify rejects a wrong password');
expect(Password::verify('unit-password', 'not-a-hash') === false, 'password verify fails closed on an invalid hash');

$cookie = Cookies::session($token, time() + 1209600, true);
expect(Cookies::flagsPresent($cookie, true) === true, 'secure cookie flags include HttpOnly SameSite and Secure');
$localCookie = Cookies::session($token, time() + 1209600, false);
expect(Cookies::flagsPresent($localCookie, false) === true, 'local cookie flags include HttpOnly and SameSite');
expect(Cookies::read(['Cookie' => Cookies::NAME . '=' . $token]) === $token, 'cookie reader extracts the session token');

$csrf = Csrf::issue();
expect(Csrf::matches($csrf, Csrf::hash($csrf)) === true, 'csrf token matches its hash');
expect(Csrf::matches(Csrf::issue(), Csrf::hash($csrf)) === false, 'csrf token rejects a different value');
$sealed = CsrfSeal::seal($csrf, $hash);
expect(CsrfSeal::unseal($sealed, $hash) === $csrf, 'csrf seal round-trips with the password hash');
expect(CsrfSeal::unseal($sealed, password_hash('other', PASSWORD_DEFAULT)) === null, 'csrf seal fails closed with the wrong key');

expect(PrivateStorage::isSafe('/tmp/agentator-private', $root . '/public') === true, 'private storage outside public root is safe');
expect(PrivateStorage::isSafe($root . '/public', $root . '/public') === false, 'public root cannot be private storage');
expect(PrivateStorage::resolve('storage', $root) === $root . '/storage', 'relative storage resolves against the private app root');
expect(PrivateStorage::resolve('/tmp/agentator-private', $root) === '/tmp/agentator-private', 'absolute storage paths stay unchanged');
expect(PrivateStorage::resolve('../public', $root) === null, 'relative storage cannot escape the private app root');
expect(PrivateStorage::isConfigured('storage') === true, 'relative storage path is accepted');
expect(PrivateStorage::isConfigured('../storage') === false, 'parent-relative storage path is rejected');

$config = Config::fromEnvFile(dirname($root, 2) . '/.env');
expect($config->isValid() === true, 'local auth config is valid');

if ($config->isValid()) {
    $pdo = Database::connect($config);
    $migrator = new Migrator($pdo, $root . '/migrations');
    $migrator->migrate();

    $throttle = new Throttle($pdo);
    $source = 'test:' . bin2hex(random_bytes(4));
    expect($throttle->blocked($source) === false, 'fresh throttle window is open');
    for ($i = 0; $i < Throttle::SOURCE_LIMIT; $i++) {
        $throttle->hit($source);
    }
    expect($throttle->blocked($source) === true, 'source throttle blocks after the limit');
    $throttle->clear($source);
    $throttle->clear('global');
    for ($i = 0; $i < Throttle::GLOBAL_LIMIT; $i++) {
        $throttle->hit('global-test:' . $i);
    }
    expect($throttle->blocked('fresh-global-source') === true, 'global throttle blocks after the limit');
    $throttle->clear('global');
    for ($i = 0; $i < Throttle::GLOBAL_LIMIT; $i++) {
        $throttle->clear('global-test:' . $i);
    }

    $app = new App($config, $root . '/migrations');
    $throttle->clear('ip:127.0.0.1');
    $throttle->clear('global');
    $origin = ['Origin' => 'http://127.0.0.1:8200', 'Content-Type' => 'application/json'];
    $denied = $app->handle('POST', '/api/v1/auth/login', $origin + ['Idempotency-Key' => 'auth-wrong-' . bin2hex(random_bytes(4))], json_encode(['password' => 'wrong']), ['REMOTE_ADDR' => '127.0.0.1']);
    expect($denied->status === 401 && ($denied->payload['error']['message'] ?? '') === 'Login failed', 'wrong password returns a generic failure');

    $noOrigin = $app->handle('POST', '/api/v1/auth/login', [
        'Content-Type' => 'application/json',
        'Idempotency-Key' => 'auth-no-origin',
    ], json_encode(['password' => 'wrong']), ['REMOTE_ADDR' => '127.0.0.1']);
    expect($noOrigin->status === 403, 'login without Origin is forbidden');
}
