/**
 * Crypto / Web3 / Blockchain news + X (Twitter) aggregation.
 *
 * Pulls headlines from a set of reputable crypto RSS feeds server-side (no API
 * key required) and, optionally, recent posts from a handful of X accounts via a
 * configurable Nitter instance. Everything is normalised into a single
 * `NewsItem[]` sorted newest-first. All network work is best-effort: a feed that
 * times out or errors is simply skipped so the widget always renders.
 */

export type NewsType = "news" | "tweet";

export interface NewsItem {
  id: string;
  title: string;
  url: string;
  source: string;
  category: string;
  type: NewsType;
  /** ISO-8601 timestamp, or null when the feed omits a usable date. */
  publishedAt: string | null;
  /** Feed-supplied summary/description, plain text, or null. Powers the
   * in-app preview card (owner ruling 2026-08-26) — never the full article. */
  summary: string | null;
  /** Feed-supplied illustration (https only), or null. */
  image: string | null;
}

interface FeedSource {
  name: string;
  url: string;
  category: string;
  type: NewsType;
}

/** Reputable, key-free crypto RSS feeds. */
const NEWS_SOURCES: FeedSource[] = [
  { name: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/", category: "Crypto", type: "news" },
  { name: "Cointelegraph", url: "https://cointelegraph.com/rss", category: "Crypto", type: "news" },
  { name: "Decrypt", url: "https://decrypt.co/feed", category: "Web3", type: "news" },
  { name: "The Defiant", url: "https://thedefiant.io/api/feed", category: "DeFi", type: "news" },
  { name: "Bitcoin Magazine", url: "https://bitcoinmagazine.com/.rss/full/", category: "Bitcoin", type: "news" },
];

/**
 * Optional X/Twitter sources. Requires a reachable Nitter instance because X's
 * official API is paid/gated. Configure via env:
 *   NITTER_BASE_URL=https://nitter.net
 *   NEWS_X_ACCOUNTS=Cointelegraph,WatcherGuru,cz_binance,VitalikButerin
 * When NITTER_BASE_URL is unset, no tweets are fetched (graceful no-op).
 */
function xSources(): FeedSource[] {
  const base = process.env.NITTER_BASE_URL?.replace(/\/+$/, "");
  if (!base) return [];
  const accounts = (
    process.env.NEWS_X_ACCOUNTS || "Cointelegraph,WatcherGuru,cz_binance,VitalikButerin"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return accounts.map((a) => ({
    name: `@${a}`,
    url: `${base}/${a}/rss`,
    category: "X",
    type: "tweet" as const,
  }));
}

async function fetchText(url: string, timeoutMs = 6000): Promise<string | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; NestNewsBot/1.0; +https://nest)",
        Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
      },
      cache: "no-store",
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function decodeEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#0?39;|&#x27;/gi, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

function extractTag(block: string, name: string): string | null {
  const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  return m ? m[1] : null;
}

function isoOrNull(raw: string | null): string | null {
  if (!raw) return null;
  const t = Date.parse(decodeEntities(raw));
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const SUMMARY_MAX = 320;

/** Plain-text summary out of an item's description/content, or null. */
function extractSummary(block: string): string | null {
  const raw =
    extractTag(block, "description") ??
    extractTag(block, "content:encoded") ??
    extractTag(block, "summary") ??
    extractTag(block, "content");
  if (!raw) return null;
  const text = decodeEntities(raw);
  if (!text) return null;
  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}…` : text;
}

/** First https image the item carries (media:content / enclosure / inline
 * <img>), or null. Feeds are untrusted input: https URLs only, nothing else. */
function extractImage(block: string): string | null {
  // Feeds ship description HTML both raw-in-CDATA and entity-encoded; a
  // shallow entity pass exposes the encoded <img> tags to the same regexes.
  const unescaped = block
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
  const candidates = [
    block.match(/<media:content[^>]*url="([^"]+)"/i)?.[1],
    block.match(/<media:thumbnail[^>]*url="([^"]+)"/i)?.[1],
    block.match(/<enclosure[^>]*type="image\/[^"]*"[^>]*url="([^"]+)"/i)?.[1],
    block.match(/<enclosure[^>]*url="([^"]+\.(?:png|jpe?g|gif|webp))"/i)?.[1],
    unescaped.match(/<img[^>]*src="([^"]+)"/i)?.[1],
  ];
  for (const c of candidates) {
    if (!c) continue;
    const url = decodeEntities(c);
    if (/^https:\/\//i.test(url)) return url;
  }
  return null;
}

function parseFeed(xml: string, src: FeedSource): NewsItem[] {
  // Supports both RSS <item> and Atom <entry> blocks.
  const blocks =
    xml.match(/<item\b[\s\S]*?<\/item>/gi) ??
    xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ??
    [];

  const out: NewsItem[] = [];
  for (const block of blocks.slice(0, 15)) {
    const title = decodeEntities(extractTag(block, "title") ?? "");
    let link = decodeEntities(extractTag(block, "link") ?? "");
    if (!link) {
      const href = block.match(/<link[^>]*href="([^"]+)"/i);
      if (href) link = href[1];
    }
    if (!title || !link) continue;

    const publishedAt =
      isoOrNull(extractTag(block, "pubDate")) ??
      isoOrNull(extractTag(block, "published")) ??
      isoOrNull(extractTag(block, "updated")) ??
      isoOrNull(extractTag(block, "dc:date"));

    out.push({
      id: link,
      title: title.length > 200 ? title.slice(0, 197) + "…" : title,
      url: link,
      source: src.name,
      category: src.category,
      type: src.type,
      publishedAt,
      summary: extractSummary(block),
      image: extractImage(block),
    });
  }
  return out;
}

/** Aggregate, dedupe and sort all sources newest-first. */
export async function fetchNews(limit = 40): Promise<NewsItem[]> {
  const sources = [...NEWS_SOURCES, ...xSources()];

  const results = await Promise.all(
    sources.map(async (src) => {
      const xml = await fetchText(src.url);
      return xml ? parseFeed(xml, src) : [];
    })
  );

  const seen = new Set<string>();
  const deduped: NewsItem[] = [];
  for (const item of results.flat()) {
    const key = item.url || item.title;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }

  deduped.sort(
    (a, b) =>
      (a.publishedAt ? Date.parse(a.publishedAt) : 0) <
      (b.publishedAt ? Date.parse(b.publishedAt) : 0)
        ? 1
        : -1
  );

  return deduped.slice(0, limit);
}
