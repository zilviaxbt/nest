# AURORA — Nest UI Evolution Program

> **Revert guarantee:** the pre-redesign platform is frozen at master commit `469a5c9`
> ("Checkpoint: the Nest Terminal era, complete"). All Aurora work lives on `redesign/aurora`.
> Revert = `git checkout master`. Adopt = merge.

## Design direction — how it was chosen
Four complete platform visions were drafted in parallel (each studying the live codebase), scored by four independent judges (design critic, daily-dexscreener power user, lead frontend engineer, consumer-fintech brand strategist), then synthesized with grafts from the losers.

**Final ranking:** OPEN OUTCRY (160) · OBSIDIAN LEDGER (151) · AVIARY (145) · AERIE OS (Nest OS 1.0 (108) · AERIE OS (Nest OS 1.0) (34)

### Judge verdicts (summaries)
**Judge 1 — winner: OPEN OUTCRY.** Judged on coherence, typographic quality, 45-route survival, and escaping both SaaS-template and crypto-casino gravity, Open Outcry wins because it is the only direction whose distinctiveness is structural rather than applied. Obsidian Ledger executes the Bloomberg genre flawlessly but its identity lives in four bolted-on signature moments atop an admittedly generic graphite body; Aviary buys mass appeal by adopting the consumer-fintech template and forks its own grammar in a way that will drift across 45 routes; Aerie OS has the purest concept but over-mechanizes the typography and forfeits t…
**Judge 2 — winner: OPEN OUTCRY.** Judged as someone who keeps dexscreener open 10 hours a day, the deciding question is not 'which is prettiest' but 'which one costs me nothing daily and gives me information I can't get elsewhere.' Open Outcry wins both halves. Cost side: it is the only direction that is literally the existing codebase promoted — I verified the heat edge (inset 2px hover), .terminal-title, and trade-flash are already shipping in globals.css/PairTable, so its component grammar carries zero style tax and near-zero migration risk (purely additive :root tokens, old classes keep working). Density isn't a mode bolte…
**Judge 3 — winner: OPEN OUTCRY.** Judged as the lead frontend engineer who must deliver this with agents on 45 routes, OPEN OUTCRY wins on every axis I was asked to weight. (1) Migration risk: it is the only purely additive direction — new market tokens live in :root with var() fallbacks so all 16 existing theme blocks work with zero edits (verified: --positive/--negative/--gold aliases already exist in every block), versus OBSIDIAN's full token re-vocabulary across 62+ files, AVIARY's light-theme contrast audit plus global radius flip, and AERIE's state-architecture lift. (2) Token cleanliness: the chrome-voice/market-voice s…
**Judge 4 — winner: AVIARY.** The brief is a consumer fintech launching to MILLIONS, competing up-market against Coinbase/Robinhood as much as down-market against dexscreener — and only AVIARY is architected around that asymmetry. The other three are variations on 'the terminal, perfected': Obsidian Ledger perfects its gravity, Aerie OS perfects its metaphor, Open Outcry perfects its energy. All three would delight the existing user and leave the next ten million cold, because all three are dark, dense-by-default, and emotionally pitched at people who already know what a liquidity pool is. AVIARY is the only direction with…

---

# OPEN OUTCRY — Aurora 1.0 ("the pit is loud, the desk is calm")

Nest is a real trading floor. The MARKET is allowed to be loud — token avatars, momentum heat, ranked leaderboards, a tape where big trades are physically bigger — while the CHROME stays disciplined terminal steel: flat 4px panels, hairline borders, mono micro-labels, zero ambient glow. Every pixel of excitement is emitted by data, never by decoration; the platform's only emphasis gesture is the machined 2px heat edge already shipping in the screener (globals.css:586). The direction is the pre-alpha's own best instincts promoted to production: purely additive tokens over the intact HSL var-block system, the liked Command Deck landing evolved in four surgical moves, and every current keyframe either promoted to law or deleted. Three judge criticisms are resolved by decision, not debate: (1) dense data moves to SOLID surfaces — translucency-over-grid is confined to the Desk and the landing (Obsidian graft); (2) mass-market reach is closed by Daybreak, a genuine seed-generated light theme with system-auto pairing (Aviary graft); (3) the whole color system is rebuilt on SEED-BASED THEMING per the owner's hard requirement — every theme is authorable from ~5 colors by a human or an AI with zero design judgment, derived mechanically in OKLab at authoring time by scripts/generate-theme.mjs, so the runtime bare-HSL + hsl(var(--x)/alpha) contract survives byte-for-byte. Square machine, round assets: eggs in a nest. The loud/calm axis classifies every present and future route, which is why this system survives 46 of them.

## Token constitution (seed-based theming)
══ TOKEN CONSTITUTION: SEED-BASED THEMING ══
The owner requirement is the foundation, not a bolt-on. A theme = a seed file; every token derives mechanically. Hand-editing a [data-theme] block becomes a lint error.

── 1. THE SEED SET (themes/seeds/<id>.json) ──
{
  "id": "midnight-amber", "label": "Midnight Amber",
  "seeds": {
    "bg":    "225 30% 5%",   // REQUIRED — the canvas. Hex or bare "H S% L%".
    "brand": "45 96% 50%",   // REQUIRED — primary: CTAs, focus, Nest's voice.
    "fg":    "210 20% 92%",  // REQUIRED — body ink.
    "accent": null,           // OPTIONAL — 2nd hue: graph edges, optionally focus ring.
    "tint":   null            // OPTIONAL — "H S% L%" hue surfaces lean toward when lifting (hover pull).
  },
  "options": {
    "brandInk": "auto",          // "auto" | "dark" | "light" — ink on brand fills
    "focus": "brand",            // "brand" | "accent" — which seed drives --ring
    "tintScope": "hover"         // "hover" | "hover+lines" — tint reaches accent only, or accent+border+input
  },
  "overrides": {},                // escape hatch: any token, ΔE-gated (see fidelity rule)
  "pair": null                    // optional sibling id for prefers-color-scheme auto (daybreak ⇄ midnight-amber)
}

── 2. DERIVATION ALGORITHM (every token, exact ratios) ──
All mixing is perceptual: mix(a,b,p) = color-mix(in oklab, a, b p%), computed by the generator (Ottosson sRGB⇄OKLab/OKLCh matrices embedded, zero npm deps), then re-encoded to bare HSL triples. "Nudge" = ±0.5% OK-L steps, max 12, then −5% OKLCh-chroma steps, max 4, then FAIL with a named violation and the minimal seed fix.

DARK POLARITY (OK-L(bg) < 0.5) — surfaces climb from bg toward fg (light comes from lightness, never shadow):
  --background        = bg
  --sidebar           = mix(bg, fg, 1.5%)
  --card              = mix(bg, fg, 3%)
  --popover           = mix(bg, fg, 5.5%)          // L2 truly sits above L1 now (today popover==card; this is the one sanctioned visual delta)
  --muted             = mix(bg, fg, 6.5%)
  --input             = mix(bg, fg, 8%)
  --secondary         = mix(bg, fg, 9%)
  --accent (hover)    = tint ? mix( mix(bg,fg,9%), tint, 22% ) : mix(bg, fg, 9%)   // OK-chroma clamped ≤ 0.05 — tint can never neon a hover
  --border            = tintScope="hover+lines" ? mix( mix(bg,fg,12%), tint, 25% ) : mix(bg, fg, 12%)
  --foreground, --card-foreground, --popover-foreground, --secondary-foreground, --accent-foreground = fg
  --muted-foreground  = mix(bg, fg, 62%), L-nudged UP until ≥ 4.6:1 on BOTH --card and --popover (fixes the current 50%-L borderline failure)
  --primary           = brand
  --primary-foreground= mix(brand, #000, 86%) if it clears 4.5:1 on brand, else mix(brand, #fff, 90%); options.brandInk pins (house preference: dark ink on fills)
  --ring              = (options.focus="accent" && accent) ? accent : brand
  --gold              = hueDist(brand, 45°) ≤ 35° ? brand : "42 90% 55%" L-nudged to ≥ 3:1 on card (large-text register only)
  --graph-edge        = accent ? accent with S×0.8, L clamped 42–55 : mix(bg, fg, 46%)

LIGHT POLARITY (OK-L(bg) ≥ 0.5) — the ladder inverts; this branch is what makes Daybreak a one-seed ship:
  --card = mix(bg, #fff, 60%) (pure #fff if OK-L(bg) ≥ 0.95) · --popover = #fff · --sidebar = mix(bg, fg, 3%) · --muted = mix(bg, fg, 4%) · --input = mix(bg, fg, 4%) · --secondary = mix(bg, fg, 7%) · --accent = tint composition on the 7% base · --border = mix(bg, fg, 14%) · --muted-foreground = mix(bg, fg, 64%), L-nudged DOWN to ≥ 4.6:1 on card · plus --shadow-color = fg at OK-L 0.25 (light themes may cast; dark themes never get this token) · market values auto-darken (below).

MARKET TIER (the market's voice — fixed semantic hues, seed-adaptive lightness):
  Base values (every theme): --positive = 152 72% 46% · --negative = 356 84% 58% · --heat = 22 92% 54% (ember: "hot" ≠ "primary") · --spark = brand.
  COLLISION GUARDS (automatic, deterministic): if circularHueDist(brand,152) < 30° → positive hue slides to 165 (teal-green); if circularHueDist(brand,356) < 40° → negative hue slides to 8 (orange-red); if circularHueDist(brand,22) < 20° → heat slides to 32. Proof the guards encode existing house judgment: Outrun (brand 326 pink, dist 30) auto-yields negative 8° — exactly the hand-tuned "destructive: 8 90% 58%" shipping today. Phosphor deliberately PINS positive=120 90% 50% via override (green IS its identity; the pin is a documented decision, not a guard failure).
  LIGHT POLARITY market: --positive = 152 65% 33%, --negative = 4 74% 44% (Aviary's verbatim values — 4.5:1 as text on white).
  Text-tier: --positive-text = positive L-raised (dark) / L-lowered (light) until ≥ 4.5:1 on --card; --negative-text same. Midnight Amber emits: positive-text 152 60% 55%, negative-text 358 88% 66%.
  UI-state tier stays SEPARATE: --success = 142 71% 45% and --destructive (negative family, own token) are for toasts/errors/confirmations — components must never conflate market color with UI-state color.
  --token-accent: per-token identity, defaults to var(--primary); set INLINE via style={{"--token-accent": "H S% L%"}} from tokenAvatarHue(symbol) (lib/format — verified shipping), clamped S ≤ 70, L 45–62 by a new tokenAccentTriple() helper. DECISION (resolves the canvas-constraint risk): v1 uses ONLY the deterministic symbol-hash hue — no logo pixel averaging, no canvas dependency; logo-derived extraction is explicitly deferred.
  Chart series: --chart-1 = var(--primary) · --chart-2 = var(--graph-edge) · --chart-3 = 199 80% 55% · --chart-4 = 280 65% 62% · --chart-5 = 35 90% 55% · --chart-6 = 330 75% 60%. Generator rotates any fixed slot within 24° of brand by +40° and normalizes L to 48–62.

── 3. RUNTIME COMPATIBILITY (recommended approach: AUTHORING-TIME derivation) ──
Derivation happens ONLY in the generator; the emitted CSS is bare "H S% L%" triples, identical in kind to today's. Rationale: (a) runtime color-mix() yields an opaque color value that CANNOT be decomposed back into the bare triple that hsl(var(--x) / alpha) and Tailwind's `/ <alpha-value>` interpolation require; (b) the SSR no-flash themeInitScript (app/layout.tsx:55) and [data-theme] switching stay byte-identical; (c) contrast validation must gate authoring anyway; (d) zero runtime cost, zero browser-support risk. The runtime contract — bare triples, alpha composition, var-block theming — is frozen and CI-enforced.

── 4. GENERATOR SPEC: scripts/generate-theme.mjs ──
Node ≥ 18 ESM, zero dependencies (embedded OKLab/OKLCh conversion + WCAG relative-luminance contrast, ~120 lines of math).
CLI: `node scripts/generate-theme.mjs --seed themes/seeds/<id>.json` (one theme) · `--all` (every seed) · `--check` (CI mode: regenerate in-memory, diff against globals.css, validate; exit 1 on drift or violation — wired into CI as `npm run themes:check`) · `--print` (stdout only) · `--report` (contrast matrix).
PIPELINE: parse seeds (hex or triple) → detect polarity → derive per the tables above → apply collision guards → contrast-validation loop with auto-nudge → apply overrides (each override line must carry a `// reason:` comment; generator warns if an override is within ΔEok 0.02 of the formula value, i.e. unnecessary) → emit.
VALIDATIONS (fail = exit 1 unless marked warn):
  1. fg on bg ≥ 7:1 (warn below 12:1)
  2. fg on card, popover, secondary ≥ 7:1
  3. muted-foreground on card ≥ 4.6:1 (floor 4.5 + margin for 11px table text)
  4. primary-foreground on primary ≥ 4.5:1
  5. positive-text AND negative-text ≥ 4.5:1 on both card and bg
  6. circularHueDist(positive, negative) ≥ 90°
  7. primary vs bg ≥ 3:1 and ring vs bg ≥ 3:1 (WCAG 1.4.11 non-text)
  8. border vs bg OK-ΔL within [0.02, 0.16] (visible hairline, never harsh)
  9. deuteranopia pass (Brettel simulation of positive-text vs negative-text): require OK-L delta ≥ 0.06 — WARN level, because direction is always double-encoded by sign (house law)
OUTPUTS: (1) the complete [data-theme="<id>"] block in canonical token order with header `/* GENERATED from themes/seeds/<id>.json — do not hand-edit. Regenerate: npm run themes */`, written idempotently between `/* @theme:<id>:begin */ … /* @theme:<id>:end */` markers in app/globals.css (the :root+default-theme block shares the mechanism); (2) upserted registration in lib/themes.ts THEMES (by id: label, description from seed, swatch = {bg: hex(bg), accent: hex(brand)}), plus `pair` metadata for system-auto; (3) validation summary to stdout.

── 5. SEEDS: DEFAULT + ALL EXISTING THEMES ──
COUNT RESOLUTION (by decision): the brief says 8; the registry (lib/themes.ts) holds 15. ALL 15 migrate to seeds — nothing a user selected ever breaks. The switcher is curated into two shelves: CORE (Midnight Amber, Golden Night, Blue Dream, Phosphor, Kingfisher, Outrun, Vault, Obsidian — the 8 with distinct personalities) and FLIGHT DECK (Midnight Emerald, Neon Orchid, Hood Nest, Fresh Soil, Robin Nest, Falcon). "Test 1" is retired from the switcher (id kept as a working alias so persisted localStorage never 404s). Daybreak joins CORE when it ships (Wave 6).
Seed table (bg · brand · fg · accent · tint · notes):
  midnight-amber (DEFAULT): 225 30% 5% · 45 96% 50% · 210 20% 92% · — · — · pure seed. Emitted market block: positive 152 72% 46%, positive-text 152 60% 55%, negative 356 84% 58%, negative-text 358 88% 66%, heat 22 92% 54%, spark 45 96% 50%.
  midnight-emerald: 225 30% 5% · 70 95% 48% · 210 20% 92% · — · — · pure seed
  neon-orchid: 265 40% 6% · 300 84% 62% · 280 18% 93% · — · — · options.brandInk="light" (fidelity to its light ink)
  hood-nest: 250 34% 7% · 88 90% 55% · 250 14% 93% · — · — · pure seed
  hood-nest-2 "Fresh Soil": 36 20% 5% · 66 72% 54% · 44 24% 88% · — · — · pure seed
  verdant "Robin Nest": 150 12% 2.5% · 96 82% 50% · 130 8% 90% · — · — · pure seed
  golden-night: 0 0% 4% · 43 88% 52% · 45 8% 92% · — · — · pure seed
  modern-tech "Blue Dream": 223 22% 6% · 186 100% 50% · 220 13% 91% · accent 250 100% 66% (graph-edge role; focus stays "brand") · — · pure seed + accent
  phosphor: 120 25% 2% · 120 100% 55% · 120 85% 62% · — · — · overrides: positive PINNED 120 90% 50% (identity), border 120 30% 11% (hot hairlines) — the fg-is-green trick derives free (bg→fg mix stays green)
  test-1 (RETIRED from switcher): 213 29% 6% · 172 66% 50% · 212 43% 93% · accent 234 89% 74% · — · override gold 38 92% 50%
  kingfisher: 201 45% 5.5% · 24 94% 55% · 40 18% 91% · accent 187 92% 48% (options.focus="accent") · tint 192 48% 30% (tintScope="hover+lines") · override gold 42 95% 55%
  outrun: 260 38% 6.5% · 326 97% 60% · 268 22% 93% · accent 188 95% 55% (focus="accent") · tint 282 32% 30% · override gold 45 100% 58%; negative guard auto-fires → 8° ✓ matches today's hand value
  vault: 168 32% 4.5% · 43 90% 54% · 42 28% 90% · — · tint 158 26% 30% · overrides: positive 150 85% 40% (mint), negative 356 68% 52% (oxblood — taste, documented)
  falcon: 30 10% 5% · 205 92% 55% · 36 16% 90% · — · tint 213 18% 30% · overrides: gold 28 85% 55% (copper), graph-edge 205 55% 48%
  obsidian: 0 0% 3.5% · 0 0% 93% · 0 0% 93% · — · — · pure seed — the zero-hue proof: ALL on-screen color is market-emitted
  daybreak (NEW, Wave 6): 40 33% 97% · 38 94% 48% · 28 16% 13% · — · — · pair="midnight-amber"; light polarity auto-emits darkened market values
FIDELITY RULE: after regeneration, any derived token drifting ΔEok > 0.045 from today's hand-tuned value gets an explicit override line in its seed file (expected < 10% of tokens; kingfisher's cool-hued muted-foreground is the known case). Acceptance = screenshot diff across 6 key routes × 4 themes with no perceptible chrome change except the sanctioned popover lift.

── 6. MIGRATION MAP FROM CURRENT TOKENS (purely additive — zero component breakage) ──
UNCHANGED names & semantics (now generator-emitted): --background, --foreground, --card, --card-foreground, --popover, --popover-foreground, --primary, --primary-foreground, --secondary, --secondary-foreground, --muted, --muted-foreground, --accent, --accent-foreground, --destructive, --success, --border, --input, --ring, --sidebar, --gold, --graph-edge, --radius.
PROMOTED: --positive/--negative graduate from aliases-of-success/destructive to first-class market values (independent HSL). Every existing consumer keeps rendering.
NEW: --positive-text, --negative-text, --heat, --spark, --token-accent, --chart-1…6, --shadow-color (light polarity only).
:root ADDITIVE FALLBACKS (hand-written or third-party theme blocks inherit everything free — var() resolves at computed-value time, so a theme's --positive override flows through automatically): --up: var(--positive); --down: var(--negative); --up-text: var(--positive-text, var(--positive)); --down-text: var(--negative-text, var(--negative)); --token-accent: var(--primary).
UTILITIES: .text-positive/.text-negative (globals.css:617-618, single file) re-point to the -text variants; add .text-up/.text-down/.num.
tailwind.config.ts additions: colors up/down/"up-text"/"down-text"/heat/spark/gold/positive/negative/"chart-1"…"chart-6" all registered `hsl(var(--x) / <alpha-value>)`; fontFamily.display; nothing removed.
ENFORCEMENT (Obsidian's lint graft, Open Outcry form): CI greps fail the build on (a) hand edits inside @theme markers, (b) new raw `hsl(NNN` literals or hex colors in components/** (the tokenAvatarHue inline style is the allowlisted exception), (c) new `animate-pulse` on numeric content, (d) box-shadow outside the sanctioned set (L3 shadow, heat edge, landing-cta-primary), (e) `uppercase` inside button variants.

## Typography
THREE VOICES, all free fonts, loaded via next/font.
1) SATOSHI (existing local files app/fonts/Satoshi-{Regular,Medium,Bold}.woff2; keep the current 600/700→Bold mapping in app/layout.tsx) — the UI sans: labels, body, buttons, nav, prose. Nest's voice.
2) GEIST MONO (existing next/font/google, --font-geist-mono) — the DATA voice: every number that can change at runtime, addresses, hashes, timestamps, micro-labels. `font-feature-settings: "tnum"` stays on body; add utility `.num { @apply font-mono tabular-nums }` and enforce in review: a live number outside .num/font-mono is a defect.
3) CLASH DISPLAY (NEW — Fontshare, free commercial license, next/font/local): app/fonts/ClashDisplay-Medium.woff2 (500) + ClashDisplay-Semibold.woff2 (600), `variable: "--font-clash"`, display: "swap", preload: false. tailwind fontFamily.display = ["var(--font-clash)","var(--font-satoshi)","ui-sans-serif"]. The pit-board voice — SHOUTED things only.
CLASH LEASH (resolves the hype-poster risk BY MECHANISM): the ONLY sanctioned access is the `font-display` utility; permitted surfaces are enumerated — leaderboard ranks (The Roost), landing hero headline, page-masthead featured numbers (portfolio total; pair-page price uses mono, see below), empty-state headlines. Never below 20px, never in tables, never in chrome. CI grep: `font-display` outside the allowlisted files fails review. Pre-declared fallback if it fights the terminal voice in QA: Satoshi 700, one-line tailwind change.
SCALE (px → Tailwind): 10 micro-label (mono, uppercase, tracking-[0.1em] — the existing .terminal-title verbatim; it is the brand and does not change) · 11 dense-table cell (mono for numerics) · 12 table cell / secondary UI · 13 body + buttons + inputs (form controls RISE from today's mixed 11/12 — density lives in tables, not tap targets) · 14 emphasized body · 16 section heading (Satoshi 600) · 20 page title (Satoshi 600) · 24/32 featured stat (Clash 500; digits go Geist Mono when live) · 44 masthead price (Geist Mono 500 — live numbers stay mono even huge: tnum + fixed decimals, zero reflow) · 64 landing hero (Clash 600, tracking-tight). Line-heights: 1.15 display, 1.35 UI, 1.5 prose.
LAWS: mono = anything the market says; sans = anything Nest says; display = anything shouted. Uppercase is FORBIDDEN on buttons — the micro-label voice belongs to furniture, not actions (Obsidian graft). Numeric formatting is typography: right-align every numeric column, fixed decimal places per column so digits never jitter, true minus U+2212, deltas per the dataViz formatter. Address/hash truncation is always mono with middle-ellipsis (0x1234…abcd).

## Shape & elevation
RADII — the flat scale IS the chrome identity and does not move: --radius stays 0.25rem; the tailwind.config.ts overrides stay exactly as shipped (lg=4px, md=2px, sm=0/sharp, xl=6px, 2xl=8px, 3xl=10px — everything flattens). ONE exception class, "market objects": token avatars, egg-dot rank/status markers, chain badges, and the per-token identity chip are rounded-full. Square machine, round assets — eggs in a nest. The mobile Swap tab CTA is the single round BUTTON in the system.
BORDERS — 1px hsl(var(--border)) hairlines everywhere. Interactive borders SHARPEN on hover (border-border → border-foreground/25), never thicken — zero layout shift. Focus is ring, not border-fatten.
SURFACE OPACITY (DECISION D1, resolves the judges' one trader-credibility criticism — Obsidian graft): dense data sits on SOLID ground. Tables are ALWAYS opaque bg-card (thead already is). Route-scoped panel rule via a data attribute on each route group's layout wrapper: `[data-surface="solid"] .terminal-panel { background: hsl(var(--card)) }`. MARKETS + INTEL data routes (screener, pairs, launches, trending, gainers-losers, explorer/*, live-feed, bridge-monitor, defi tables, pair/token detail) are data-surface="solid". The translucent bg-card/72-over-grid soul survives where it belongs: My Nest, Swap, watchlist, social, landing. The .app-backdrop grid and .terminal-panel class stay verbatim.
ELEVATION — light comes from lightness, not shadow. L0 backdrop (grid + radial primary/0.045 wash — existing, unchanged). L1 panels (card, 1px border; /72 translucent only on Desk surfaces). L2 popovers/dropdowns/tooltips (SOLID bg-popover — now genuinely one derivation step above card via the generator — + 1px border). L3 modals/command-palette/maximized-widget (popover bg, 1px border, the system's ONLY drop shadow: shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)]; backdrop bg-black/60 backdrop-blur-sm — the one sanctioned blur). Light themes may additionally use --shadow-color at L2 (generator-emitted; dark themes never cast).
THE ONE GLOW — the heat edge: `box-shadow: inset 2px 0 0 hsl(var(--X))`, X ∈ {primary (hover/active/selection), positive/negative (market state), token-accent (identity), destructive (errors)}. Verified shipping at globals.css:586; promoted to the platform's ENTIRE emphasis vocabulary: table row hover, active nav item, focused widget, winning swap route, ripping delta rows, toast severity, palette selection. A hard machined line — never a blur.
TINT ELEVATION — selected/hover states by alpha: hover bg-primary/[0.06] (existing screener value), selected bg-primary/[0.10], hard cap 0.12 on chrome. No other box-shadows exist outside: L3 shadow, heat edge, and landing-cta-primary (documented marketing-only exception).

## Navigation shell
SHELL — left sidebar + top header survives (correct for 46 routes and trader muscle-memory); the flat 18-item list restructures into mono-micro-labeled zones mirroring the mental model:
  MARKETS: Screener (/screener), New Pairs (/launches), Trending (/trending), Gainers & Losers (/gainers-losers), The Roost (/leaderboards, NEW)
  DESK: My Nest (/my-nest), Swap (/swap), Multi Charts (/multichart), Favorites (/watchlist), Nestfolio (/wallet), Alerts (/notifications, rebuilt)
  INTEL: Explorer (/explorer), Nest Maps (/nestmaps), Live Feed (/live-feed), Bridge Monitor (/bridge-monitor), Liquidity Pools (/defi), Social (/social)
  EARN (collapsible group at bottom): Staking, Airdrop, DEX Boost. Contact stays bottom-pinned.
SIDEBAR SPEC — w-52 (13rem) expanded / w-12 (3rem) rail; update SIDEBAR_WIDTH_EXPANDED/COLLAPSED consts + --app-sidebar-width; keep the nest_sidebar_pinned localStorage key and pin/hover-expand behavior (Sidebar.tsx). Items h-8, text-[12px] Satoshi 500, icons 16px stroke-[1.75] (existing inline SVG set); active = bg-primary/[0.08] + inset 2px heat edge on the LEFT + text-foreground (replaces bg-primary/15 + text-primary); hover = bg-primary/[0.06] text-foreground. Section labels are .terminal-title with an 8px top hairline rule; hidden in rail mode (tooltip carries the zone). Rail mode: icons + title tooltips.
HEADER — h-12 fixed. Left: bowl-mark + breadcrumb (mono micro-label, e.g. MARKETS / SCREENER). Center: the Command Palette trigger styled as a bordered input reading "/ Search pairs, wallets, txs…  ⌘K" (replaces SearchBox as the front door). Right cluster: three egg-dot health instruments (CHAIN / INDEXER / FEED — 6px rounded-full; filled primary = live, hollow border ring = degraded, hollow negative ring = down; tooltips; links to /status; NOTHING pulses — Wave 5), Alerts bell with mono count badge (never a dot), Favorites, Settings, Connect/Account (existing menu, restyled to grammar).
COMMAND PALETTE (Aerie prefix-grammar graft, wholesale) — L3 surface, max-w-xl, opens ⌘K or "/". Plain text = fuzzy across everything; `>` = actions/verbs ("swap HENS", "watch 0xab…", "theme phosphor", "density pit"); `#` = tokens/pairs (rows carry round avatar + live price + delta via the ladder); `@` = wallets; `/` = routes; pasted 0x… auto-resolves to tx/address/pair by shape. Sections headed by .terminal-title; selected row = bg-primary/[0.10] + heat edge; footer = kbd hints (mono 10px). FRESHNESS CONTRACT: token rows show data-age tick; an index older than 30s renders results with a "stale" mono chip — a ⌘K returning dead pairs erodes trust faster than no palette.
PAGE HEADER GRAMMAR — every route opens with the same 40px strip: mono breadcrumb left; page-scoped controls right (density toggle, timeframe segmented control); page title (20px Satoshi 600) below only when the page isn't a full-bleed table.
THE TAPE — full-bleed h-8 strip ABOVE the header on MARKETS surfaces only (evolved TrendingBanner; see signature spec in widget/dataviz sections); hidden on DESK; right end-cap chip carries platform telemetry (block height · gas · feed ms, mono 9px — feed ms turns text-destructive when stale). This resolves Aerie's status-bar idea WITHOUT a new chrome bar.
MOBILE (<lg) — sidebar dies; bottom tab bar h-14, 5 slots: Markets, Intel, Swap (center 44px rounded-full outline-voice CTA — border-primary/50 text-primary, the one round control), Desk, Search (opens palette as a full-screen sheet). Each tab's overflow routes live in a bottom sheet (rounded-t-lg, 36×4px grab handle). Tables force Dense; density toggle hidden. Tape hidden on mobile portrait.

## Component grammar
All primitives are Tailwind-utility recipes evolving the two existing primitives (components/ui/card.tsx, dialog.tsx) in place — no library swap. Global interaction laws: focus-visible:ring-2 ring-ring/50 ring-offset-2 ring-offset-background on every interactive element; minimum hit area 32×32 even in Pit density; "every control is real or absent" — no decorative buttons, no fake affordances (Aerie law, adopted verbatim as review rule #1).

BUTTONS — base: h-9 px-4 rounded text-[13px] font-semibold font-sans transition-colors duration-150 active:translate-y-px disabled:opacity-40 disabled:pointer-events-none. Variants:
  primary (OUTLINE VOICE — owner ruling 2026-08-07: "the color is the border and wording, not filled"): border border-btn/50 bg-transparent text-btn-ink hover:border-primary hover:bg-primary/10 hover:text-primary. REST vs APPROACH are separate tokens, and rest has two slots: --btn is the BORDER at rest, --btn-ink the LABEL at rest; both emit as var-references to primary in every theme (--btn-ink chains through --btn) unless a seed pins them (Satoshi 2 rests white labels inside orange borders; Satoshi 3 rests #808080 labels). A sub-AA rest label is a sanctioned, warning-logged owner choice precisely because hover/focus escalate to primary. Hover always names primary explicitly, never btn. The solid fill is retired from the action voice; because primary is now a LABEL color, the generator floors it at 4.5:1 AS TEXT on bg/card/popover (this is what deepened Daybreak's amber 38%→31% L). Floating actions that overlay content (chat FAB) take bg-card instead of bg-transparent — a floating control must occlude what it floats over. Selected-state chips share the idiom: border-primary/50 bg-primary/10 text-primary (SwapHeader's mode tabs are the reference). The paired-ink law (fills ALWAYS carry --primary-foreground, never white literals — Aviary graft) still governs every fill that remains: BUY/SELL, armed destructive, count badges, avatar circles, switch tracks.
  secondary: border border-border bg-secondary/50 hover:bg-secondary text-foreground
  ghost: text-muted-foreground hover:bg-muted/50 hover:text-foreground
  destructive (two-stage, Obsidian graft — for irreversible actions): rest = border border-destructive/40 text-destructive hover:bg-destructive/10; first click ARMS: bg-destructive text-white label "Confirm — 3s" with a 1px bottom countdown line (linear, information); unclicked 3s reverts. Solid red never rests.
  BUY: bg-[hsl(var(--positive))] text-[hsl(152_80%_8%)] · SELL: bg-[hsl(var(--negative))] text-[hsl(356_80%_8%)] — the only solid red/green in the system, reserved for order commitment (swap/trade tickets).
  Sizes: sm h-8 px-3 text-[12px] · lg h-11 px-6 text-[14px] (swap/landing CTAs). Loading: 14px border-[1.5px] spinner replaces the icon slot, label persists, width locked. Uppercase forbidden.
INPUTS — h-9 rounded border border-border bg-input px-3 text-[13px] placeholder:text-muted-foreground; numeric/address inputs font-mono; focus: border-primary/60 ring-1 ring-primary/30 (evolves .filter-input, no glow); error: border-destructive/60 + 11px mono message below, never a toast; suffix slot for MAX/unit chips (h-6 secondary chip). Swap amount inputs: text-left text-[24px] font-mono tabular-nums borderless inside their panel (the amount LEADS its panel, selector trails — see the 2026-08-07 ruling in the post-adoption log).
TABLES (crown jewels, spec'd from PairTable) — three densities via `<html data-density>`: comfortable row h-9 / dense h-8 / pit h-7, driven by a --row-h var so tables re-skin with zero component changes (mirrors the theme mechanism); persisted per-user; DECISION D5 (noise valve, pre-decided): the delta ladder's chip step renders only in comfortable — dense/pit collapse to a 3-step ladder (text color + heat edge only). Cells: numerics text-[12px]/[11px] font-mono tabular right-aligned, fixed decimals; names Satoshi. Sticky thead solid bg-card, headers .terminal-title, active sort shows an 8px ▲/▼ in primary. Row: border-b border-border/60, hover bg-primary/[0.06] + inset 2px heat edge (exactly today's), whole-row link with inset focus ring. Token cell: 20px rounded-full avatar + Satoshi 600 symbol + muted mono pair meta. Resort/data-update: SNAP — no row animation ever. Loading: numbers never skeleton — cells render a muted-foreground em-dash until real data lands (Obsidian graft); first data column pins left under overflow-x-auto.
DELTA CELLS (the 4-step intensity ladder): |Δ|<0.5% → text-muted-foreground with sign; 0.5–10% → text-[hsl(var(--positive-text))]/[negative-text]; 10–25% → + chip bg-[hsl(var(--positive)/0.12)] border border-[hsl(var(--positive)/0.25)]; >25% "ripping" → chip + inset 2px heat edge in the raw hue on the row. Sign character ALWAYS present (double encoding, colorblind-safe).
TABS — page-level: h-9 text-[13px] text-muted-foreground, active = text-foreground + 2px bottom bar in primary (the heat edge rotated); snap, no slide. Control-level segmented: container border border-border rounded p-0.5, segments h-7 px-3 text-[12px], active bg-secondary text-foreground.
CHIPS — h-6 px-2 rounded border border-border bg-card/60 text-[11px] font-mono; interactive: hover:border-foreground/25; delta chips per ladder; risk chips bg-[hsl(var(--heat)/0.12)] text-[hsl(var(--heat))]; removable get a 14px ghost ✕.
MODALS (dialog.tsx evolves) — L3: centered max-w-md rounded border border-border bg-popover + the single shadow; backdrop bg-black/60 backdrop-blur-sm; header h-12 border-b: Satoshi 600 title + mono micro context; footer right-aligned [ghost, primary]; enter opacity+scale 0.98→1 200ms nest-out, exit 120ms; Esc always closes; backdrop-click closes non-destructive only; <sm renders as bottom sheet rounded-t-lg with grab handle.
TOASTS — bottom-right stack (max 3, w-80), L2 surface, LEFT heat edge colored by kind (primary info / positive confirm / destructive error); line 1 mono micro-label ("SWAP CONFIRMED"), line 2 12px sans, mono timestamp; enter translateY(8px)+fade 200ms; auto-dismiss 6s with 1px bottom progress line (linear — information); hover pauses. Never used for validation errors.
EMPTY STATES (bowl-only-in-absence, Obsidian graft) — the bowl-mark appears ONLY here and in zero-result searches: 48px single-stroke bowl at text-border, one Clash 500 20px line ("Nothing roosting here yet"), 12px muted explanation, one secondary button. The brand mark is learned as "the shape you see before your nest is full"; decorative bowl use elsewhere is banned.
SKELETONS — static geometry-matched blocks rounded bg-muted/60 with a single 1.2s two-step opacity ease (0.5→0.8→0.5); NO shimmer sweep ever; tables skeleton exactly rowHeight×visibleRows so swap-in never jumps; reduced-motion: static 0.6.
KEYBOARD LAYER — "?" opens a shortcuts overlay (L3); J/K row focus in tables (focused row = bg-muted/60 + heat edge), Enter opens, W watchlists, S swaps focused pair; ⌘K palette everywhere.

## Widget chrome
WidgetFrame (components/mynest/WidgetFrame.tsx) evolves in place — same component, same grid contract.
FRAME: rounded-lg border border-border bg-card/72 (My Nest is a Desk surface — translucency-over-grid is the terminal soul and STAYS here). Maximized: solid bg-card + the L3 shadow + existing fixed-inset overlay, so it reads as a modal.
TITLE BAR: h-7 border-b px-2.5. Title stays the exact .terminal-title mono-10-uppercase. NEW right cluster, in order: (1) DATA-AGE TICK — mono text-[9px] text-muted-foreground showing the feed's age ("2s", "14s"), driven by re-render off the widget's last-payload timestamp; each widget declares a freshnessBudgetMs; past budget the tick reads "stale" in text-destructive. Nothing pulses — the counting tick IS the liveness proof. (2) Optional per-widget actions (existing pattern). (3) Maximize toggle (existing, 3.5px icons).
LEFT AFFORDANCE (arrange mode only): a 6-dot grip glyph (2×3 grid of 2px currentColor dots) at the title bar's left, cursor-grab; absent outside arrange mode — the locked board stays clean.
CONTEXT CHIP: a widget header may carry ONE inline identity chip (e.g. the chart widget's pair): 16px rounded-full avatar + mono symbol in text-[hsl(var(--token-accent))] — the only identity color permitted in chrome.
LIVE EMPHASIS: when content receives a tick (trade print, price cross, alert hit), the frame fires the spark flash ONCE — the existing animate-trade-flash keyframe retargeted from --primary to hsl(var(--spark)/0.25), 1.2s ease-out, never looping. Reduced-motion: a 2px heat-edge tick appears and clears with no transition.
ARRANGE MODE: the shipped outline system is kept verbatim — outline-2 primary/45 → primary/85 on hover, offset 3px; react-grid-placeholder primary/18 + 2px dashed primary/55; RGL transitions 200ms; the rgl-ghost orphan guards stay.
FOCUSED-PAIR BROADCAST (Aerie graft, Wave 6): exactly one widget holds focus (click or ⌘1–9); its frame carries the heat edge on the left border; the focused pair propagates via a DeskContext so sibling chart/trades/liquidity widgets follow. Depth means attention, never decoration.
EMPTY WIDGET: the bowl empty-state at 32px scale with an "Add source" secondary button.
WIDGET SKELETON: geometry-matched, em-dash rule applies to any numeric slots.

## Motion table
TOKENS — durations: 120ms exits/toggles · 200ms entrances & movement-hovers · 320ms drawers/sheets. Easings: nest-out cubic-bezier(0.16,1,0.3,1) for ALL entrances (already shipping as news-in); ease-out 150ms for color-only hovers; linear ONLY for information-bearing continuous motion. Distances: entrances ≤ 12px; scale 0.98–1.0; nothing overshoots except the two existing landing badge pops.

INTERACTION | PROPERTY | DURATION/EASE | REDUCED-MOTION
Color hover (buttons, rows, links) | background/color/border-color | 150ms ease-out | keep (color only)
Row hover heat edge | box-shadow inset | 200ms (existing screener rule) | keep
Page enter (per-route top wrapper .page-enter) | opacity 0→1 + translateY 8px→0 | 200ms nest-out, once | opacity only
Route transitions | NONE — RSC + loading.tsx boundaries stay | — | —
Modal / palette in | opacity + scale 0.98→1 | 200ms nest-out | opacity only
Modal / palette out | opacity | 120ms ease-in | instant
Toast in / out | translateY(8px)+fade / fade | 200ms nest-out / 120ms | opacity only
Toast lifetime bar | width | 6s linear (information) | static bar + timestamp
Dropdown/popover | opacity + translateY 4px | 120ms nest-out | opacity only
Sidebar width (pin/hover) | width | 200ms ease-in-out (existing) | none (snap)
Mobile sheet / drawer | transform | 320ms nest-out | opacity only
Tab change / resort / data update | NONE — snap; numbers change in place, rows never shuffle | — | —
Segmented control active | background | 150ms ease-out | keep
Spark flash (widget/table tick) | background hsl(var(--spark)/0.25)→transparent | 1.2s ease-out, ONE-SHOT (trade-flash retargeted) | 2px heat-edge tick, no transition
Copy-confirm / press ack | transform translate-y-px | 120ms | keep
Grid drag/resize (My Nest) | transform/width/height | 200ms ease (existing RGL) | transitions: none
The Tape marquee | transform | 25s linear infinite, hover-pause (existing marquee), width-capped blocks | static last-8 prints + mono "paused" chip
Maps flow edges (nest-edge-flow, tx-flow) | stroke-dashoffset | 0.85–1.6s linear infinite (existing, information) | none (already gated :730)
Skeleton | opacity 0.5→0.8→0.5 | 1.2s ease-in-out two-step, NO shimmer | static 0.6
The Feather (swap confirm — the ONLY celebration, Aviary graft) | transform+opacity | existing feather-drop 1.9s bezier, once, silent | none (toast suffices)
Landing deck demos | shared 11s clock | UNTOUCHED (already reduced-motion-gated) | static poses (existing)

LAWS: WHAT NEVER MOVES — table rows during updates, chrome colors (no hue cycling, breathing borders, or pulsing dots EVER — liveness is proven by data-age ticks and the tape), skeleton sweeps, hover transforms on rows/cards, anything infinite that isn't carrying data. HOUSE GATE: every @keyframes registration lives inside @media (prefers-reduced-motion: no-preference) — the deck demos' shipped pattern becomes law; Wave 0 sweeps the currently ungated keyframes (marquee:628, trade-flash:641, flow-right/left:593, feather-drop:744, nest-receive:847) into the gate and DELETES pulse-glow (:601) and shimmer (:622) outright — both violate the no-pulse law.

## Data-viz rules
SERIES — use --chart-1…6 (:root-registered, themeable; generator normalizes L 48–62 and rotates brand-colliding slots): 1 primary, 2 graph-edge, 3 cyan 199 80% 55%, 4 violet 280 65% 62%, 5 amber 35 90% 55%, 6 rose 330 75% 60%. Series colors are NEVER semantic — red/green meaning belongs exclusively to --positive/--negative.
CANDLES/DIRECTION — bodies and area fills use raw --positive/--negative; wicks at /70; volume bars at /35. Small text always uses the -text variants.
SPARKLINES — 1.5px stroke; no fill below 40px height; ≥40px gets linear-gradient hsl(var(--positive or negative)/0.12)→transparent; stroke color = direction of the VISIBLE WINDOW (not the last tick); terminal dot 3px solid at the last point, no halo. The sparkline is the row's ONLY redundant red/green — the delta cell carries the number.
DEPTH/LIQUIDITY — bid side hsl(var(--positive)/0.25) fill with 1.5px /90 edge; ask mirrored in negative; midpoint 1px dashed border-color.
HEAT (maps, momentum grids, table heat mode) — never solid backgrounds: alpha ramp over card at 0.08 / 0.16 / 0.28 / 0.45 of positive or negative; text on heated cells stays foreground; the 5th "ripping" step adds the 2px heat edge instead of more alpha.
DELTA FORMATTER (one function, lib/format, used EVERYWHERE) — always signed with true minus U+2212; <10% one decimal (+4.2%); 10–1000% no decimals (+312%); ≥1000% multiplier notation in --gold (×12.4 — the moonshot register, gold's only data role); all deltas Geist Mono tnum right-aligned. USD: keep formatUsdCompact ($1.24M). Timestamps: relative under 1h ("3m"), mono. Numbers never skeleton — em-dash until real.
CHART CHROME — axis text 10px mono muted-foreground; gridlines border/40 at 1px; crosshair 1px dashed foreground/30 with mono readout chips on the axes (L2 surface); tooltips = L2 popover, 4px radius, mono values; no plot-area backgrounds or borders — charts float on the panel. Pair-page ghost watermark: token logo at 4% opacity max (one of token-accent's three sanctioned surfaces).
THE TAPE (data-viz law, not decoration) — each print renders [16px round avatar · mono SYMBOL · $val · signed Δ]; trade SIZE sets block width via sqrt(usd) mapped to 72–200px (cap prevents whale starvation), $50k+ prints add the token's clamped accent as their heat edge, dust prints narrow and muted; per-window dedupe: one wallet's prints occupy ≤2 of any 10 consecutive blocks. Tape density IS market loudness. Right end-cap telemetry chip: block · gas · feed-ms.
TOKEN-ACCENT GUARDRAILS — --token-accent (clamped S≤70 L45–62, symbol-hash source) may color exactly three pair-page surfaces (masthead symbol 2px underline, base-token avatar ring, chart last-price line — Wave 2 ruling: watermark and BUY-ring dropped; identity colors identity surfaces only, a watermark is decoration and an accented action ring flirts with direction semantics) and widget context chips; it may NEVER color a delta, a directional element, or chrome. QA pass across all 15 themes is a Wave 2 gate.

## New features (prioritized)
- P0 — Seed theming toolchain: scripts/generate-theme.mjs + themes/seeds/*.json + `npm run themes` / `themes:check` CI gate; regenerates all 15 themes + default from seeds with contrast validation (the owner's hard requirement; everything else builds on it)
- P0 — Density system: Comfortable 36px / Dense 32px / Pit 28px rows via <html data-density> + --row-h var, persisted per-user, palette-switchable ('> density pit'); tables re-skin with zero component changes
- P0 — The Tape: TrendingBanner reborn as the honest ticker-tape (size-weighted blocks, width caps, whale dedupe, telemetry end-cap, hover-pause, reduced-motion static)
- P0 — Data-age ticks: per-widget and per-table-header feed-age readouts with freshness budgets ('2s' / '14s' / 'stale' in destructive) — the trust feature no competitor shows
- P0 — Delta ladder + one formatter lib: the 4-step intensity ladder (auto-3-step in dense/pit) and the signed/×-notation delta formatter as a single shared module
- P1 — Command Palette (⌘K): prefix grammar (plain fuzzy · > actions · # tokens with live price · @ wallets · / routes · 0x auto-resolve), freshness contract, replaces header SearchBox as the front door
- P1 — Alerts Center: /notifications rebuilt into real alerting (price-cross, %-move, volume-spike, watched-wallet activity), created inline from any pair row's context menu; toast + inbox delivery, per-alert mute; header bell shows a mono count, never a dot
- P1 — The Roost (/leaderboards): daily/weekly movers, whale wallets (Nest Maps data), top LP earners — Clash 32px ranks, egg-dot markers (--gold top 3) on a shared perch hairline, sparkline + ×-multiplier per row; the one loud brand room and the shareable social object
- P1 — First Flight onboarding: 3 steps (connect optional → theme + density → star 3 tokens), assembling the user's initial My Nest and seeding the Tape from the answers; one-time single-stroke egg-crack payoff in line art; skippable, never returns
- P1 — Transaction receipts / Activity tab: permanent per-swap/LP receipt views (status timeline, fees, explorer links) under the wallet menu — the Coinbase-class trust artifact
- P1 — /status + header eggs: three egg-dot health instruments (CHAIN / INDEXER / FEED) linking to a public status route with per-service uptime — operational honesty as brand
- P2 — Daybreak light theme + system-auto: one seed file through the light-polarity branch, paired to Midnight Amber via prefers-color-scheme with a 'System' option in the switcher
- P2 — Shareable cards: pair/P&L styled-DOM cards (Clash numerals, token-accent, bowl watermark) with copy-as-image — the growth loop, merged with Aviary's spec discipline
- P2 — Workspaces: named, exportable My Nest layout presets (Trader / Researcher / LP) with import/export URL
- P2 — Focused-pair broadcast: My Nest window focus (⌘1–9) propagating the focused pair to sibling chart/trades/liquidity widgets
- P2 — Keyboard layer: '?' shortcuts overlay; J/K row navigation, W watchlist, S swap, Enter open — discoverable, never demanded

## Grafted ideas (and deliberate rejections)
- OBSIDIAN — Opaque data surfaces: tables always solid; translucency confined to Desk + landing via data-surface route mechanism (resolves the winner's one trader-credibility leak)
- OBSIDIAN — Migration enforcement: the lint/CI layer (themes:check drift gate + grep bans on raw colors, hand-edited theme blocks, pulse on numbers, unsanctioned shadows) — adapted from the alias-layer idea to Open Outcry's additive tokens, where no rename is needed
- OBSIDIAN — Three egg-dot header health instruments (CHAIN/INDEXER/FEED) + public /status route; composes with data-age ticks into a two-tier honesty system
- OBSIDIAN — The bowl appears only in absence: brand mark restricted to empty states and zero-result searches
- OBSIDIAN — Two-stage armed destructive button (3s countdown fill) for irreversible actions
- OBSIDIAN — Numbers never skeleton: em-dash placeholder until real data
- OBSIDIAN — Uppercase forbidden on buttons: the micro-label voice belongs to furniture, not actions
- AVIARY — Daybreak light theme + prefers-color-scheme system-auto, shipped through the seed generator's light-polarity branch with Aviary's darkened market values (positive L33 / negative L44) verbatim
- AVIARY — The Feather: the existing feather-drop keyframe promoted to the system's ONLY celebration (one feather, once, silent, on swap confirm)
- AVIARY — Transaction receipts + Activity tab (the Coinbase-class trust artifact)
- AVIARY — Paired-ink law: brand fills always carry --primary-foreground, never white literals
- AVIARY — Hatch-structured onboarding folded into First Flight (theme+density+3 starred tokens assembling the initial My Nest; egg-crack payoff redrawn in single-stroke line art)
- AERIE — ⌘K prefix grammar (> actions, # tokens, @ wallets, / routes, 0x auto-resolve) + the palette freshness contract, grafted wholesale
- AERIE — 'Every control is real or absent' adopted as written review rule #1
- AERIE — Focused-pair broadcast between My Nest widgets (the one OS mechanic worth keeping, without the OS costume)
- AERIE — Workspaces: named, shareable layout presets with export/import URL
- AERIE — Status-bar telemetry ACCEPTED IN SPIRIT, REJECTED AS CHROME: block height / gas / feed-latency fold into The Tape's end-cap chip and the header eggs — no bottom bar
- DELIBERATELY DECLINED (no kitchen-sinking): Obsidian's full token re-vocabulary and brass-for-gold swap; Aviary's global radius flip, pill CTAs, filled-well inputs, and dual sentence-case/mono label grammar; Aerie's OS window metaphor, titlebars, and 24px system bar; logo-pixel token-accent extraction (canvas constraint — symbol-hash hue is v1)

## Rollout waves
WAVE 0 — FOUNDATION (no route redesigns; the platform must look ~identical when it ships). Scope: build scripts/generate-theme.mjs + seeds for all 15 themes + Daybreak seed (parked); regenerate every [data-theme] block behind markers; add :root market/chart/alias tokens; tailwind.config additions (colors, fontFamily.display, .num plugin); load Clash Display; add data-density + data-surface plumbing; motion sweep (gate ungated keyframes, delete pulse-glow + shimmer); re-point .text-positive/.text-negative; CI: themes:check + the five lint greps. ACCEPTANCE: screenshot diff on 6 routes (screener, pair, swap, my-nest, explorer, landing) × 4 themes (midnight-amber, phosphor, kingfisher, obsidian) shows no perceptible change except the sanctioned popover lift; themes:check green; zero infinite animation under prefers-reduced-motion (automated audit); muted-foreground ≥4.6:1 on card in all 15 themes (generator report attached).
WAVE 1 — MARKETS CORE (loudest payoff first): /screener, /pairs, /launches, /trending, /gainers-losers. Scope: PairTable becomes the reference organism (3 densities, ladder, em-dash loading, sticky/sort spec); density toggle in page header; solid data surfaces (data-surface="solid"); page-header grammar; The Tape v1 above header on these routes; page-enter class. ACCEPTANCE: Pit = 28px rows with 11px numerics ≥4.5:1 in all CORE themes; resort snaps with zero animation; ladder collapses to 3 steps in dense/pit (verified); tape blocks width-capped, hover-pauses, static under reduce; mobile forces Dense with pinned first column; no raw hex introduced (lint).
WAVE 2 — PAIR/TOKEN DETAIL: /pair/[pairAddress], /token/[tokenAddress], /multichart. Scope: masthead grammar (44px mono price, tnum fixed decimals; symbol underline in token-accent), controlled token flood (3 surfaces exactly), chart chrome + sparkline + depth conventions, BUY/SELL solid buttons, trades feed with spark flash. ACCEPTANCE: token-accent clamp verified across all 15 themes (automated: computed accent contrast + hue-distance vs positive/negative ≥ 25° or falls back to primary); accent never colors a delta (lint + review); watermark ≤4% opacity; multichart series use --chart-* only.
WAVE 3 — DESK: /swap, /my-nest, /watchlist, /wallet (Nestfolio), /notifications→Alerts Center v1. Scope: WidgetFrame v2 (data-age tick, grip, spark retarget, context chip, L3 maximize); swap grammar (24px mono amounts, two-stage destructive on revoke, Feather on confirm, receipts v1 + Activity tab); Command Palette ships here with the header trigger (front door for everything already migrated); alerts creation from pair-row context menus. ACCEPTANCE: every live widget shows a truthful data-age tick (stale simulation test); spark fires once ≤1.2s never loops; feather once per confirm, absent under reduce; palette resolves routes/tokens/0x paste with freshness chips; Desk keeps translucent panels over the grid (visual check vs Wave 1's solid).
WAVE 4 — INTEL / EXPLORER LONG TAIL: /explorer + subroutes (blocks, block/[id], transactions, tx/[hash], address/[address], contract/[address], token/[address], pool/[address], search), top-level /tx /block /address, /nestmaps, /bubblemaps, /live-feed, /bridge-monitor, /defi, /sniper. Scope: solid surfaces, mono address/hash grammar with middle-ellipsis + copy ack, table organism reuse, em-dash loading, maps keep gated flow edges, explorer pollers untouched. ACCEPTANCE: all tables inherit Wave 1 organism (no forked table code — review); explorer route JS budget unchanged ±5%; every address renders mono with working copy; React Flow surfaces re-read tokens correctly in all CORE themes.
WAVE 5 — SOCIAL / ACCOUNT / EARN / SYSTEM: /social, /socials, /u/[name], /nest/[walletAddress], /staking, /airdrop, /dex-boost, /setup, /first-time (rebuilt as First Flight), /search, plus NEW /status + header egg instruments + The Roost (/leaderboards) + sidebar restructure into MARKETS/DESK/INTEL/EARN zones + mobile bottom tab bar. ACCEPTANCE: sidebar zones with heat-edge active states, rail mode + persisted pin intact; eggs reflect induced degradation in staging (filled/hollow/down states, no pulse); First Flight completable <60s, skippable, never replays, assembles a working My Nest; Roost ranks in Clash only ≥20px (leash lint); bottom bar hit areas ≥44px.
WAVE 6 — LANDING + MASS-MARKET CLOSE: / (four surgical moves: StatusRail becomes a real Tape instance; hero to Clash 600 64px with existing landing-gradient-text; CTAs adopt button spec with landing-cta-primary's documented shadow exception; deck panels' selection states convert to the inset heat edge — the swap demo's BEST ring becomes the real grammar), ProofRow gains the live Roost strip (top 3, Clash ranks); /contactus, /terms; Daybreak ships + system-auto pairing; share cards; workspaces; focused-pair broadcast. ACCEPTANCE: deck demos' 11s clock and squiggle untouched (diff); landing and app share the literal Tape component; Daybreak passes the FULL generator matrix + a manual raw-utility audit on all 6 key routes (the known light-theme debt); Lighthouse a11y ≥ 95 on landing, screener, pair; prefers-color-scheme auto verified both directions.
SEQUENCING LAW: a route migrates in its wave or not at all — no half-adopted components on old surfaces within a route; the additive token layer guarantees unmigrated routes keep rendering yesterday's look until their wave.

## Program acceptance criteria
GLOBAL DEFINITION OF DONE — a surface (and finally the program) ships only when ALL hold:
1. TOKENS: zero raw hex/hsl literals in components (allowlisted: tokenAvatarHue inline style, BUY/SELL ink constants); every color flows through the var vocabulary; all 15+1 theme blocks are generator-emitted and `npm run themes:check` passes in CI (regenerate-diff-validate, exit 0).
2. CONTRAST: generator matrix green for every theme — body text ≥4.5:1 (muted-foreground ≥4.6:1 on card), primary-ink ≥4.5:1, positive/negative-text ≥4.5:1 on card and bg, non-text UI ≥3:1; deltas double-encoded with a sign character everywhere; direction never encoded by hue alone.
3. DENSITY: tables render correctly at all three densities via data-density with no per-component forks; dense data never sits on translucent panels (data-surface audit); numeric columns right-aligned, fixed decimals, .num/mono — zero digit jitter on live updates.
4. MOTION: every @keyframes gated behind prefers-reduced-motion: no-preference; automated audit finds zero infinite animations under reduce and zero pulsing/breathing/glow chrome ever; one-shot acknowledgments fire once; resort/data updates snap; the only shadows in the app are L3, the heat edge, and landing-cta-primary; the only blur is the L3 backdrop.
5. EMPHASIS: the inset 2px heat edge is the sole selection/emphasis gesture (nav, rows, widgets, routes, toasts, palette) — any new emphasis pattern is a review defect; tint elevation never exceeds 0.12 on chrome.
6. TYPE: Clash Display appears only via font-display on the enumerated surfaces at ≥20px (grep-enforced); mono/sans division holds (market speaks mono, Nest speaks sans); uppercase never on buttons; micro-labels are exactly .terminal-title.
7. TRUST CHROME: every live widget and market table shows a truthful data-age tick with a declared freshness budget; stale states render visibly (destructive text) without animation; numbers show em-dash, never skeleton-pulse; header eggs reflect real service state; /status is public.
8. FOCUS & INPUT: visible focus-visible ring on every interactive element; hit areas ≥32px (≥44px on mobile tab bar); Esc closes every overlay; J/K, ⌘K, ? work on migrated surfaces; whole-row links carry inset focus rings.
9. ARCHITECTURE: Tailwind 3.4 + HSL var-blocks + bare-triple alpha composition intact (no runtime color-mix); Next 15 App Router RSC discipline and loading.tsx boundaries untouched; react-grid-layout contract and localStorage keys (nest-theme, nest_sidebar_pinned, + new nest-density) preserved; no new runtime dependencies for theming, motion, or charts.
10. BRAND: bowl-mark only in absence; egg-dots only as status/rank/progress instruments; round shapes only on market objects and the mobile Swap CTA; the loud/calm classification recorded for every route (MARKETS/INTEL = loud data on solid calm chrome; DESK = calm translucent; landing = showroom).
11. REGRESSION: per-wave screenshot diffs across the 4 reference themes (midnight-amber, phosphor, kingfisher, obsidian) + Daybreak from Wave 6; the Command Deck's 11s demos, squiggle, and section structure byte-stable except the four sanctioned moves; Lighthouse accessibility ≥95 on landing/screener/pair at program close.
12. THE OWNER'S LAW, testable: no pulsing dots, no glow soup, no generic SaaS cards — every animated pixel either carries information or acknowledges a user action exactly once; excitement is emitted by data, never by decoration.

## Program log (close-out — final QA, 2026-08-07)

### Waves → commits (branch redesign/aurora, base master 469a5c9)
- 0c6776b — Aurora: the design constitution (this document)
- a5c4747 — Wave 0: foundations (generator + seeds, market/chart tokens, Clash load, density/surface plumbing, motion sweep, CI gates) · 5370bc4 cleanup
- de4e9e5 — Wave 1: Markets Core
- f33b591 — Wave 2: Pair/Token Detail + design rulings
- 4a510a2 — Wave 3: The Desk
- 259c0b5 — Wave 4: Intel
- 55ed6b7 — Wave 5: System
- Wave 6 (Landing harmony · Daybreak + system-auto · P2 features · debt closure) — in working tree at QA time; commits after this log lands.

### Rulings made along the way (all documented at their site of effect)
- TOKEN-ACCENT SURFACES (Wave 2): the flood is three pair-page surfaces + widget context chips; the ghost watermark and the BUY-ring were DROPPED — identity colors identity, never decoration or direction (recorded in "Data-viz rules" → TOKEN-ACCENT GUARDRAILS).
- VAULT INK (Wave 2, themes/seeds/vault.json): oxblood negative raised L 52→58 so the fixed SELL ink hsl(356 80% 8%) clears 4.5:1 on the fill (4.74:1); hue+sat keep the oxblood identity. Hand primary-foreground pinned on the gold-leaf fill (ΔEok 0.083 fidelity override).
- KINGFISHER PIN (themes/seeds/kingfisher.json): the 356→8° negative collision guard MISFIRES for a brand at 24° — it slides negative toward brand and into the heat band — so negative is pinned to the hand rose-red 353 82% 58% (31° from brand, 159° from positive); negative-text/destructive re-derive from the pin. Plus the known cool-hued muted-foreground fidelity override.
- PHOSPHOR PRECEDENT: positive PINNED 120 90% 50% (green IS the identity) — the template for every "pin is a decision, not a guard failure" override since, including Daybreak's.
- DAYBREAK DEUTERANOPIA PIN (Wave 6, themes/seeds/daybreak.json): light-polarity formula tiers collapse to deutan ΔL(ok) 0.018 (Brettel); negative-text pinned 4 74% 30% restores 0.083 (floor 0.06) at 9.68:1 on card. Brand seed darkened 48%→38% L for 1.4.11 (3.33:1 vs bg), which also makes gold=brand pass on card (3.52:1).
- NEON-ORCHID INK: brandInk="light" accepted as a documented warning (2.73:1 on primary) — fidelity to the theme's shipped light-ink identity.
- ALERTS ENTRY (Wave 3, app/pair PairDetailClient): "created inline from any pair row's context menu" adapted — PairTable has no hover-action/context-menu affordance, so inline creation lives on the pair masthead chips, prefiling the Alerts Center picker via /notifications?create=<pool>.
- ROOST-IN-EARN (Wave 5, lib/nav-zones.ts): The Roost lives in EARN, not MARKETS — the ranked room sits with the earn surfaces; MARKETS stays a pure data zone.
- MOBILE BAR COMPOSITION (Wave 5, components/layout/Sidebar.tsx): five slots are concrete flagships — Screener · My Nest · Swap (the one round 44px CTA) · Explorer · More (opens the palette sheet) — not zone tabs; the bar shows <md and the sidebar ≥md, so the sm–md range is covered (no dead zone; the spec's <lg boundary moved to <md).
- SHOWROOM EXCEPTION FAMILY (Waves 5–6, scripts/aurora-lint.mjs): CommandDeckHero's ambient primary wash and TabGraveyard's live-tab underglow join .landing-cta-primary as the marketing-only shadow exceptions; chain-brand glyph fills (Wave 3) and Nest Maps node/edge palettes (Wave 4) are sanctioned data-voice color, not chrome.
- WAVE 6 LANDING MOVES (the only deck changes, verified byte-level at close): deck-marquee (the StatusRail ticker's own 40s loop) deleted in favor of the real Tape; deck-swap-best-row's ring box-shadow became the inset heat edge. Every percent mark, duration, easing, and 11s registration is byte-identical to Wave 5; the squiggle is untouched.

### Close-out QA fixes (this audit)
- lib/workspaces.ts hardening: extraCharts validated against the known chart vocabulary (deduped, order kept) — an imported #ws= payload could previously carry up to 40 arbitrary ids that applyWorkspaceToBoard would mount as 40 chart widgets; "__proto__"/"constructor"/"prototype" breakpoint keys now reject as shape errors (a naive re-key would silently re-parent the layouts object). +7 adversarial import tests.
- app/pair PairDetailClient: two pre-Aurora tint overages brought under the 0.12 chrome cap (bg-primary/15→[0.10], hover /25 and /20→[0.12]).
- Tailwind ambiguity warnings zeroed: duration-[120ms]/duration-[2980ms] → [transition-duration:...] (tailwindcss-animate registers a competing duration-* matcher; emitted CSS unchanged).
- The last three scheduled shadow-gate allowlist entries BURNED (their waves had passed): components/ui/card.tsx dropped shadow-sm (light comes from lightness); components/ui/dialog.tsx adopted the L3 recipe (popover ground, the sanctioned shadow literal, backdrop /60, lg radii, square close button); components/home/LatestTradeWidget.tsx swapped its hover glow + scale for the border-sharpen grammar (transition-colors, hover:border-foreground/25). SHADOW_ALLOW now holds only the two Wave-4 maps-mechanics sanctions. Residue reported, not fixed: dialog.tsx still animates via tailwindcss-animate's ungated one-shot enter/exit classes rather than the gated modal-in/out CSS pattern.

## Post-adoption log (master)

- 2026-08-07 — OBSIDIAN FAMILY (owner palettes): obsidian-2 (lifted grays, #FF9800 brand; heat pinned to the ember — the guard would slide it to 4° from brand) and obsidian-3, labeled "Satoshi" (obsidian's exact graphite, accent struck in #FF9800; byte-identical grays verified by adversarial token diff; the id stays obsidian-3 per the stable-slug convention — Fresh Soil/Robin Nest precedent). Both seated on the CORE shelf beside obsidian. Generator debt noted: the red-brand negative rule (hueDist(brand,356)<40 → hue 8) misfires for ORANGE brands by pulling negative TOWARD brand (kingfisher's pin already works around it; obsidian-3's first #FC5C02 cut hit it too).
- 2026-08-07 — SWAP TICKET READS VALUE → ASSET (owner ruling): the ticket was mirrored against every exchange a trader arrives from, so each asset panel now runs amount-left / selector-right, with USD under the amount and balance+Max under the selector (they were on the label row). The right-alignment law governs COLUMNS of numbers scanned against each other; a single ticket field is not a column — TokenList's numeric columns and the slippage suffix field stay right-aligned. Two latent bugs died with the old layout: connecting a wallet used to grow the label row ~10px and shove the whole ticket down, and tab order used to reach Max BEFORE the field it acts on. The DeFi LP panel (components/defi/lp-shared.tsx) was already amount-left — the swap ticket was the outlier, and they now agree. The landing demo's SwapPill stays label-left/value-right ON PURPOSE and is NOT a missed site: it is a readout row (same grammar as the Slippage / Network-fee rows directly beneath it), not an input ticket, and its typing caret trails the value. The old SwapAssetPanel comment wrongly cited it as the authority for right-aligned amounts; that citation is deleted.
- 2026-08-07 — SWAP SEAM (owner ruling, "it needs to feel familiar to everyone"): the deck's dashed gold line is retired from the LIVE ticket in favor of the notched flip control every trader knows — a 40px button with a 4px card-colored ring, centered in a 4px gap that it overflows symmetrically so it overlaps both panels without pushing them apart. Rest shows the flow (↓), hover reveals the reversal (↕). The dashes remain a showroom device on the landing demo. Centering is flex, never a translate — a centering transform is clobbered by active:translate-y-px.
- 2026-08-07 — SATOSHI 2/3 + THE --btn / --btn-ink TOKENS: the owner wanted button rest states that differ from the accent — buttons only, nothing else. Rather than fork the recipe per theme, rest became tokens: --btn (border) and --btn-ink (label), var-referenced to primary in every theme (zero visual change; ink chains through border), overridable per seed. satoshi-2 rests WHITE labels inside orange borders; satoshi-3 rests #808080 labels (owner swatch, the Obsidian 2 palette's second gray; a first iteration resting the whole button in #464646 was superseded before commit). Generator warns (never fails) when a pinned rest label undercuts 4.5:1, because approach always escalates to primary. Tailwind gains btn/btn-ink; the outline recipe reads border-btn/50 text-btn-ink + hover:{border,bg-tint,text}-primary.
- 2026-08-07 — OUTLINE VOICE (owner ruling): primary action buttons abandon the solid fill for border+label ("the color is the border and wording, not filled" — SwapHeader's mode tabs were the owner-cited reference). Recipe and consequences recorded in Component grammar → BUTTONS. Generator contract extended: primary must clear 4.5:1 AS TEXT on bg/card/popover (auto-nudge; report rows + require gates added) — Daybreak's brand deepened 38%→31% L and its primary ink pinned to the theme's paper. BUY/SELL and the armed destructive fill are untouched: order commitment stays loud.

### OPEN items at program close
- Mobile zone-sheets: DEFERRED — the bar links flagships directly; per-zone bottom sheets (rounded-t-lg, grab handle) remain unbuilt.
- Keyboard layer (P2): unbuilt AND unscheduled — no wave ever carried it. ⌘K and ⌘1–9 exist; J/K row focus, "?" overlay, W watchlist, S swap do not. Acceptance criterion 8 is PARTIAL until it lands or is descoped by ruling.
- Lighthouse a11y ≥95 (landing/screener/pair): not re-run in the close-out environment (no browser); last asserted per-wave. Needs one CI/manual run to stamp criterion 11.
- Logo-derived token accent: explicitly deferred by the constitution (v1 is symbol-hash only) — unchanged.
- MyNestClient's own prefs-read path caps extraCharts at 3 but does not dedupe/vocabulary-filter (self-inflicted hand-edited-storage only; the shared-URL vector is closed at the module).
