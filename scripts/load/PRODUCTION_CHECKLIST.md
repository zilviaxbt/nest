# Production hardening checklist

Use before a public launch. Assumes self-hosted Next.js + Nest backend + Redis.

## Infra

- [ ] `docker compose up -d` (Postgres + Redis) or managed equivalents
- [ ] Web `.env`: `REDIS_URL` set and reachable from every Next instance
- [ ] Backend `.env`: `API_RATE_LIMIT_RPM` ≥ 120 (not `0`)
- [ ] `NEXT_PUBLIC_APP_URL` matches the public origin
- [ ] Nest Ops ingest reachable (`NEST_OPS_INGEST_URL` / token if remote)

## Security

- [ ] Chat posts require wallet signature (smoke: unsigned POST → 401)
- [ ] Swap quote/execute works across **two** Next workers (Redis quote store)
- [ ] CSP report-only logs reviewed; flip to enforce when clean
- [ ] Image remotePatterns cover only needed CDNs
- [ ] No secrets in client bundles (`UNISWAP_API_KEY`, `NEST_API_URL` stay server-only)

## Load

- [ ] `npm run load:smoke` against staging with Redis up
- [ ] Rate-limit events appear in Nest Ops Traffic (`kind=rate_limited`)
- [ ] p95 cheap reads within budget; write storms return 429 not 5xx

## Ops runbook

- [ ] How to raise limits temporarily (bucket constants / Redis flush)
- [ ] Redis failover: writes fail-closed; reads fail-open to memory
- [ ] Restart Next after changing `REDIS_URL`
