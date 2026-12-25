# Security notes

Step 04 foundation only. Login, CSRF, enrollment, and private storage enforcement arrive in later steps.

- `.env` stays outside the public document root and is gitignored.
- `.env.example` contains placeholders only. Runtime config fails closed on missing or `<placeholder>` values, including `APP_PASSWORD_HASH` and VAPID keys.
- Health responses report reachability, never database passwords or hashes.
- JSON bodies are capped. Oversized or invalid payloads fail closed.
- Browser and worker auth middleware reject by default. They do not fake a successful login.
- Unauthenticated `/api/v1` routes other than health return 401.
- Clients have no direct database access.
- SQL uses PDO prepared statements.
- Transcript rendering is not implemented yet; later chat output must be escaped.
- Production direct-URL protection for `.env`, source, attachments, logs, and backups remains unverified.
- Uncaught server errors return a typed temporary error without stack traces or credentials.
