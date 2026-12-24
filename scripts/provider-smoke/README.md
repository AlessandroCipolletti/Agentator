# Provider smoke harness

Throwaway Step 01 probe. It is not the product worker, UI, or adapter.

Commands, from this directory:

```bash
pnpm install
pnpm test
pnpm probe
pnpm smoke
```

`pnpm smoke` runs one inexpensive headless `grok -p` turn with the cached Grok Build login and the first-party model `grok-4.7`. It writes redacted JSON under `evidence/`. Do not commit raw credentials.
