# ADR: Grok-only adapter boundary

Status: accepted for Step 04.  
Date: 2026-12-25

## Decision

The first product implementation uses Grok Build only. The signed-off transport is ACP stdio from Step 03.

`apps/worker/src/provider` is the adapter boundary. It may later host another provider, but Step 04 does not implement OpenAI, Anthropic, Google, or unrelated model routing. The Step 04 worker CLI does not call Grok.

## Consequences

Later adapter work must keep questions, permissions, and plan review as distinct native controls. Fixture adapters remain test-only.
