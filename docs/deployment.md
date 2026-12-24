# Deployment and host checklist

Step 01 starts the host checklist. Remaining production items finish in Step 03. Product implementation has not started.

## Access

| Target | Access | Status |
|---|---|---|
| Local Mac development environment | Yes | Checked 2026-12-24 |
| Production PHP host | No URL, SSH, or panel access was available | **Not run**. Facts below are not invented. |
| Production MySQL / MariaDB | No | **Not run** |
| iPhone Web Push | No device test | **Not run**. Outstanding Appendix A gate. |

## Local Mac PHP (development only)

These facts describe the Mac used for Step 01. They are not production-host proof.

| Check | Result |
|---|---|
| PHP version | 8.5.9 CLI, Homebrew, NTS. Meets PHP 8.2+. |
| PDO | Loaded |
| PDO MySQL | Loaded (`pdo_mysql`, `mysqlnd`) |
| openssl | Loaded |
| JSON | Loaded |
| mbstring | Loaded |
| curl | Loaded |
| Composer | 2.11.3 |
| `upload_max_filesize` | 2M |
| `post_max_size` | 8M |
| `memory_limit` | 128M |
| `max_execution_time` | 0 (CLI unlimited) |
| `max_file_uploads` | 20 |
| Local MySQL / MariaDB server | Host CLI not installed. A throwaway Docker `mariadb:11` container was started on port 3307 for this check, then stopped. |
| InnoDB / transactions | Local only: MariaDB `11.8.10`, InnoDB default, PHP PDO rollback left 0 rows, commit left 1 row. Production MySQL remains **not run**. |
| Document root / rewrite routing | **Not run**. No product vhost exists. |
| HTTPS on a product hostname | **Not run** |
| Private storage outside the public document root | **Not run** |
| Direct-URL protection for `.env`, source, attachments, logs, DB backups | **Not run** |
| Disk space on `/` | About 1.2 TiB available on the local Mac volume. Not a production measurement. |
| Outbound HTTPS to Apple push | From this Mac, `HEAD https://web.push.apple.com` returned HTTP/2 405 with an `apns-id`. That shows outbound reachability, not a completed push send. |
| Cron | `crontab -l` reported no crontab for this user. Production cron **not run**. |
| Node on host | Local Mac has Node. Production host may have no Node; Vite is built separately. Production Node presence **not run**. |
| Shared-hosting HTTP polling | Design constraint recorded. Not measured on a production host. |

## Production host checklist still required

When production access exists, record:

- PHP version and PDO MySQL, openssl, JSON, mbstring
- Composer or a locally built `vendor/` upload
- MySQL 8+ or compatible MariaDB, InnoDB, transaction support
- Document root limited to public assets, rewrite routing
- HTTPS
- Private storage outside the public document root
- Upload limits, max execution time, storage space
- Outbound HTTPS to push endpoints, including `https://*.push.apple.com`
- Cron availability
- Confirmation that `.env`, source, attachments, logs, and DB backups are inaccessible by direct URL

If the host cannot support required PHP, security, or push, report the exact limitation. Do not start product implementation to work around an unverified host.

## Push references rechecked

- Apple Web Push requires VAPID, service worker, user gesture, and outbound access to `https://*.push.apple.com`.
- iOS/iPadOS Web Push applies to Home Screen web apps on 16.4 or later. Regular Safari on iPhone remains usable without push. Device proof is later.
