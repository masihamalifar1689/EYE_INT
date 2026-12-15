import { api } from "./api";
import { SEED_FEEDS } from "./feedsData";
import { INTL_FEEDS } from "./internationalFeeds";
import { EXPANDED_FEEDS } from "./expandedFeeds";

// One-time authoritative reseed of the media directory from the bundled CSV
// (src/imports/media_rss_directory_iran_expanded_2026-07-17.csv) plus the
// validated international feed set (src/app/expandedFeeds.ts).
// Bumping this version merges the full list into the existing feed list
// (updates existing rows by URL and adds new verified sources).
export const DIRECTORY_VERSION = "media-directory-2026-12-15-v4";
const LS_KEY = "kian.mediaDirectory.version";
// Legacy first-run flag used by InternationalNewsScreen — set it so the old
// per-screen importer becomes a no-op after the global reseed.
const LEGACY_INTL_KEY = "kian.mobile.intlFeedsImported.v1";

const normUrl = (u: string) =>
  String(u || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");

export function directorySeeded(): boolean {
  try { return localStorage.getItem(LS_KEY) === DIRECTORY_VERSION; } catch { return false; }
}

// Build the full payload: domestic first, then international.
export function buildDirectoryPayload(): { url: string; name: string; icon?: string; category?: string }[] {
  const domestic = SEED_FEEDS.map(f => ({
    url: f.url,
    name: f.name,
    icon: "📰",
    category: `داخلی · ${f.category}`,
  }));
  const international = INTL_FEEDS.map(f => ({
    url: f.url,
    name: f.nameFa || f.name,
    icon: f.flag || "🌐",
    category: `بین‌الملل · ${f.countryName} · ${f.categoryFa}`,
  }));
  // Expanded directory: every URL was tested live and returned a valid RSS/Atom feed.
  // Grouped as news sources by region and type (Iranian outlets under داخلی).
  const expanded = EXPANDED_FEEDS.map(f => ({
    url: f.url,
    name: f.name,
    icon: f.country === "Iran" ? "🇮🇷" : "🌐",
    category: f.country === "Iran"
      ? `داخلی · ${f.type}`
      : `بین‌الملل · ${f.region} · ${f.type}`,
  }));
  // Dedupe by normalized url (earlier groups win on collision).
  const seen = new Set<string>();
  const out: { url: string; name: string; icon?: string; category?: string }[] = [];
  for (const item of [...domestic, ...international, ...expanded]) {
    if (!item.url) continue;
    const key = normUrl(item.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

// Guard against concurrent runs (React StrictMode double-invokes mount effects,
// and multiple screens may trigger a seed) — a clear() racing a bulkAdd() would
// corrupt the feed list and abort in-flight requests.
let inFlight: Promise<number> | null = null;

/**
 * Merge the full directory into the feed list. Runs at most once per
 * DIRECTORY_VERSION. Returns the number of feeds sent to the server
 * (0 if skipped).
 */
export function seedMediaDirectory(opts: { force?: boolean } = {}): Promise<number> {
  if (!opts.force && directorySeeded()) return Promise.resolve(0);
  if (inFlight) return inFlight;
  inFlight = doSeed(!!opts.force).finally(() => { inFlight = null; });
  return inFlight;
}

async function doSeed(force = false): Promise<number> {
  const payload = buildDirectoryPayload();

  // 1) Remove every existing source/link only when forcing a full reseed.
  if (force) {
    await api.clearFeeds();
  }

  // 2) Bulk-add in chunks to stay within request-size limits. The server
  //    updates rows with a matching URL and appends new ones, so this also
  //    works as a merge for users who already have the older directory.
  const CHUNK = 100;
  let added = 0;
  for (let i = 0; i < payload.length; i += CHUNK) {
    const slice = payload.slice(i, i + CHUNK);
    try {
      await api.bulkAdd(slice);
      added += slice.length;
    } catch (e) {
      console.log(`seedMediaDirectory bulkAdd chunk ${i}-${i + slice.length} failed:`, e);
      throw e;
    }
  }

  try {
    localStorage.setItem(LS_KEY, DIRECTORY_VERSION);
    localStorage.setItem(LEGACY_INTL_KEY, "1");
  } catch { /* ignore storage errors */ }

  return added;
}
