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

## Rollback

Re-point the `current` symlink at the previous directory under
`releases/` and `pm2 restart nest-<env>`.
