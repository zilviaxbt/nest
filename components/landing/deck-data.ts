/**
 * Single source of every fabricated number on the marketing landing page.
 *
 * Consistency law — traders screenshot and audit; the fiction must survive:
 *  - A sparkline's end direction always matches the printed delta sign.
 *  - Swap math adds up: 500 WRH × 2.4175 = 1,208.75 USDC; min received =
 *    1,208.75 × 0.995 = 1,202.71 (0.5% slippage); execution 2.4175 ≈ screener
 *    mid 2.425 − 0.31% price impact.
 *  - Block numbers descend by exactly 1, ages ascend by 2s (2s cadence).
 *  - "#8,241,377" (newest block) recurs verbatim in the Flight Deck explorer card.
 *  - "14 linked wallets" recurs in the hero Maps chip and One Thread step 01.
 *  - The HENS investigation is one continuous story: screener −8.4% → Maps
 *    deployer cluster → SNIPE feed row → the four One Thread steps.
 */

export type SparkDir = "up" | "down" | "flat";

export type ScreenerRow = {
  rank: number;
  ticker: string;
  price: string;
  delta: string;
  dir: SparkDir;
  vol: string;
  /** Path for a 100×24 viewBox, preserveAspectRatio="none". */
  sparkD: string;
};

export const SCREENER_ROWS: ScreenerRow[] = [
  {
    rank: 1,
    ticker: "WRH",
    price: "2.42",
    delta: "+4.2%",
    dir: "up",
    vol: "4.2M",
    sparkD: "M0 19 L14 16 L26 17.5 L38 12 L52 13.5 L66 9 L82 10 L100 5",
  },
  {
    rank: 2,
    ticker: "NST",
    price: "0.0847",
    delta: "+11.8%",
    dir: "up",
    vol: "1.8M",
    sparkD: "M0 21 L16 19 L30 20 L44 14 L58 15.5 L72 8 L88 9.5 L100 3",
  },
  {
    rank: 3,
    ticker: "USDC",
    price: "1.00",
    delta: "+0.0%",
    dir: "flat",
    vol: "12.4M",
    sparkD: "M0 12 L20 11.6 L40 12.3 L60 11.8 L80 12.2 L100 12",
  },
  {
    rank: 4,
    ticker: "HENS",
    price: "0.00291",
    delta: "−8.4%",
    dir: "down",
    vol: "940K",
    sparkD: "M0 7 L14 9 L28 8 L42 13 L58 12 L74 16 L100 18",
  },
  {
    rank: 5,
    ticker: "OVO",
    price: "1.94",
    delta: "+2.3%",
    dir: "up",
    vol: "2.1M",
    sparkD: "M0 17 L18 18 L34 13 L50 14.5 L68 11 L84 12 L100 8",
  },
  {
    rank: 6,
    ticker: "YOLK",
    price: "0.00042",
    delta: "−21.7%",
    dir: "down",
    vol: "610K",
    sparkD: "M0 4 L16 6 L30 5 L46 12 L62 11 L78 17 L100 21",
  },
];

/**
 * Mini OHLC candle for the hero My Nest multi-chart demo, in SVG coords
 * (viewBox 0 0 100 32, y grows DOWNWARD — smaller numbers are higher
 * prices): [open, close, high, low]. Twelve candles per series, plotted at
 * x = 8.75 + i·7.5; each candle opens at the previous close. Consistency law:
 * each series' NET direction matches the ticker's printed screener delta —
 * WRH nets up (+4.2%), NST runs hardest (+11.8%), HENS distributes lower
 * (−8.4%), OVO grinds up (+2.3%) — but the path there is volatile on
 * purpose: impulse candles, deep retraces, shakeout wicks, dead-cat
 * bounces. No staircases.
 */
export type DemoCandle = [open: number, close: number, high: number, low: number];

export const NEST_DEMO_CANDLES: Record<string, DemoCandle[]> = {
  WRH: [
    [22, 17, 15.5, 23],
    [17, 20.5, 16, 22],
    [20.5, 19.5, 17.5, 21.5],
    [19.5, 25, 19, 26.5],
    [25, 23.5, 22, 28.5],
    [23.5, 14, 13, 24],
    [14, 16.5, 12.5, 18],
    [16.5, 15.5, 13, 20],
    [15.5, 11, 10, 16],
    [11, 13.5, 10.5, 15.5],
    [13.5, 8, 6.5, 14],
    [8, 7, 4.5, 10.5],
  ],
  NST: [
    [27, 24, 22.5, 28],
    [24, 26.5, 23.5, 29.5],
    [26.5, 20, 19, 27],
    [20, 22.5, 19.5, 24.5],
    [22.5, 13, 12, 23],
    [13, 18, 12.5, 19.5],
    [18, 16, 13.5, 18.5],
    [16, 9.5, 8.5, 16.5],
    [9.5, 12.5, 9, 14.5],
    [12.5, 6, 5, 13],
    [6, 7.5, 4, 9],
    [7.5, 3.5, 2, 8],
  ],
  HENS: [
    [9, 12.5, 8, 13.5],
    [12.5, 10.5, 9.5, 13],
    [10.5, 17, 10, 18],
    [17, 14.5, 13, 17.5],
    [14.5, 15.5, 12.5, 16.5],
    [15.5, 21.5, 15, 23],
    [21.5, 18.5, 17, 22],
    [18.5, 19.5, 16.5, 20.5],
    [19.5, 24.5, 19, 26],
    [24.5, 21.5, 20.5, 25],
    [21.5, 23, 20, 24],
    [23, 25, 22, 27.5],
  ],
  OVO: [
    [18, 14.5, 13.5, 19],
    [14.5, 17.5, 14, 18.5],
    [17.5, 15, 13, 18],
    [15, 19.5, 14.5, 21],
    [19.5, 16, 15, 20],
    [16, 20.5, 15.5, 22.5],
    [20.5, 15.5, 14, 21],
    [15.5, 18, 15, 19],
    [18, 13, 12, 18.5],
    [13, 16.5, 12.5, 17.5],
    [16.5, 11.5, 10.5, 17],
    [11.5, 10.5, 9.5, 13],
  ],
};

export type FeedRow = {
  tag: string;
  /** Tailwind text color class for the tag — token colors only. */
  tagClass: string;
  body: string;
};

/** Ages are rendered per visible slot (see LiveFeedPanel), not per row —
 * cycled rows would otherwise show impossible newest-first orderings. */
export const FEED_ROWS: FeedRow[] = [
  { tag: "SWAP", tagClass: "text-primary/80", body: "4,180 USDC → WRH" },
  { tag: "PAIR", tagClass: "text-foreground/80", body: "YOLK/WRH listed · LP $42K" },
  { tag: "WHALE", tagClass: "text-primary", body: "210,540 NST → 0x8a…41f2" },
  { tag: "LP+", tagClass: "text-[hsl(var(--success))]", body: "+$96K WRH/USDC" },
  { tag: "SWAP", tagClass: "text-primary/80", body: "0.84 ETH → NST" },
  { tag: "ALERT", tagClass: "text-primary", body: "OVO crossed $1.90 ▲" },
  { tag: "BRIDGE", tagClass: "text-muted-foreground", body: "12.5 ETH → RH CHAIN" },
  { tag: "SNIPE", tagClass: "text-[hsl(var(--destructive))]", body: "HENS · 3 buyers in block" },
  { tag: "LP−", tagClass: "text-[hsl(var(--destructive))]", body: "−$18K HENS/USDC" },
  { tag: "VERIFY", tagClass: "text-[hsl(var(--success))]", body: "0x3c…9be1 verified ✓" },
  { tag: "SWAP", tagClass: "text-primary/80", body: "92,400 YOLK → USDC" },
  { tag: "WHALE", tagClass: "text-primary", body: "1.2M USDC → cold storage" },
];

export const SWAP_PANEL = {
  pay: { label: "YOU PAY", value: "500 WRH" },
  receive: { label: "YOU RECEIVE", value: "1,208.75 USDC" },
  routes: [
    { label: "NestSwap v3 · 0.05%", value: "1,208.75", best: true },
    { label: "v2 pool · 0.30%", value: "1,206.90", best: false },
    { label: "Aggregated · 2 hops", value: "1,207.44", best: false },
  ],
  details: [
    { label: "PRICE IMPACT", value: "0.31%" },
    { label: "MIN RECEIVED", value: "1,202.71 USDC" },
    { label: "ROUTE SIMULATED", value: "✓" },
  ],
} as const;

export type BlockChip = { num: string; tx: string; age: string; newest?: boolean };

export const BLOCKS: BlockChip[] = [
  { num: "#8,241,377", tx: "142 TX", age: "2s", newest: true },
  { num: "#8,241,376", tx: "96 TX", age: "4s" },
  { num: "#8,241,375", tx: "128 TX", age: "6s" },
  { num: "#8,241,374", tx: "87 TX", age: "8s" },
  { num: "#8,241,373", tx: "154 TX", age: "10s" },
];

/** Recurs in the hero Explorer panel and the Flight Deck explorer card. */
export const LATEST_BLOCK = BLOCKS[0]!.num;

export type MapNode = {
  cx: number;
  cy: number;
  r: number;
  deployer?: boolean;
  breathe?: boolean;
  breatheDelay?: string;
};

/** Hero Maps panel — the HENS deployer cluster (viewBox 0 0 300 96). */
export const MAP_NODES: MapNode[] = [
  { cx: 150, cy: 48, r: 16, deployer: true, breathe: true },
  { cx: 54, cy: 32, r: 9 },
  { cx: 95, cy: 70, r: 7 },
  { cx: 118, cy: 24, r: 6 },
  { cx: 196, cy: 70, r: 11, breathe: true, breatheDelay: "2s" },
  { cx: 226, cy: 30, r: 8 },
  { cx: 262, cy: 58, r: 6 },
  { cx: 36, cy: 64, r: 5 },
];

export const MAP_EDGES: [number, number, number, number][] = [
  [150, 48, 54, 32],
  [150, 48, 95, 70],
  [150, 48, 196, 70],
  [150, 48, 226, 30],
  [196, 70, 262, 58],
  [54, 32, 36, 64],
];

export const MAPS_CHIP = "DEPLOYER → 14 LINKED WALLETS · 31% OF SUPPLY";

/**
 * Hero Maps demo — the Expand beat. The ghost cursor selects the deployer,
 * a mini NodeDetails card pops, Expand is clicked, and these four wallets
 * bloom out of the deployer. Coords share the panel's 300×96 viewBox and
 * are placed clear of MAP_NODES, the bottom-left chip, and the details
 * card (docked top-right). The chip stays the census ("14 linked wallets"
 * — the map only ever teases a subset).
 */
export const MAPS_DEMO_EXPANSION: MapNode[] = [
  { cx: 84, cy: 12, r: 6 },
  { cx: 206, cy: 10, r: 7 },
  { cx: 284, cy: 46, r: 5 },
  { cx: 168, cy: 84, r: 5 },
];

/**
 * Mini NodeDetails card for the selected deployer. Share echoes the chip's
 * "31% OF SUPPLY" in NodeDetails' two-decimal format; the address and tx
 * count exist only here. Label text matches LABEL_DISPLAY.deployer.
 */
export const MAPS_DEMO_DEPLOYER = {
  shortAddr: "0xd3…7c19",
  label: "Deployer",
  share: "31.00%",
  txCount: "1,204",
} as const;

export const DEAD_TABS = [
  "dexscreener — trending",
  "etherscan — tx 0x9f…",
  "swap ui — approve?",
  "portfolio app — 12 wallets",
  "bubblemap tool — clusters",
  "alerts bot — 47 unread",
];

export const NEST_TAB = "nest — screener · swap · explorer · maps · portfolio · feed";

export type ThreadStep = {
  num: string;
  name: string;
  body: string;
  footer: string;
  href: string;
};

export const THREAD_STEPS: ThreadStep[] = [
  {
    num: "01",
    name: "SPOT",
    body: "A cluster lights up in Nest Maps — 14 wallets orbiting one deployer.",
    footer: "OPEN MAPS →",
    href: "/nestmaps",
  },
  {
    num: "02",
    name: "TRACE",
    body: "Pull the deployer in the Explorer. Funded by a single bridge tx, four days old.",
    footer: "OPEN EXPLORER →",
    href: "/explorer",
  },
  {
    num: "03",
    name: "CHART",
    body: "Screen the token. Real volume, thin float, holders concentrated. Your read.",
    footer: "OPEN SCREENER →",
    href: "/screener",
  },
  {
    num: "04",
    name: "ACT",
    body: "Simulate the route, check the impact, sign. You never left the window.",
    footer: "OPEN SWAP →",
    href: "/swap",
  },
];

export type Station = {
  num: string;
  title: string;
  body: string;
  footer: string;
  href: string;
  glyph: "screener" | "swap" | "explorer" | "maps" | "nest" | "feed";
};

export const STATIONS: Station[] = [
  {
    num: "01",
    title: "Screener",
    body: "Trending, gainers, new-launch radar, multichart — the market at a glance.",
    footer: "SORT BY: VOLUME · AGE · HOLDERS",
    href: "/screener",
    glyph: "screener",
  },
  {
    num: "02",
    title: "Swap",
    body: "Route-simulated swaps. See the path and the slippage before you sign.",
    footer: "SIM → EXECUTE",
    href: "/swap",
    glyph: "swap",
  },
  {
    num: "03",
    title: "Explorer",
    body: "Blocks, txs, contracts, tokens. The chain, legible.",
    footer: `LATEST: ${LATEST_BLOCK}`,
    href: "/explorer",
    glyph: "explorer",
  },
  {
    num: "04",
    title: "Nest Maps",
    body: "Bubblemaps of wallet relationships. See who's connected before you buy.",
    footer: "CLUSTERS: RENDERED",
    href: "/nestmaps",
    glyph: "maps",
  },
  {
    num: "05",
    title: "My Nest",
    body: "Portfolio, tracked wallets, watchlists, alerts — your positions, watched.",
    footer: "ALERTS: ARMED",
    href: "/my-nest",
    glyph: "nest",
  },
  {
    num: "06",
    title: "Live Feed + DeFi",
    body: "Bridge monitor, sniper, liquidity and staking flows as they happen.",
    footer: "FEED: STREAMING",
    href: "/defi",
    glyph: "feed",
  },
];

export const ALSO_ON_DECK = [
  "STAKING",
  "SNIPER",
  "BRIDGE MONITOR",
  "WATCHLIST + ALERTS",
  "GAINERS / LOSERS",
  "MULTICHART",
  "BUBBLEMAPS",
];
