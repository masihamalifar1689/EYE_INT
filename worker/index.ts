// Cloudflare Worker for the published site.
// Serves the built SPA assets and a lean feed API under /make-server-a2e7e82a
// so RSS sources are fetched and extracted on the edge (the static host alone
// has no server routes).
import { SEED_FEEDS } from "../src/app/feedsData";
import { INTL_FEEDS } from "../src/app/internationalFeeds";
import { EXPANDED_FEEDS } from "../src/app/expandedFeeds";
import { handleAiRoute } from "./ai";
import {
  parseFeedXml,
  stripHtml,
  contentSig,
  safeDateMs,
  buildGoogleNewsFallbackUrls,
  type ParsedFeedItem,
} from "../supabase/functions/server/feedParser";

const BASE = "/make-server-a2e7e82a";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const POOL_URL = "https://kian.internal/articles-pool-v2";
const POOL_TTL_MS = 20 * 60 * 1000;
const CACHE_CAP = 800;
const BATCH = 12;
const CONCURRENCY = 8;
const FEED_TIMEOUT_MS = 6000;
const MAX_FALLBACKS = 0;

type Feed = { id: string; url: string; name: string; icon: string; category: string };
type PoolItem = ParsedFeedItem & {
  source: string;
  sourceIcon: string;
  category: string;
  tags: string[];
  readTime: string;
};
type Pool = {
  ts: number;
  updatedAt: number;
  cursor: number;
  items: PoolItem[];
  status: Record<string, { ok: boolean; error?: string; lastOk?: number; lastFail?: number; lastTry?: number }>;
};

function feedIdForUrl(url: string): string {
  let h = 5381;
  for (let i = 0; i < url.length; i++) h = ((h << 5) + h + url.charCodeAt(i)) >>> 0;
  return "f" + h.toString(36);
}

const normUrl = (u: string) =>
  String(u || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");

// Build the source catalog once per isolate: domestic first, then tested
// expanded sources (most active first), then legacy international list.
function buildCatalog(): Feed[] {
  const rows: { url: string; name: string; icon: string; category: string }[] = [];
  for (const f of SEED_FEEDS) {
    rows.push({ url: f.url, name: f.name, icon: "📰", category: `داخلی · ${f.category}` });
  }
  for (const f of EXPANDED_FEEDS) {
    rows.push({
      url: f.url,
      name: f.name,
      icon: f.country === "Iran" ? "🇮🇷" : "🌐",
      category: f.country === "Iran" ? `داخلی · ${f.type}` : `بین‌الملل · ${f.region} · ${f.type}`,
    });
  }
  for (const f of INTL_FEEDS) {
    rows.push({
      url: f.url,
      name: f.nameFa || f.name,
      icon: f.flag || "🌐",
      category: `بین‌الملل · ${f.countryName} · ${f.categoryFa}`,
    });
  }
  const seen = new Set<string>();
  const out: Feed[] = [];
  for (const r of rows) {
    if (!r.url || !/^https?:\/\//i.test(r.url)) continue;
    const key = normUrl(r.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: feedIdForUrl(r.url), ...r });
  }
  return out;
}

let catalogCache: Feed[] | null = null;
let extraFeeds: Feed[] = [];
function catalog(): Feed[] {
  if (!catalogCache) catalogCache = buildCatalog();
  return extraFeeds.length ? [...catalogCache, ...extraFeeds] : catalogCache;
}

// ---------- pool (D1 persistent + in-memory fallback) ----------
let memPool: Pool | null = null;
let dbReady: Promise<boolean> | null = null;

function emptyPool(): Pool {
  return { ts: 0, updatedAt: 0, cursor: 0, items: [], status: {} };
}

async function ensureDb(env: any): Promise<boolean> {
  if (!env?.DB) return false;
  if (!dbReady) {
    dbReady = (async () => {
      try {
        await env.DB.prepare("CREATE TABLE IF NOT EXISTS kian_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)").run();
        return true;
      } catch (e) {
        console.log("D1 init error:", String(e));
        return false;
      }
    })();
  }
  return dbReady;
}

async function loadPool(env: any): Promise<Pool> {
  // D1 is the shared source of truth between isolates; memory alone is not reliable.
  try {
    if (await ensureDb(env)) {
      const row = await env.DB.prepare("SELECT v FROM kian_kv WHERE k = ?").bind("pool").first();
      if (row?.v) {
        const p = JSON.parse(row.v) as Pool;
        if (p && Array.isArray(p.items)) {
          memPool = p;
          return p;
        }
      }
      memPool = emptyPool();
      return memPool;
    }
  } catch (e) {
    console.log("D1 loadPool error:", String(e));
  }
  if (memPool) return memPool;
  try {
    if (typeof caches !== "undefined" && (caches as any).default) {
      const res = await (caches as any).default.match(new Request(POOL_URL));
      if (res) {
        const p = (await res.json()) as Pool;
        if (p && Array.isArray(p.items)) {
          memPool = p;
          return p;
        }
      }
    }
  } catch { /* ignore */ }
  memPool = emptyPool();
  return memPool;
}

async function savePool(env: any, pool: Pool): Promise<void> {
  memPool = pool;
  const body = JSON.stringify(pool);
  try {
    if (await ensureDb(env)) {
      await env.DB.prepare(
        "INSERT INTO kian_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      ).bind("pool", body).run();
      return;
    }
  } catch (e) {
    console.log("D1 savePool error:", String(e));
  }
  try {
    if (typeof caches !== "undefined" && (caches as any).default) {
      await (caches as any).default.put(
        new Request(POOL_URL),
        new Response(body, {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${Math.floor(POOL_TTL_MS / 1000)}`,
          },
        }),
      );
    }
  } catch { /* ignore */ }
}

// ---------- fetch + parse ----------
async function fetchXml(url: string, timeoutMs: number): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: ctrl.signal,
      headers: {
        "User-Agent": UA,
        Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (!text || text.length < 80) throw new Error("empty feed");
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFeed(feed: Feed): Promise<PoolItem[]> {
  let primaryErr: unknown = null;
  try {
    const xml = await fetchXml(feed.url, FEED_TIMEOUT_MS);
    const items = parseFeedXml(xml, feed.url, feed.id);
    if (items.length) return enrich(items, feed);
    primaryErr = new Error("empty feed items");
  } catch (e) {
    primaryErr = e;
  }
  // Fallback: Google News RSS for the same outlet when the origin blocks edge IPs.
  const fallbacks = MAX_FALLBACKS > 0 ? buildGoogleNewsFallbackUrls(feed.url).slice(0, MAX_FALLBACKS) : [];
  for (const fb of fallbacks) {
    try {
      const xml = await fetchXml(fb, 3500);
      const items = parseFeedXml(xml, feed.url, feed.id);
      if (items.length) return enrich(items, feed);
    } catch { /* next */ }
  }
  throw primaryErr instanceof Error ? primaryErr : new Error(String(primaryErr || "feed fetch failed"));
}

function enrich(items: ParsedFeedItem[], feed: Feed): PoolItem[] {
  return items.slice(0, 12).map((it) => ({
    ...it,
    id: it.id,
    feedId: feed.id,
    content: String(it.content || "").slice(0, 1500),
    preview: String(it.preview || "").slice(0, 280),
    source: feed.name || it.source,
    sourceIcon: feed.icon || "📡",
    category: feed.category || "",
    tags: [],
    readTime: `${Math.max(1, Math.ceil((it.content || "").length / 800))} دقیقه`,
  }));
}

async function refreshFeeds(pool: Pool, targets: Feed[], deadline: number): Promise<number> {
  let refreshed = 0;
  let idx = 0;
  let fallbacksUsed = 0;
  const map = new Map(pool.items.map((it) => [it.id, it]));
  async function worker() {
    while (idx < targets.length) {
      const feed = targets[idx++];
      if (Date.now() > deadline) break;
      try {
        let items: PoolItem[];
        try {
          items = await fetchFeed(feed);
        } catch (e) {
          if (fallbacksUsed >= MAX_FALLBACKS) throw e;
          fallbacksUsed++;
          throw e;
        }
        pool.status[feed.id] = { ok: true, lastOk: Date.now(), lastTry: Date.now() };
        refreshed++;
        for (const it of items) map.set(it.id, it);
      } catch (e) {
        const msg = String((e as any)?.message || e).slice(0, 160);
        pool.status[feed.id] = { ok: false, error: msg, lastFail: Date.now(), lastTry: Date.now() };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));
  const merged = [...map.values()].sort((a, b) => safeDateMs(b.date) - safeDateMs(a.date));
  pool.items = merged.slice(0, CACHE_CAP);
  pool.updatedAt = Date.now();
  pool.ts = pool.updatedAt;
  return refreshed;
}

// ---------- handlers ----------
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

async function handleApi(request: Request, env: any, ctx: any): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.slice(BASE.length) || "/";
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      },
    });
  }

  if (path === "/health") return json({ status: "ok", feeds: catalog().length });

  if (path.startsWith("/ai/")) {
    const aiRes = await handleAiRoute(path, request, env, url);
    if (aiRes) return aiRes;
  }

  if (path === "/feeds" && method === "GET") return json({ feeds: catalog() });

  if (path === "/feeds" && method === "POST") {
    try {
      const body: any = await request.json();
      let u = String(body?.url || "").trim();
      if (!/^https?:\/\//i.test(u)) u = "https://" + u;
      const existing = catalog().find((f) => normUrl(f.url) === normUrl(u));
      if (existing) return json({ feed: existing });
      const feed: Feed = {
        id: feedIdForUrl(u),
        url: u,
        name: body?.name || u,
        icon: body?.icon || "📡",
        category: body?.category || "سایر",
      };
      extraFeeds.push(feed);
      return json({ feed });
    } catch (e) {
      return json({ error: String(e) }, 400);
    }
  }

  if (path === "/feeds/bulk" && method === "POST") {
    try {
      const body: any = await request.json();
      const incoming = Array.isArray(body?.feeds) ? body.feeds : [];
      const all = catalog();
      const have = new Set(all.map((f) => normUrl(f.url)));
      let added = 0;
      for (const it of incoming) {
        if (!it?.url || have.has(normUrl(it.url))) continue;
        have.add(normUrl(it.url));
        extraFeeds.push({
          id: feedIdForUrl(it.url),
          url: it.url,
          name: it.name || it.url,
          icon: it.icon || "📡",
          category: it.category || "",
        });
        added++;
      }
      return json({ added, total: catalog().length });
    } catch (e) {
      return json({ error: String(e) }, 400);
    }
  }

  if (path === "/feeds/clear" && method === "POST") return json({ ok: true });
  if (path.startsWith("/feeds/") && method === "DELETE") return json({ ok: true });

  if (path === "/feeds/status" && method === "GET") {
    const pool = await loadPool(env);
    return json({ status: pool.status });
  }

  if (path === "/feeds/prune" && method === "POST") {
    const all = catalog();
    return json({ ok: true, checked: 0, removed: 0, removedList: [], total: all.length, remaining: 0 });
  }

  if (path === "/article/extract" && method === "GET") {
    const target = url.searchParams.get("url") || "";
    if (!/^https?:\/\//i.test(target)) return json({ error: "valid url required" }, 400);
    try {
      const res = await fetch(target, { headers: { "User-Agent": UA }, redirect: "follow" });
      const html = await res.text();
      const titleMatch =
        html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i) ||
        html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const imageMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i);
      const body = html
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<(nav|header|footer|aside)[\s\S]*?<\/\1>/gi, " ");
      const paras = Array.from(body.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi))
        .map((m) => stripHtml(m[1]))
        .filter((t) => t.length > 40);
      return json({
        title: stripHtml(titleMatch?.[1] || ""),
        content: paras.join("\n\n").slice(0, 8000),
        image: imageMatch?.[1] || undefined,
      });
    } catch (e) {
      return json({ error: `استخراج متن کامل شکست خورد: ${String(e)}` }, 500);
    }
  }

  if (path === "/articles" && method === "GET") {
    const all = catalog();
    const pool = await loadPool(env);
    const limitParam = Math.min(Math.max(Number(url.searchParams.get("limit") || "60") || 60, 1), 600);
    const offsetParam = Math.max(Number(url.searchParams.get("offset") || "0") || 0, 0);
    const feedIdParam = url.searchParams.get("feedId");
    const categoryParam = url.searchParams.get("category");

    let targets: Feed[] = [];
    let refreshed = 0;
    if (feedIdParam) {
      targets = all.filter((f) => f.id === feedIdParam);
    } else if (categoryParam) {
      const q = categoryParam.toLowerCase();
      targets = all.filter(
        (f) => f.category.toLowerCase().includes(q) && !(pool.status[f.id]?.lastTry && Date.now() - pool.status[f.id].lastTry! < 10 * 60 * 1000),
      );
    } else {
      // Rotate through the catalog; skip feeds that failed in the last 10 minutes.
      const usable = all.filter(
        (f) => !(pool.status[f.id]?.ok === false && pool.status[f.id]?.lastFail && Date.now() - pool.status[f.id].lastFail! < 10 * 60 * 1000),
      );
      const n = usable.length || 1;
      const start = pool.cursor % n;
      for (let i = 0; i < Math.min(BATCH, n); i++) targets.push(usable[(start + i) % n]);
      pool.cursor = (start + targets.length) % n;
    }

    // Avoid hammering the same batch on rapid consecutive loads.
    const recentlyFetched = !feedIdParam && !categoryParam && Date.now() - pool.updatedAt < 10000 && pool.items.length > 0;
    if (targets.length && !recentlyFetched) {
      const batch = targets.slice(0, BATCH);
      if (!feedIdParam && !categoryParam && pool.items.length > 0 && ctx?.waitUntil) {
        // Serve the existing pool right away; extend it from the next batch in the background.
        pool.updatedAt = Date.now();
        ctx.waitUntil(
          refreshFeeds(pool, batch, Date.now() + 9000)
            .then(() => savePool(env, pool))
            .catch(() => {}),
        );
      } else {
        refreshed = await refreshFeeds(pool, batch, Date.now() + 9000);
        await savePool(env, pool);
      }
    }

    const feedIds = new Set(all.map((f) => f.id));
    let scoped: PoolItem[] = pool.items.filter((it) => feedIds.has(it.feedId));
    if (feedIdParam) scoped = scoped.filter((it) => it.feedId === feedIdParam);
    else if (categoryParam) {
      const q = categoryParam.toLowerCase();
      scoped = scoped.filter((it) => String(it.category || "").toLowerCase().includes(q) || targets.some((f) => f.id === it.feedId));
    }
    if (!feedIdParam) {
      const seen = new Set<string>();
      scoped = scoped.filter((it) => {
        const sig = contentSig(it.title, it.link);
        if (seen.has(sig)) return false;
        seen.add(sig);
        return true;
      });
    }
    const total = scoped.length;
    const page = scoped.slice(offsetParam, offsetParam + limitParam).map((it) => ({ ...it, read: false, starred: false }));

    // Only return status for feeds present in the catalog to keep the payload small.
    const status: Pool["status"] = {};
    for (const [k, v] of Object.entries(pool.status)) {
      if (v.ok) status[k] = v;
    }
    return json({ articles: page, feedsCount: all.length, fetched: refreshed, total, status });
  }

  return json({ error: "not found", path }, 404);
}

export default {
  async fetch(request: Request, env: any, ctx?: any): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith(BASE + "/") || url.pathname === BASE) {
      try {
        return await handleApi(request, env, ctx);
      } catch (e) {
        return json({ error: String((e as any)?.message || e) }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
