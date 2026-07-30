# shared

Cross-cutting types and constants shared between the Nest **backend** and
**frontend**. Keeping the wire contract in one place prevents drift between the
API producer (backend) and consumer (frontend).

> **Status: aspirational, and currently unused by anything.** The convergence
> below never happened, so read this directory as an intention rather than a
> contract.
>
> The original plan was: this package holds the canonical DTO shapes, the backend
> keeps its own copies under `backend/src/types` to stay self-contained, and once
> the REST API exists both apps import from here. The REST API has existed for
> months and neither side imports from here — `grep -rn "shared/types"` across
> `app/`, `lib/`, `components/`, `blockchain/`, `swap/` and `backend/src` returns
> nothing.
>
> The two definitions have therefore already drifted: `types/events.ts` is 26
> lines, `backend/src/types/events.ts` is 42. The backend's copy is the one that
> actually describes what the indexer emits, so treat **that** as authoritative
> and this as stale.
>
> Two honest ways forward, neither done: make the backend import from here (needs
> its `tsconfig` to reach outside its package root, since it is a separate npm
> package), or delete this directory and accept `backend/src/types` as the single
> home. What should not continue is a "canonical" contract nothing reads.

## Contents

- `types/events.ts` — the `DecodedEvent` wire shape emitted by the indexer.
