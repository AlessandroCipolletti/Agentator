# ADR: polling versus sockets

Status: accepted for later product work.  
Date: 2026-12-25

## Decision

Use HTTPS REST with short bounded polling and incremental change cursors. Do not require a permanent socket service, Redis, or a message broker.

The Mac worker initiates outbound connections only. Shared hosting can run ordinary HTTP polling.

## Consequences

Later steps implement poll intervals around 2–3 seconds while active, with idle backoff. Step 04 only records the decision.
