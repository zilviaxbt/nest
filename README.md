# MoonWatcher — GalaChain DEX Screener

A real-time trading terminal and token screener for the [GalaChain DEX](https://swap.gala.com). Track prices, discover new launches, monitor live trades, and analyze token pairs — all from a single dashboard.

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Framework | Next.js 15 (App Router, Turbopack) |
| Language | TypeScript |
| UI | Tailwind CSS, Radix UI primitives, Lucide icons |
| Charts | lightweight-charts (TradingView) |
| Validation | Zod |
| Data | PostgREST API backed by the GalaScope database |
| Testing | Vitest |

## Getting Started

```bash
# Install dependencies
npm install

# Start development server (Turbopack)
npm run dev

# Production build
npm run build && npm start

# Run tests
npm test
```

The app runs at `http://localhost:3000` by default.

## Project Structure

```
app/
├── layout.tsx              # Root layout (Sidebar, Header, TrendingBanner)
├── page.tsx                # Screener home page
├── globals.css             # Global styles & CSS animations
│
├── pair/[pairAddress]/     # Token pair detail page (chart, swaps, holders, chat)
├── multichart/             # Multi Charts — 4-panel chart view
├── launches/               # New Pairs — latest pool launches
├── live-feed/              # Live Feed — real-time global trade feed
├── trending/               # Trending — hottest tokens (coming soon)
├── gainers-losers/         # Gainers & Losers — top movers (coming soon)
├── watchlist/              # Watchlist — saved favorites (coming soon)
├── wallet/                 # Moonfolio — portfolio & PnL tracker (coming soon)
├── notifications/          # Alerts & Notifications — price alerts, sniper, wallet tracker (coming soon)
├── bubblemaps/             # Bubble Maps (coming soon)
├── dex-boost/              # DEX Boost — token promotion (coming soon)
├── setup/                  # Setup & configuration
├── search/                 # Search results
│
└── api/                    # API routes (Next.js Route Handlers)
    ├── pools/              # Fetch pool list from GalaScope
    ├── pair/[poolName]/    # Pool overview + trades for a specific pair
    ├── candles/            # OHLCV candle data (with daily backfill)
    ├── live-trades/        # Aggregated live trades across top pools
    ├── trades/             # Direct trade queries
    ├── launches/           # New pool launches
    ├── launchpad-status/   # Launchpad pool status
    ├── search/             # Token/pair search
    ├── token/[assetId]/    # Individual token info
    ├── token-images/       # Batch token image resolution
    ├── price-changes/      # Price change percentages
    └── health/             # API health check

components/
├── layout/
│   ├── Sidebar.tsx         # Left nav — hover-to-expand, responsive hide
│   ├── Header.tsx          # Top bar — logo, search (collapsible), wallet connect
│   └── TrendingBanner.tsx  # Scrolling trending tokens + DEX Boost button
├── home/
│   ├── LatestTradeWidget.tsx  # Widget: latest 5 swaps with yellow flash
│   ├── NewLaunchesSection.tsx # Widget: newest pool launches
│   ├── ApiStatus.tsx          # Live API status indicator
│   └── TopPairsSection.tsx    # Top pairs display
├── pairs/
│   └── PairList.tsx        # Main screener table (sortable, paginated)
└── chart/
    └── PriceChart.tsx      # TradingView-style candlestick chart

lib/
├── api.ts                  # PostgREST data fetching helpers
├── types.ts                # Shared TypeScript types
└── utils.ts                # Formatting, display names, URL encoding
```

## Sidebar Features / Sections

| Section | Route | Status | Description |
|---------|-------|--------|-------------|
| Screener | `/` | Live | Main token screener table with Latest Swaps widget |
| Trending | `/trending` | Coming Soon | Tokens ranked by volume, traders, and momentum |
| Gainers & Losers | `/gainers-losers` | Coming Soon | Biggest price movers (up and down) |
| Multi Charts | `/multichart` | Live | 4-panel simultaneous chart view |
| New Pairs | `/launches` | Live | Latest pool launches from pump.gala.com |
| Live Feed | `/live-feed` | Live | Real-time global trade feed across all pools |
| Watchlist | `/watchlist` | Coming Soon | Save and track favorite tokens/pairs |
| Moonfolio | `/wallet` | Coming Soon | Portfolio tracker with PnL and breakdown |
| Notifications | `/notifications` | Coming Soon | Price alerts, wallet tracker, sniper, whale alerts |
| Bubble Maps | `/bubblemaps` | Coming Soon | Token holder visualization |
| DEX Boost | `/dex-boost` | Coming Soon | Token promotion and trending placement |
| Setup | `/setup` | Live | Configuration and preferences |

## Home Page Widget Sections

The Screener home page includes embedded widget previews of key features:

- **Latest Swaps** — Horizontal ticker showing the 5 most recent trades across all pools, with yellow flash animation on new trades (auto-refreshes every 10s)
- **Newest Launches** — Recent pool launches from the launchpad
- **Live on Gala DEX** — Full sortable screener table of all active pools

## Token Pair Detail Page

Each pair page (`/pair/[pairAddress]`) includes:

- **Candlestick chart** — Multiple timeframes (1m, 5m, 1h, 1d) with daily backfill for extended history
- **Pool stats** — Price, 24h volume, liquidity, FDV, price changes
- **Recent Swaps** tab — Trade history with token logos, amounts, USD values, and sea creature size icons
- **Top Holders** tab — Coming soon placeholder
- **Pop-out Chat** — Coming soon chat panel

## UI Features

- **Responsive sidebar** — Hover-to-expand with labels; hides below `md` breakpoint
- **Collapsible search** — Full bar on desktop, icon-only on mobile with expandable overlay
- **Trending banner** — Scrolling marquee of top tokens with numbered rankings
- **Trade size icons** — Sea creature progression (Shrimp → Small Fish → Medium Fish → Big Fish → Dolphin → Whale)
- **Yellow flash animation** — New trades flash yellow on the Live Feed and Latest Swaps widget
- **Row hover highlight** — Consistent golden hover across all data tables
- **Dark theme** — Full dark mode UI throughout

## Data Source

All data flows from the **GalaScope** database via a PostgREST API. Key RPC dispatchers:

- `website_pool_overview_dispatcher` — Pool metadata and stats
- `website_pool_candles_dispatcher` — OHLCV candle data
- `website_pool_trades_dispatcher` — Individual pool trade history
- `website_token_price_current_dispatcher` — Current token prices
- `dim_gc_pools` — Pool dimension table

## License

Private — not for distribution.
