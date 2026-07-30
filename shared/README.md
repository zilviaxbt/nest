# shared

Cross-cutting types and constants shared between the Nest **backend** and
**frontend**. Keeping the wire contract in one place prevents drift between the
API producer (backend) and consumer (frontend).

> Stage 1 status: this package holds the canonical DTO shapes only. The backend
> currently defines its own copies under `backend/src/types` to stay fully
> self-contained; once the REST/WebSocket API is built, both apps will import
> from here instead.

## Contents

- `types/events.ts` — the `DecodedEvent` wire shape emitted by the indexer.
