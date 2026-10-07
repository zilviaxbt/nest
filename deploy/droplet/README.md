# Droplet deploy kit (nestapp.trade)

Everything the DigitalOcean droplet needs to receive frontend deploys from
GitHub Actions. Owned jointly: the workflows and build-config files are the
repo's; the droplet-side script and runtime `.env.local` files are Jolric's
to install and adjust.

**Two kinds of config, never mixed** (the rename that made this legible:
`*.build.env` → `*.build.config`, 2026-08-26 — the old names matched
`.gitignore`'s `*.env` rule, so Actions cloned a repo without them and the
first staging deploy failed on a missing file):

- `staging.build.config` / `production.build.config` — **committed**,
  PUBLIC-ONLY `NEXT_PUBLIC_*` values baked into the client bundle at build
  time in Actions. A secret here would ship inside shipped JavaScript.
- `env.*.example` → the droplet's `/var/lib/nest/*/shared/.env.local` —
  runtime secrets, never in git. Anything Actions itself needs (SSH key,
  host) lives in GitHub Secrets.

## The shape

- **Environments**: `prod` (nestapp.trade + alpha.nestapp.trade — alpha is
  the same process behind Cloudflare's login gate) on port **3000**, and
  `staging` (staging.nestapp.trade, edge-restricted) on port **3001**. Nginx
  maps hostnames to ports; Cloudflare Tunnel is the only ingress.
- **Builds happen in Actions**, never on the droplet. The artifact is the
  Next.js standalone bundle (`output: "standalone"`), so the droplet needs
  only Node 22 + PM2 — no `npm install` ever runs there.
- **Triggers**: merge to the `staging` branch deploys staging; pushing a
  `v*` tag deploys production. Production is deliberately tag-gated.

## One-time droplet setup

1. Install `deploy-nest-droplet.sh` as `~/deploy-nest-droplet.sh`, `chmod +x`.
2. `mkdir -p /var/lib/nest/{staging,prod}/{releases,shared,data}` (writable
   by the deploy user).
3. Create the runtime envs from the templates here:
   `env.staging.example` → `/var/lib/nest/staging/shared/.env.local`,
   `env.production.example` → `/var/lib/nest/prod/shared/.env.local`.
   These hold the secrets; they never live in git or in Actions.
4. Redis on the droplet (one instance; staging uses DB 1, prod DB 0).
5. Nginx: `staging.nestapp.trade` → 127.0.0.1:3001,
   `nestapp.trade` / `alpha.nestapp.trade` → 127.0.0.1:3000 (until real
   cutover, keep nestapp.trade on the coming-soon app). Add a `/api/*`
   cache-bypass rule in Cloudflare.
6. GitHub secrets (repo-level, or per `staging`/`production` environment):
   `DROPLET_HOST`, `DROPLET_SSH_USER`, `DROPLET_SSH_KEY` (private key for a
   dedicated deploy keypair), `DROPLET_KNOWN_HOSTS` (output of
   `ssh-keyscan <host>`).

## Laws (from the main handoff — do not relitigate here)

- `NEXT_PUBLIC_PREMIUM_BYPASS` never exists on this droplet, in any file.
- Staging/alpha are never search-indexable (middleware sends `X-Robots-Tag`
  via `NEST_NOINDEX` on staging and a host check for `alpha.`).
- One backend serves every environment: `NEST_API_URL` points at box B over
  the WireGuard peer (the peer is the cutover prerequisite). Staging shares
  the indexer/Postgres read-only; its Redis DB and `data/` are its own.
- Prod cutover also migrates Redis contents and `data/` from the box, and
  requires `NEST_API_TOKEN`/`API_AUTH_TOKEN` to be set (app first, then
  backend).

## Swap region block (Robinhood Stock Tokens)

Swaps with a Robinhood Stock Token on either side are refused with HTTP 451
when the requester's country is restricted **or unknown**. The app learns the
country from ONE header, written by ONE Cloudflare rule and bound to a shared
secret. Nothing else is trusted: not `CF-IPCountry` (Cloudflare documents no
overwrite of a client-sent copy), not `X-Forwarded-For`, not
`TRUST_PROXY_HEADERS`. Every broken piece fails CLOSED for Stock Tokens only;
all other swaps keep working.

### The Cloudflare rule (owner, on the `nestapp.trade` zone)

1. Generate the secret on a trusted machine (48 base64url characters):
   `openssl rand -base64 36 | tr '+/' '-_' | tr -d '='`. Never paste it into
   chat, git or tickets; hand it to Jolric through the secure side channel.
2. Rules → Overview → Create rule → **Request Header Transform Rule** (older
   UI: Rules → Transform Rules → Modify Request Header → Create rule).
   - Name: `nest-edge-geo — swap region block depends on this; do not edit or delete`
   - Custom filter expression:
     `(http.host in {"nestapp.trade" "www.nestapp.trade" "alpha.nestapp.trade" "staging.nestapp.trade"} and starts_with(http.request.uri.path, "/api/swap/"))`
   - Modify request header → **Set dynamic** → header `x-nest-edge-geo` →
     value `concat("v1|", ip.src.country, "|", "[INSERT_EDGE_SECRET_HERE]")` →
     Deploy.
   - No LATER request-header rule may touch `x-nest-edge-geo` (later rules
     overwrite earlier ones).
   - If the dashboard rejects `concat` in a header value, stop and report
     back. Do not improvise a variant; the fallback needs a code change.
3. Confirm the `/api/*` cache bypass (setup step 5): no Cache Everything or
   Edge TTL rule may match `/api/*`.

"Set dynamic" overwrites any `x-nest-edge-geo` a client sends, and the value
holds the edge's own geolocation of the connecting IP. A request that reaches
the app any other way (localhost, a WireGuard peer, box B's `nest-web`, a
forged header) carries no valid secret and reads as an unknown country.

### Droplet env (Jolric)

`SWAP_EDGE_GEO_SECRET=[INSERT_EDGE_SECRET_HERE]` (the rule's value) in BOTH
`/var/lib/nest/prod/shared/.env.local` and `/var/lib/nest/staging/shared/.env.local`
(one zone rule serves both), then `pm2 restart nest-prod --update-env` and
`pm2 restart nest-staging --update-env`. Leave
`SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES` unset unless the owner rules to add
a jurisdiction (it only ever adds to the code default; removing one is a code
change).
`SWAP_DEV_COUNTRY` must never exist on this host. Old code ignores these
variables, so the env can go in before the release.

### Deploy order

1. Cloudflare rule. 2. Droplet env, then restart. 3. Merge to `staging` (Actions
deploys staging). 4. Staging checks (docs/nest-swap-testing.md). 5. Tag `v*`.
6. Production checks. If the code lands before steps 1-2, Stock Token swaps
are refused for everyone until they are done; nothing else is affected.

### Log lines to check (`pm2 logs nest-<env> --lines 200`)

- `region.config` once per process (on the first swap request after each
  restart, since the config is read lazily): `edgeGeoConfigured: true`,
  `valid: true` and the 22 restricted codes.
- `region.config_invalid {problems, effect}` (an error, once per process, then
  `region.edge_geo_unverified {reason: "config_invalid"}` at most every 10
  minutes) means a region variable is invalid: each problem names the variable
  and the rule, never a secret or a country value. The block has failed CLOSED
  for Stock Tokens: every Stock Token swap is refused in every country until
  the value is fixed and the process restarted; every other swap keeps working.
  A malformed `SWAP_STOCK_TOKENS_EXTRA` entry still blocks every token address
  that can be read out of it (on chains 1 and 4663, named in the problem). Only
  the named addresses are known to be blocked: the problem says any other
  listing in that entry (or, with no readable address, its token) is NOT
  blocked, and the `effect` then names that exception. Such tokens stay
  tradable everywhere until the entry is fixed.
- `region.refused` for each refusal: `ts`, `country` (or `unknown`) with its
  `countryReason`, the tokens, the route. Never an IP.
- `region.edge_geo_unverified {reason}` (production, at most once per reason
  per 10 minutes) means the edge contract is broken on this deployment:
  `missing` (rule deleted or bypassed), `bad_secret` (rotation half-done or a
  forged header), `malformed`, `no_secret` (env unset). Expect zero of these
  in normal operation.
- `region.edge_geo_unconfigured` (once per process, on the first swap request)
  means `SWAP_EDGE_GEO_SECRET` is unset.
- `stock_token.unlisted {chainId, address, symbol}` means an issuer token the
  registry does not list yet was blocked by its codehash: regenerate the
  registry (`node scripts/stock-tokens/generate.mjs`) and open a PR.

### Rotating the secret (zero refusals)

1. `SWAP_EDGE_GEO_SECRET=[INSERT_OLD_SECRET],[INSERT_NEW_SECRET]` in both envs, restart.
2. Change the rule's literal to the new secret.
3. `SWAP_EDGE_GEO_SECRET=[INSERT_NEW_SECRET]` in both envs, restart.

A rotation left half-done fails closed and shows as `bad_secret` warnings.

### Same-day listing without a deploy

`SWAP_STOCK_TOKENS_EXTRA=4663:[INSERT_TOKEN_ADDRESS]:TICKER` in the env, then
restart. Remove it once the registry carries the token.

### Rollback

The release rollback below is enough: the rule and the env var can stay,
because older code ignores them, and the registry rolls back with the code.

## Rollback

Re-point the `current` symlink at the previous directory under
`releases/` and `pm2 restart nest-<env>`.
