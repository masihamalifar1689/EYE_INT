// Full-text article extraction for the edge.
//
// Goal: given one article URL, return only the readable body text from that
// same source. The cascade below tries the cheapest and most reliable method
// first, and falls back only when the result is thin:
//
//   1. D1 + memory cache (no network, instant on repeat views)
//   2. JSON-LD `articleBody` (most news sites publish the whole body there)
//   3. Mozilla Readability on a linkedom DOM (the Firefox reader engine)
//   4. <article> / itemprop=articleBody / paragraph-density heuristics
//   5. The page's AMP version, when the main page is a teaser
//   6. Jina Reader (r.jina.ai) as a last resort for blocked or JS-only pages
//
// Everything stays plain text, so nothing unsafe reaches the UI.

import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom/worker";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const CACHE_PREFIX = "article:v3:";
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MEM_CAP = 60;
const MAX_HTML = 700_000;
const MAX_OUT = 24_000;
const MIN_GOOD = 700; // below this a result counts as "thin"
const FETCH_TIMEOUT_MS = 9_000;
const READER_TIMEOUT_MS = 8_000;

export type ExtractedArticle = {
  title: string;
  content: string;
  image?: string;
  byline?: string;
  chars: number;
  method: "jsonld" | "readability" | "markup" | "density" | "amp" | "reader";
  cached?: boolean;
};

type Partial_ = Omit<ExtractedArticle, "chars"> & { chars?: number };

// ---------- small helpers ----------

function hashKey(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function decodeEntities(s: string): string {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&zwnj;/gi, "\u200c")
    .replace(/&zwj;/gi, "\u200d")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, c) => safeChr(parseInt(c, 16)))
    .replace(/&#(\d+);/g, (_, c) => safeChr(Number(c)));
}

function safeChr(n: number): string {
  try {
    return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : " ";
  } catch {
    return " ";
  }
}

function toText(html: string): string {
  return decodeEntities(
    String(html || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|h[1-6]|li|blockquote|section|article)>/gi, "\n\n")
      .replace(/<[^>]+>/g, " "),
  );
}

// Boilerplate lines that appear inside bodies (share prompts, credits, ads…).
const NOISE = [
  /^(advertisement|تبلیغات|آگهی)$/i,
  /^(share|share this|share on|follow us|subscribe|newsletter)\b/i,
  /^(read more|related|more from|see also)\b/i,
  /^(اشتراک\s*گذاری|به\s*اشتراک\s*بگذارید|دنبال\s*کنید|کانال\s*تلگرام|تلگرام|واتساپ|اینستاگرام)/,
  /^(کد\s*خبر|خبرگزاری\s*\S+\s*[-–|]\s*)$/,
  /^(عکس|تصویر|فیلم|ویدیو)\s*[:：]\s*$/,
  /^(copyright|©|all rights reserved)\b/i,
  /^(author|by)\s*[:：]\s*$/i,
  /preferred sources|part of your everyday|download (our|the) app|follow us on/i,
  /^(tags?|topics?|دسته\s*بندی|برچسب\s*ها)\s*[:：]/i,
];

// Inline scripts sometimes survive tag stripping; drop lines that are code.
function looksLikeCode(line: string): boolean {
  if (!/[{};]/.test(line)) return false;
  return /(function\s*\(|=>|\bvar\s|\blet\s|\bconst\s|window\.|document\.|typeof\s|!==|===)/.test(line);
}

function isNoiseLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (t.length < 25 && NOISE.some((re) => re.test(t))) return true;
  return false;
}

function dedupeParas(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const p = raw.replace(/\s+/g, " ").trim();
    if (!p || p.length < 40) continue;
    if (isNoiseLine(p) || looksLikeCode(p)) continue;
    const key = p.slice(0, 120).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/** Turn any text blob (textContent, plain text) into clean paragraphs. */
function toParagraphs(text: string, title?: string): string {
  const cleanTitle = (title || "").replace(/\s+/g, " ").trim().toLowerCase();
  let paras = dedupeParas(String(text || "").split(/\n{1,}/));
  if (cleanTitle && paras[0] && paras[0].toLowerCase().replace(/\s+/g, " ").trim() === cleanTitle) {
    paras = paras.slice(1);
  }
  let out = paras.join("\n\n");
  if (out.length > MAX_OUT) out = out.slice(0, MAX_OUT).replace(/\s+\S*$/, "") + " …";
  return out;
}

// ---------- cache ----------

const memCache = new Map<string, { at: number; data: ExtractedArticle }>();

function cacheGetMem(url: string): ExtractedArticle | null {
  const hit = memCache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    memCache.delete(url);
    return null;
  }
  return { ...hit.data, cached: true };
}

function cacheSetMem(url: string, data: ExtractedArticle): void {
  if (memCache.size >= MEM_CAP) {
    const oldest = memCache.keys().next().value;
    if (oldest) memCache.delete(oldest);
  }
  memCache.set(url, { at: Date.now(), data });
}

let dbReady: Promise<boolean> | null = null;
async function dbReadyFor(env: any): Promise<boolean> {
  if (!env?.DB) return false;
  if (!dbReady) {
    dbReady = (async () => {
      try {
        await env.DB.prepare(
          "CREATE TABLE IF NOT EXISTS kian_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
        ).run();
        return true;
      } catch {
        return false;
      }
    })();
  }
  return dbReady;
}

async function cacheGetDb(env: any, url: string): Promise<ExtractedArticle | null> {
  try {
    if (!(await dbReadyFor(env))) return null;
    const key = CACHE_PREFIX + hashKey(url);
    const row = await env.DB.prepare("SELECT v FROM kian_kv WHERE k = ?").bind(key).first();
    if (!row?.v) return null;
    const parsed = JSON.parse(String(row.v)) as { at: number; data: ExtractedArticle };
    if (!parsed?.data?.content || Date.now() - (parsed.at || 0) > CACHE_TTL_MS) return null;
    return { ...parsed.data, cached: true };
  } catch {
    return null;
  }
}

async function cacheSetDb(env: any, url: string, data: ExtractedArticle): Promise<void> {
  try {
    if (!(await dbReadyFor(env))) return;
    const key = CACHE_PREFIX + hashKey(url);
    const body = JSON.stringify({ at: Date.now(), data });
    await env.DB.prepare(
      "INSERT INTO kian_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
    )
      .bind(key, body)
      .run();
  } catch {
    /* cache is best-effort */
  }
}

// ---------- network ----------

async function fetchWithTimeout(url: string, ms: number, accept: string): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: ctrl.signal,
      headers: {
        "User-Agent": UA,
        Accept: accept,
        "Accept-Language": "fa,en-US;q=0.8,en;q=0.7,ar;q=0.5",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function fetchHtml(url: string): Promise<string> {
  return fetchWithTimeout(url, FETCH_TIMEOUT_MS, "text/html,application/xhtml+xml");
}

function trimHtml(html: string): string {
  return html.length > MAX_HTML ? html.slice(0, MAX_HTML) : html;
}

function metaContent(html: string, prop: string): string | undefined {
  const re = new RegExp(
    `<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']+)`,
    "i",
  );
  const alt = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${prop}["']`,
    "i",
  );
  const m = html.match(re) || html.match(alt);
  return m?.[1] ? decodeEntities(m[1]).trim() : undefined;
}

// ---------- extractors ----------

type Raw = { title?: string; body: string; image?: string; byline?: string };

/** 1. schema.org articleBody — cheapest and often the complete text. */
function fromJsonLd(html: string): Raw | null {
  const blocks = html.matchAll(
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  );
  let best: Raw | null = null;
  for (const block of blocks) {
    let data: any;
    try {
      data = JSON.parse(decodeEntities(block[1]).trim());
    } catch {
      continue;
    }
    const queue: any[] = Array.isArray(data) ? [...data] : [data];
    while (queue.length) {
      const node = queue.shift();
      if (!node || typeof node !== "object") continue;
      if (Array.isArray(node["@graph"])) queue.push(...node["@graph"]);
      for (const [k, v] of Object.entries(node)) {
        if (k === "@graph") continue;
        if (v && typeof v === "object") queue.push(v);
      }
      const types = ([] as string[]).concat(node["@type"] || []).map(String);
      const isArticle = types.some((t) => /article|posting|report/i.test(t));
      const body = typeof node.articleBody === "string" ? node.articleBody : "";
      if (isArticle && body.length >= 400) {
        const paras = toParagraphs(toText(body), typeof node.headline === "string" ? node.headline : undefined);
        if (paras.length > (best?.body.length || 0)) {
          best = {
            title: typeof node.headline === "string" ? decodeEntities(node.headline).trim() : undefined,
            body: paras,
            image: typeof node.image === "string" ? node.image : node.image?.url,
            byline: typeof node.author === "string" ? node.author : node.author?.name,
          };
        }
      }
    }
  }
  return best;
}

/** 2. Mozilla Readability on a linkedom DOM. */
function fromReadability(html: string, url: string): Raw | null {
  let doc: any;
  try {
    ({ document: doc } = parseHTML(trimHtml(html)) as any);
  } catch {
    return null;
  }
  // Give lazy-loaded images a real source so the reader can pick a lead image.
  try {
    for (const img of doc.querySelectorAll("img[data-src], img[data-original], img[data-lazy-src]")) {
      const src = img.getAttribute("data-src") || img.getAttribute("data-original") || img.getAttribute("data-lazy-src");
      if (src) img.setAttribute("src", src);
    }
  } catch {
    /* ignore */
  }
  let parsed: any;
  try {
    parsed = new Readability(doc, { charThreshold: 200, keepClasses: false }).parse();
  } catch {
    return null;
  }
  if (!parsed?.textContent) return null;
  return {
    title: parsed.title || undefined,
    body: toParagraphs(String(parsed.textContent), parsed.title),
    image: parsed.image || undefined,
    byline: parsed.byline || undefined,
  };
}

/** 3a. Explicit markup containers. */
function fromMarkup(html: string): Raw | null {
  const candidates: string[] = [];
  const clean = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ");
  const articleTag = clean.match(/<article[\s\S]*?<\/article>/i);
  if (articleTag) candidates.push(articleTag[0]);
  const itemprop = clean.match(
    /<[^>]+itemprop=["']articleBody["'][^>]*>([\s\S]*?)<\/[a-z]+>/i,
  );
  if (itemprop) candidates.push(itemprop[1]);
  const articleBody = clean.match(/<div[^>]+class=["'][^"']*article-?(?:body|content|text)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  if (articleBody) candidates.push(articleBody[1]);

  let best = "";
  for (const chunk of candidates) {
    const body = toParagraphs(toText(chunk));
    if (body.length > best.length) best = body;
  }
  return best.length >= 400 ? { body: best } : null;
}

/** 3b. Paragraph density: the classic "longest run of <p>" heuristic. */
function fromDensity(html: string): Raw | null {
  const scrubbed = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(nav|header|footer|aside|form|noscript|iframe)[\s\S]*?<\/\1>/gi, " ");
  const paras = Array.from(scrubbed.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)).map((m) => toText(m[1]));
  const body = toParagraphs(paras.join("\n\n"));
  return body.length >= 400 ? { body } : null;
}

/** 5. Jina Reader — renders the page and returns clean text. No key needed. */
async function fromReaderProxy(url: string): Promise<Raw | null> {
  try {
    const text = await fetchWithTimeout(
      `https://r.jina.ai/${url}`,
      READER_TIMEOUT_MS,
      "text/plain",
    );
    const body = String(text || "")
      .replace(/^Title:.*$/gim, "")
      .replace(/^URL Source:.*$/gim, "")
      .replace(/^Published Time:.*$/gim, "")
      .replace(/^Markdown Content:\s*$/gim, "")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/^\[[^\]]*\]\([^)]*\)\s*$/gm, "")
      .trim();
    const cleaned = toParagraphs(body);
    return cleaned.length >= 300 ? { body: cleaned } : null;
  } catch {
    return null;
  }
}

/** CDN JS-challenge pages contain no article, only a redirect script. */
function isChallengePage(html: string): boolean {
  if (html.length > 40_000) return false;
  return /Transferring to the website|Just a moment\.\.\.|cf-browser-verification|Checking your browser|در ﺣﺎل اﻧﺘﻘﺎل ﺑﻪ ﺳﺎﯾﺖ|در حال انتقال به سایت/i.test(
    html,
  );
}

function ampHref(html: string, base: string): string | null {
  const m = html.match(/<link[^>]+rel=["']amphtml["'][^>]+href=["']([^"']+)["']/i);
  if (!m?.[1]) return null;
  try {
    return new URL(decodeEntities(m[1]), base).toString();
  } catch {
    return null;
  }
}

function pickBest(list: (Raw | null)[]): Raw | null {
  let best: Raw | null = null;
  for (const item of list) {
    if (!item?.body) continue;
    if (!best || item.body.length > best.body.length) best = item;
  }
  return best;
}

// ---------- public API ----------

/**
 * Extract the readable full text of `target`. Reads and writes the shared
 * cache. Never throws: returns null when nothing usable was found.
 */
export async function extractArticle(
  target: string,
  env: any,
): Promise<ExtractedArticle | null> {
  const url = String(target || "").trim();

  const mem = cacheGetMem(url);
  if (mem) return mem;
  const db = await cacheGetDb(env, url);
  if (db) {
    cacheSetMem(url, db);
    return db;
  }

  let html = "";
  let fetchError: unknown = null;
  try {
    html = await fetchHtml(url);
  } catch (e) {
    fetchError = e;
  }

  let result: Partial_ | null = null;
  if (html && isChallengePage(html)) html = "";
  if (html) {
    const jsonld = fromJsonLd(html);
    if (jsonld && jsonld.body.length >= 1200) {
      result = { title: jsonld.title || "", content: jsonld.body, image: jsonld.image, byline: jsonld.byline, method: "jsonld" };
    } else {
      const readable = fromReadability(html, url);
      const markup = fromMarkup(html);
      const density = fromDensity(html);
      let best = pickBest([readable, markup, density, jsonld]);
      // Readability is the cleanest extractor; keep a longer heuristic result
      // only when it adds a lot of real text (Readability may miss a section).
      if (readable && best && best !== readable && readable.body.length >= best.body.length * 0.6) {
        best = readable;
      }
      if (best) {
        const method: ExtractedArticle["method"] =
          best === readable ? "readability" : best === markup ? "markup" : best === density ? "density" : "jsonld";
        result = { title: best.title || "", content: best.body, image: best.image, byline: best.byline, method };
      }
    }

    const titleFromMeta = decodeEntities(metaContent(html, "og:title") || "").trim();
    const imageFromMeta = metaContent(html, "og:image");
    const siteFromMeta = decodeEntities(metaContent(html, "og:site_name") || "").trim();

    // The main page was a teaser: try its AMP twin before leaving the source.
    if ((!result || result.content.length < MIN_GOOD) && !fetchError) {
      const amp = ampHref(html, url);
      if (amp && amp !== url) {
        try {
          const ampHtml = await fetchHtml(amp);
          const ampBest = pickBest([fromReadability(ampHtml, amp), fromMarkup(ampHtml), fromDensity(ampHtml)]);
          if (ampBest && (!result || ampBest.body.length > result.content.length)) {
            result = {
              title: ampBest.title || titleFromMeta || "",
              content: ampBest.body,
              image: ampBest.image || imageFromMeta,
              byline: ampBest.byline,
              method: "amp",
            };
          }
        } catch {
          /* AMP is optional */
        }
      }
    }

    if (result) {
      result.title = result.title || titleFromMeta || siteFromMeta || "";
      result.image = result.image || imageFromMeta;
    }
  }

  // Still thin or the origin refused us: let a reader proxy do the work.
  if (!result || result.content.length < MIN_GOOD) {
    const proxied = await fromReaderProxy(url);
    if (proxied && (!result || proxied.body.length > result.content.length)) {
      result = {
        title: result?.title || "",
        content: proxied.body,
        image: result?.image,
        method: "reader",
      };
    }
  }

  if (!result || result.content.length < 200) return null;

  const final: ExtractedArticle = {
    title: (result.title || "").replace(/\s+/g, " ").trim(),
    content: result.content,
    image: result.image,
    byline: result.byline,
    chars: result.content.length,
    method: result.method || "readability",
  };

  cacheSetMem(url, final);
  await cacheSetDb(env, url, final);
  return final;
}
