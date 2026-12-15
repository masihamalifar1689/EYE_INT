// Edge AI routes for the published site (Workers). Mirrors the local server's
// AI contract: config, streaming assistant, translate, summarize, ask, digest.

const DEFAULT_AI_BASE = "https://jarvisai.to/v1";
const DEFAULT_AI_MODEL = "gpt-6-astra";

type ChatMsg = { role: "system" | "user" | "assistant"; content: string };
type ResolvedCfg = { key: string; base: string; displayBase: string; model: string; source: "user" | "default" };

let dbReady: Promise<boolean> | null = null;
async function ensureDb(env: any): Promise<boolean> {
  if (!env?.DB) return false;
  if (!dbReady) {
    dbReady = env.DB.prepare("CREATE TABLE IF NOT EXISTS kian_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
      .run()
      .then(() => true)
      .catch(() => false);
  }
  return dbReady;
}
async function dbGet(env: any, key: string): Promise<string | null> {
  try {
    if (!(await ensureDb(env))) return null;
    const row = await env.DB.prepare("SELECT v FROM kian_kv WHERE k = ?").bind(key).first();
    return row?.v ?? null;
  } catch {
    return null;
  }
}
async function dbSet(env: any, key: string, value: string): Promise<void> {
  try {
    if (!(await ensureDb(env))) return;
    await env.DB.prepare("INSERT INTO kian_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
      .bind(key, value)
      .run();
  } catch { /* ignore */ }
}
async function dbDel(env: any, key: string): Promise<void> {
  try {
    if (!(await ensureDb(env))) return;
    await env.DB.prepare("DELETE FROM kian_kv WHERE k = ?").bind(key).run();
  } catch { /* ignore */ }
}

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

function clampText(s: string, max = 6000): string {
  const v = String(s || "");
  return v.length <= max ? v : v.slice(0, max);
}

function normalizeAiBase(raw?: string): string {
  const b = String(raw || DEFAULT_AI_BASE).trim().replace(/\/+$/, "");
  if (!b) return DEFAULT_AI_BASE;
  return /\/v\d+$/i.test(b) ? b : `${b}/v1`;
}
function toDisplayBase(raw?: string): string {
  return normalizeAiBase(raw).replace(/\/v\d+\/?$/, "");
}

function defaultSettings(env: any) {
  const key = String(env?.AI_API_KEY || env?.AINATIVE_API_KEY || "").trim();
  const base = normalizeAiBase(String(env?.AI_BASE_URL || "").trim() || DEFAULT_AI_BASE);
  const model = String(env?.AI_MODEL || "").trim() || DEFAULT_AI_MODEL;
  return { key, base, displayBase: toDisplayBase(base), model };
}

const configKey = (u: string) => `ai:config:${u}`;

async function getAiConfig(env: any, userId: string): Promise<ResolvedCfg> {
  const d = defaultSettings(env);
  if (userId && userId !== "anon") {
    const raw = await dbGet(env, configKey(userId));
    if (raw) {
      try {
        const cfg = JSON.parse(raw);
        if (cfg?.apiKey && String(cfg.apiKey).trim()) {
          const base = normalizeAiBase(cfg.baseUrl || d.base);
          return {
            key: String(cfg.apiKey).trim(),
            base,
            displayBase: toDisplayBase(base),
            model: String(cfg.model || d.model).trim() || d.model,
            source: "user",
          };
        }
      } catch { /* ignore */ }
    }
  }
  return { ...d, source: "default" };
}

async function publicStatus(env: any, userId: string) {
  const d = defaultSettings(env);
  let cfg: any = null;
  if (userId && userId !== "anon") {
    const raw = await dbGet(env, configKey(userId));
    if (raw) { try { cfg = JSON.parse(raw); } catch { cfg = null; } }
  }
  const hasCustomKey = !!(cfg?.apiKey && String(cfg.apiKey).trim());
  return {
    hasKey: hasCustomKey || !!d.key,
    hasCustomKey,
    source: hasCustomKey ? "user" : "default",
    baseUrl: hasCustomKey ? toDisplayBase(cfg.baseUrl || d.base) : d.displayBase,
    model: hasCustomKey ? String(cfg.model || d.model).trim() || d.model : d.model,
    updatedAt: Number(cfg?.updatedAt) || Date.now(),
    defaultBase: d.displayBase,
    defaultModel: d.model,
  };
}

// ---------- upstream calls ----------
function parseSseLine(line: string): any | null {
  const trimmed = line.replace(/\r$/, "").trim();
  if (!trimmed.startsWith("data:")) return null;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") return null;
  try { return JSON.parse(payload); } catch { return null; }
}

async function pumpSse(res: Response, onEvt: (evt: any) => void) {
  const reader = res.body?.getReader();
  if (!reader) return;
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const evt = parseSseLine(line);
      if (evt) onEvt(evt);
      nl = buf.indexOf("\n");
    }
  }
  const tail = parseSseLine(buf);
  if (tail) onEvt(tail);
}

function responsesInput(messages: ChatMsg[]) {
  const instructions = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const input = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: [
        m.role === "assistant"
          ? { type: "output_text", text: m.content }
          : { type: "input_text", text: m.content },
      ],
    }));
  return { instructions, input };
}

async function aiChat(
  cfg: ResolvedCfg,
  messages: ChatMsg[],
  opts: { maxTokens?: number; temperature?: number; timeoutMs?: number } = {},
): Promise<string> {
  if (!cfg.key) throw new Error("کلید هوش مصنوعی تنظیم نشده است (نه کلید کاربر، نه کلید پیش‌فرض سرور)");
  const maxTokens = opts.maxTokens ?? 1024;
  const timeoutMs = opts.timeoutMs ?? 120000;
  const { instructions, input } = responsesInput(messages);

  if (/jarvisai\.to/i.test(cfg.base)) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${cfg.base}/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream", Authorization: `Bearer ${cfg.key}` },
        body: JSON.stringify({
          model: cfg.model,
          ...(instructions ? { instructions } : {}),
          input,
          stream: true,
          max_output_tokens: maxTokens,
        }),
        signal: ctrl.signal,
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(`AI upstream error ${res.status}: ${raw.slice(0, 400)}`);
      let delta = "";
      let completed = "";
      for (const line of raw.split(/\r?\n/)) {
        const evt = parseSseLine(line);
        if (!evt) continue;
        if (evt.type === "response.output_text.delta" && typeof evt.delta === "string") delta += evt.delta;
        else if (evt.type === "response.completed" || evt.type === "response.done") {
          for (const item of evt?.response?.output || []) {
            for (const part of item?.content || []) if (typeof part?.text === "string") completed += part.text;
          }
        } else if (evt.type === "response.failed" || evt.type === "error") {
          throw new Error(`AI upstream failed: ${evt?.response?.error?.message || evt?.error?.message || "unknown"}`);
        }
      }
      const out = (delta || completed).trim();
      if (!out) {
        try {
          const data = JSON.parse(raw);
          if (typeof data?.output_text === "string") return data.output_text.trim();
        } catch { /* ignore */ }
        throw new Error("AI upstream returned empty content");
      }
      return out;
    } finally {
      clearTimeout(timer);
    }
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${cfg.base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        max_tokens: maxTokens,
        temperature: opts.temperature ?? 0.3,
      }),
      signal: ctrl.signal,
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`AI upstream error ${res.status}: ${raw.slice(0, 400)}`);
    const data = JSON.parse(raw);
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === "string" && content.trim()) return content.trim();
    if (Array.isArray(content)) {
      const joined = content.map((p: any) => (typeof p === "string" ? p : p?.text || "")).join("").trim();
      if (joined) return joined;
    }
    if (typeof data?.output_text === "string" && data.output_text.trim()) return data.output_text.trim();
    throw new Error("AI upstream returned empty content");
  } finally {
    clearTimeout(timer);
  }
}

async function aiChatStream(
  cfg: ResolvedCfg,
  messages: ChatMsg[],
  opts: { maxTokens?: number; temperature?: number; timeoutMs?: number; signal?: AbortSignal },
  onDelta: (delta: string) => void,
): Promise<string> {
  if (!cfg.key) throw new Error("کلید هوش مصنوعی تنظیم نشده است (نه کلید کاربر، نه کلید پیش‌فرض سرور)");
  const maxTokens = opts.maxTokens ?? 1024;
  const timeoutMs = opts.timeoutMs ?? 180000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  const { instructions, input } = responsesInput(messages);
  try {
    if (/jarvisai\.to/i.test(cfg.base)) {
      const res = await fetch(`${cfg.base}/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream", Authorization: `Bearer ${cfg.key}` },
        body: JSON.stringify({
          model: cfg.model,
          ...(instructions ? { instructions } : {}),
          input,
          stream: true,
          max_output_tokens: maxTokens,
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const raw = await res.text().catch(() => "");
        throw new Error(`AI upstream error ${res.status}: ${raw.slice(0, 400)}`);
      }
      const ct = res.headers.get("content-type") || "";
      if (!res.body || !/event-stream/i.test(ct)) {
        const raw = await res.text();
        let out = "";
        for (const line of raw.split(/\r?\n/)) {
          const evt = parseSseLine(line);
          if (!evt) continue;
          if (evt.type === "response.output_text.delta" && typeof evt.delta === "string") out += evt.delta;
          else if (evt.type === "response.completed") {
            for (const item of evt?.response?.output || []) {
              for (const part of item?.content || []) if (typeof part?.text === "string") out += part.text;
            }
          }
        }
        if (!out.trim()) {
          try {
            const data = JSON.parse(raw);
            out = data?.output_text || "";
          } catch { /* ignore */ }
        }
        if (out.trim()) onDelta(out.trim());
        return out.trim();
      }
      let full = "";
      let completed = "";
      let failure = "";
      await pumpSse(res, (evt) => {
        if (evt.type === "response.output_text.delta" && typeof evt.delta === "string") {
          full += evt.delta;
          onDelta(evt.delta);
        } else if (evt.type === "response.completed" || evt.type === "response.done") {
          for (const item of evt?.response?.output || []) {
            for (const part of item?.content || []) if (typeof part?.text === "string") completed += part.text;
          }
        } else if (evt.type === "response.failed" || evt.type === "error") {
          failure = evt?.response?.error?.message || evt?.error?.message || evt?.message || "unknown error";
        }
      });
      if (full.trim()) return full.trim();
      if (completed.trim()) {
        onDelta(completed.trim());
        return completed.trim();
      }
      if (failure) throw new Error(`AI upstream failed: ${String(failure).slice(0, 400)}`);
      throw new Error("AI upstream returned empty content");
    }

    const res = await fetch(`${cfg.base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream", Authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        max_tokens: maxTokens,
        temperature: opts.temperature ?? 0.3,
        stream: true,
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const raw = await res.text().catch(() => "");
      throw new Error(`AI upstream error ${res.status}: ${raw.slice(0, 400)}`);
    }
    const ct = res.headers.get("content-type") || "";
    if (!res.body || !/event-stream/i.test(ct)) {
      const raw = await res.text();
      const data = JSON.parse(raw);
      const text = String(data?.choices?.[0]?.message?.content || data?.output_text || "").trim();
      if (text) onDelta(text);
      return text;
    }
    let full = "";
    await pumpSse(res, (evt) => {
      const d = evt?.choices?.[0]?.delta?.content ?? evt?.choices?.[0]?.message?.content ?? evt?.delta?.text;
      if (typeof d === "string" && d) {
        full += d;
        onDelta(d);
      }
    });
    if (full.trim()) return full.trim();
    throw new Error("AI upstream returned empty content");
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

async function verifyCredentials(env: any, params: { apiKey: string; baseUrl?: string; model?: string }) {
  const d = defaultSettings(env);
  const base = normalizeAiBase(params.baseUrl || d.base);
  const key = String(params.apiKey || "").trim();
  const model = String(params.model || d.model).trim() || d.model;
  try {
    const r = await fetch(`${base}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }],
        stream: true,
        max_output_tokens: 16,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (r.ok) return { ok: true, base, displayBase: toDisplayBase(base), model };
    const raw = await r.text().catch(() => "");
    return { ok: false, detail: `${r.status}: ${raw.slice(0, 200)}`, base, displayBase: toDisplayBase(base), model };
  } catch (e) {
    return { ok: false, detail: String(e), base, displayBase: toDisplayBase(base), model };
  }
}

// ---------- prompts ----------
function extractJson(text: string): any {
  let t = String(text || "").trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const s = t.indexOf("{");
  const e = t.lastIndexOf("}");
  if (s >= 0 && e > s) t = t.slice(s, e + 1);
  return JSON.parse(t);
}

// Ask the model for strict JSON. If the first reply is not parseable JSON,
// retry once with a repair instruction before giving up.
async function askJson(
  cfg: ResolvedCfg,
  system: string,
  user: string,
  opts: { maxTokens: number; temperature: number },
): Promise<any> {
  const strict = `${system}\n\nمهم: خروجی تو باید فقط یک شیء JSON معتبر باشد. اولین نویسه «{» و آخرین نویسه «}» باشد. هیچ متن، توضیح یا بلوک کد اضافه ننویس.`;
  const budget = { ...opts, maxTokens: Math.max(opts.maxTokens, 6000), timeoutMs: 240000 };
  const first = await aiChat(cfg, [
    { role: "system", content: strict },
    { role: "user", content: user },
  ], budget);
  try {
    return extractJson(first);
  } catch {
    const repair = await aiChat(cfg, [
      {
        role: "system",
        content:
          "تو یک تبدیل‌کنندهٔ متن به JSON هستی. متنی که کاربر می‌دهد را به یک شیء JSON معتبر تبدیل کن و فقط همان JSON را برگردان. " +
          "هیچ توضیح، مقدمه یا بلوک کد اضافه نکن. اگر متن اصلی JSON ناقص دارد، آن را کامل و درست کن. " +
          "ساختار مورد انتظار: " + system.slice(0, 2500),
      },
      { role: "user", content: `متن برای تبدیل:\n${clampText(first, 6000)}` },
    ], { ...budget, temperature: 0.1 });
    try {
      return extractJson(repair);
    } catch {
      throw new Error("پاسخ هوش مصنوعی قالب JSON معتبر نداشت. دوباره تلاش کنید.");
    }
  }
}

function buildAssistantPlan(body: any):
  | { kind: "empty" }
  | { kind: "translate"; messages: ChatMsg[]; maxTokens: number }
  | { kind: "chat"; messages: ChatMsg[]; maxTokens: number } {
  const mode = String(body?.mode || "chat");
  if (mode === "translate") {
    const text = clampText(String(body?.text || ""), 12000);
    if (!text.trim()) return { kind: "empty" };
    const target = body?.to === "en" ? "English" : "Persian (Farsi)";
    return {
      kind: "translate",
      maxTokens: 3500,
      messages: [
        {
          role: "system",
          content:
            `You are a professional news translator. Translate the user text into ${target} accurately and naturally. ` +
            "Keep paragraph breaks, names, numbers and quotes. Output only the translation, with no notes or extra text.",
        },
        { role: "user", content: text },
      ],
    };
  }
  const rawMessages = Array.isArray(body?.messages) ? body.messages : [];
  const history: ChatMsg[] = rawMessages
    .slice(-12)
    .filter((m: any) => m && typeof m.content === "string" && m.content.trim())
    .map((m: any) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: clampText(String(m.content), 6000),
    }));
  if (!history.length) return { kind: "empty" };

  const ctx = body?.context || {};
  const articles = Array.isArray(ctx.articles) ? ctx.articles.slice(0, 40) : [];
  const headlines = articles
    .map((a: any, i: number) => {
      const src = String(a.source || "—").slice(0, 40);
      const title = String(a.title || "").slice(0, 180);
      const summary = a.summary ? ` — ${String(a.summary).slice(0, 160)}` : "";
      return `${i + 1}. [${src}] ${title}${summary}`;
    })
    .join("\n");
  let selectedBlock = "";
  const sel = ctx.selectedArticle;
  if (sel && (sel.title || sel.content)) {
    selectedBlock =
      `\n\nمقالهٔ انتخاب‌شده در برنامه:\nعنوان: ${String(sel.title || "").slice(0, 220)}\n` +
      `منبع: ${String(sel.source || "—").slice(0, 60)}\n` +
      `متن: ${clampText(String(sel.content || sel.preview || ""), 4000)}`;
  }
  const modeHint =
    mode === "analysis"
      ? "حالت فعلی: تحلیل داده‌های خبری. یک تحلیل ساختاریافته بده: تصویر کلی، نکات کلیدی، روندها/الگوها، ریسک‌ها یا فرصت‌ها، و جمع‌بندی. از فهرست تیترها و مقالهٔ انتخاب‌شده استفاده کن و در صورت نیاز صریح بگو داده کافی نیست."
      : "حالت فعلی: گفتگوی آزاد. پاسخ‌ها دقیق، کاربردی و مرتب باشند. اگر پرسش دربارهٔ خبر یا داده‌های موجود است بر همان تکیه کن.";
  const sys =
    "تو «دستیار هوشمند کیان (Flow)» هستی؛ یک دستیار حرفه‌ای خبر، تحلیل داده و رصد رسانه برای خوانندهٔ فارسی‌زبان. " +
    "تخصص تو: تحلیل داده‌های خبری، خلاصه‌سازی، مقایسهٔ روایت منابع، ترجمه، توضیح یکپارچهٔ رویدادها و پشتیبانی تصمیم. " +
    "پاسخ‌ها را با قالب‌بندی مارک‌داون سبک (تیتر کوتاه، فهرست، متن پررنگ) و خوانا بنویس. " +
    "به زبان پیام کاربر پاسخ بده (پیش‌فرض فارسی روان). از حدس‌های بی‌پایه بپرهیز؛ اگر داده کافی نیست بگو. " +
    modeHint +
    (headlines ? `\n\nتیترهای خبری موجود در برنامه:\n${clampText(headlines, 5000)}` : "") +
    selectedBlock;
  return { kind: "chat", maxTokens: 2200, messages: [{ role: "system", content: sys }, ...history] };
}

// ---------- free translation (Google + Lingva fallback) ----------
function simpleHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
async function googleFree(text: string, to: string): Promise<string> {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(to)}&dt=t&q=${encodeURIComponent(text)}`;
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`google ${r.status}`);
  const data: any = await r.json();
  const segs = Array.isArray(data?.[0]) ? data[0] : [];
  const out = segs.map((seg: any) => (Array.isArray(seg) ? String(seg[0] || "") : "")).join("");
  if (!out.trim()) throw new Error("google empty");
  return out;
}
async function lingvaFree(text: string, to: string): Promise<string> {
  for (const base of ["https://lingva.ml", "https://translate.plausibility.cloud"]) {
    try {
      const r = await fetch(`${base}/api/v1/auto/${encodeURIComponent(to)}/${encodeURIComponent(text)}`, {
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) continue;
      const data: any = await r.json();
      const t = String(data?.translation || "");
      if (t.trim()) return t;
    } catch { /* next mirror */ }
  }
  throw new Error("lingva failed");
}
async function freeTranslate(text: string, to = "fa"): Promise<string> {
  const src = String(text || "");
  if (!src.trim()) return "";
  const CHUNK = 4500;
  const chunks: string[] = [];
  if (src.length <= CHUNK) chunks.push(src);
  else {
    let buf = "";
    for (const part of src.split(/(?<=[.!?؟\n])\s+/)) {
      if ((buf + " " + part).length > CHUNK && buf) { chunks.push(buf); buf = part; }
      else buf = buf ? buf + " " + part : part;
    }
    if (buf) chunks.push(buf);
  }
  const out: string[] = [];
  for (const ch of chunks) {
    let done = "";
    try { done = await googleFree(ch, to); }
    catch {
      try { done = await lingvaFree(ch, to); }
      catch { done = ch; }
    }
    out.push(done);
  }
  return out.join(" ");
}
async function cachedTranslate(env: any, text: string, to: string): Promise<string> {
  const src = String(text || "");
  if (!src.trim()) return src;
  const key = `tr2:${to}:${src.length}:${simpleHash(src)}`;
  const cached = await dbGet(env, key);
  if (cached) return cached;
  const tr = await freeTranslate(src, to);
  if (tr && tr.trim() && tr !== src) await dbSet(env, key, tr);
  return tr || src;
}

// ---------- router ----------
export async function handleAiRoute(path: string, request: Request, env: any, url: URL): Promise<Response | null> {
  const method = request.method.toUpperCase();
  const uid = String(url.searchParams.get("u") || "anon").slice(0, 120);

  if (path === "/ai/config" && method === "GET") {
    return json({ config: await publicStatus(env, uid) });
  }
  if (path === "/ai/config" && method === "POST") {
    try {
      const body: any = await request.json();
      const apiKey = String(body?.apiKey || "").trim();
      if (!apiKey) return json({ error: "کلید API لازم است" }, 400);
      const check = await verifyCredentials(env, { apiKey, baseUrl: body?.baseUrl, model: body?.model });
      if (!check.ok) return json({ error: `بررسی کلید ناموفق بود: ${check.detail || "نامعتبر"}` }, 400);
      await dbSet(env, configKey(uid), JSON.stringify({
        apiKey,
        baseUrl: check.displayBase,
        model: check.model,
        updatedAt: Date.now(),
      }));
      return json({ ok: true, config: await publicStatus(env, uid) });
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  }
  if (path === "/ai/config" && method === "DELETE") {
    await dbDel(env, configKey(uid));
    const d = defaultSettings(env);
    return json({ ok: true, defaultBase: d.displayBase, defaultModel: d.model });
  }

  if (path === "/ai/assistant" && method === "POST") {
    try {
      const body: any = await request.json();
      const plan = buildAssistantPlan(body);
      if (plan.kind === "empty") {
        return String(body?.mode || "chat") === "translate" ? json({ text: "" }) : json({ error: "messages required" }, 400);
      }
      const cfg = await getAiConfig(env, uid);
      const out = await aiChat(cfg, plan.messages, {
        maxTokens: plan.maxTokens,
        temperature: plan.kind === "translate" ? 0.2 : 0.4,
      });
      return json(plan.kind === "translate" ? { text: out } : { answer: out });
    } catch (e) {
      return json({ error: String((e as any)?.message || e) }, 500);
    }
  }

  if (path === "/ai/assistant/stream" && method === "POST") {
    const body: any = await request.json().catch(() => ({}));
    const plan = buildAssistantPlan(body);
    if (plan.kind === "empty") {
      return String(body?.mode || "chat") === "translate" ? json({ text: "" }) : json({ error: "messages required" }, 400);
    }
    const cfg = await getAiConfig(env, uid);
    const enc = new TextEncoder();
    const abort = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, data: unknown) => {
          try { controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { /* closed */ }
        };
        let full = "";
        try {
          const out = await aiChatStream(
            cfg,
            plan.messages,
            { maxTokens: plan.maxTokens, temperature: plan.kind === "translate" ? 0.2 : 0.4, timeoutMs: 180000, signal: abort.signal },
            (delta) => { full += delta; send("delta", { text: delta }); },
          );
          full = out || full;
          send("done", plan.kind === "translate" ? { text: full } : { answer: full });
        } catch (e) {
          if (!abort.signal.aborted) send("error", { error: String((e as any)?.message || e) });
        }
        try { controller.close(); } catch { /* ignore */ }
      },
      cancel() { abort.abort(); },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }

  if (path === "/ai/translate" && method === "POST") {
    try {
      const body: any = await request.json();
      const src = clampText(String(body?.text || ""), 20000);
      if (!src.trim()) return json({ text: "" });
      const to = body?.to === "en" ? "en" : "fa";
      return json({ text: await cachedTranslate(env, src, to) });
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  }

  if (path === "/ai/translate-batch" && method === "POST") {
    try {
      const body: any = await request.json();
      const arr = (Array.isArray(body?.texts) ? body.texts : []).map((t: any) => String(t || "")).slice(0, 40);
      if (!arr.length) return json({ texts: [] });
      const to = body?.to === "en" ? "en" : "fa";
      const out: string[] = new Array(arr.length);
      let idx = 0;
      const workers = Array.from({ length: Math.min(6, arr.length) }, async () => {
        while (idx < arr.length) {
          const i = idx++;
          out[i] = arr[i].trim() ? await cachedTranslate(env, arr[i], to) : arr[i];
        }
      });
      await Promise.all(workers);
      return json({ texts: out });
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  }

  if (path === "/ai/summarize" && method === "POST") {
    try {
      const { title = "", content = "" }: any = await request.json();
      const body = clampText(String(content || ""));
      if (!body && !title) return json({ error: "title or content required" }, 400);
      const readingMinutes = Math.max(1, Math.round(body.split(/\s+/).filter(Boolean).length / 220));
      const clean = (body || String(title)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const sentences = clean.split(/(?<=[.!?؟۔\n])\s+/).map((s) => s.trim()).filter((s) => s.length > 15);
      const fallback = {
        tldr: sentences[0] || String(title).trim(),
        bullets: sentences.slice(0, 4).length ? sentences.slice(0, 4) : [String(title).trim()],
        long: sentences.slice(0, 3).join(" ") || clean.slice(0, 360) || String(title).trim(),
        entities: [],
        readingMinutes,
      };
      try {
        const cfg = await getAiConfig(env, uid);
        const reply = await aiChat(cfg, [
          {
            role: "system",
            content:
              "تو دستیار خلاصه‌سازی خبر هستی. خروجی را فقط و فقط به صورت یک شیء JSON معتبر بده، بدون هیچ توضیح اضافه. " +
              "ساختار دقیق: {\"tldr\": string, \"bullets\": string[], \"long\": string, \"entities\": string[]}. " +
              "همهٔ متن‌ها باید به زبان متن ورودی (معمولاً فارسی) باشد.",
          },
          { role: "user", content: `عنوان: ${title}\n\nمتن:\n${body}` },
        ], { maxTokens: 900, temperature: 0.3 });
        const parsed = extractJson(reply);
        return json({
          summary: {
            tldr: String(parsed?.tldr || "").trim() || fallback.tldr,
            bullets: Array.isArray(parsed?.bullets) && parsed.bullets.length ? parsed.bullets.map((b: any) => String(b).trim()).filter(Boolean).slice(0, 6) : fallback.bullets,
            long: String(parsed?.long || "").trim() || fallback.long,
            entities: Array.isArray(parsed?.entities) ? parsed.entities.map((e: any) => String(e).trim()).filter(Boolean).slice(0, 8) : [],
            readingMinutes,
          },
        });
      } catch {
        return json({ summary: fallback, fallback: true });
      }
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  }

  if (path === "/ai/ask" && method === "POST") {
    try {
      const { title = "", content = "", question = "", history = [] }: any = await request.json();
      if (!String(question).trim()) return json({ error: "question required" }, 400);
      const msgs: ChatMsg[] = [
        {
          role: "system",
          content:
            "تو دستیار پرسش‌وپاسخ دربارهٔ یک مقالهٔ خبری هستی. فقط بر اساس متن مقاله پاسخ بده. " +
            "اگر پاسخ در متن نیست، صادقانه بگو که در مقاله نیامده. پاسخ‌ها کوتاه، دقیق و به زبان پرسش (معمولاً فارسی) باشند.",
        },
        { role: "system", content: `عنوان مقاله: ${title}\n\nمتن مقاله:\n${clampText(String(content || ""))}` },
      ];
      if (Array.isArray(history)) {
        for (const h of history.slice(-6)) {
          const role = h?.role === "ai" || h?.role === "assistant" ? "assistant" : "user";
          if (h?.text) msgs.push({ role, content: String(h.text) });
        }
      }
      msgs.push({ role: "user", content: String(question) });
      const cfg = await getAiConfig(env, uid);
      const answer = await aiChat(cfg, msgs, { maxTokens: 700, temperature: 0.4 });
      return json({ answer });
    } catch (e) {
      return json({ error: String((e as any)?.message || e) }, 500);
    }
  }

  if (path === "/ai/digest" && method === "POST") {
    try {
      const { headlines = [], stats = {}, period = 1 }: any = await request.json();
      const items = (Array.isArray(headlines) ? headlines : [])
        .map((h: any) => `- [${String(h.source || "").slice(0, 40)}${h.sentiment ? ` | ${h.sentiment}` : ""}] ${String(h.title || "").slice(0, 200)}`)
        .slice(0, 60)
        .join("\n");
      if (!items.trim()) return json({ error: "headlines required" }, 400);
      const statLine = [
        stats.volume != null ? `حجم پوشش: ${stats.volume}` : "",
        stats.sources != null ? `منابع فعال: ${stats.sources}` : "",
        stats.netSentiment != null ? `احساسات خالص: ${stats.netSentiment}` : "",
        stats.topTopics ? `موضوعات داغ: ${stats.topTopics}` : "",
      ].filter(Boolean).join(" • ");
      const cfg = await getAiConfig(env, uid);
      const reply = await aiChat(cfg, [
        {
          role: "system",
          content:
            "تو تحلیلگر ارشد رصد رسانه‌ای هستی. بر پایهٔ فهرست تیترها و آمار دوره، یک خلاصهٔ روزانهٔ مدیریتی بساز. " +
            "فقط یک شیء JSON معتبر بده، بدون توضیح اضافه. ساختار دقیق: " +
            "{\"bigPicture\": string, \"keyPoints\": string[], \"action\": string, \"mood\": \"positive\"|\"negative\"|\"neutral\"}. " +
            "همه به فارسی روان و حرفه‌ای.",
        },
        { role: "user", content: `بازهٔ زمانی: ${period} روز اخیر\nآمار: ${statLine || "—"}\n\nتیترها:\n${clampText(items, 5000)}` },
      ], { maxTokens: 900, temperature: 0.4 });
      const parsed = extractJson(reply);
      return json({
        digest: {
          bigPicture: String(parsed.bigPicture || "").trim(),
          keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.map((b: any) => String(b).trim()).filter(Boolean).slice(0, 5) : [],
          action: String(parsed.action || "").trim(),
          mood: ["positive", "negative", "neutral"].includes(parsed.mood) ? parsed.mood : "neutral",
          generatedAt: Date.now(),
        },
      });
    } catch (e) {
      return json({ error: String((e as any)?.message || e) }, 500);
    }
  }

  // AI Narrative Divergence Inspector: compares framings across outlets.
  if (path === "/ai/graph-divergence" && method === "POST") {
    try {
      const { clusterTitle = "", items = [] }: any = await request.json();
      const list = (Array.isArray(items) ? items : []).slice(0, 20);
      if (!list.length) return json({ error: "items required" }, 400);
      const formatted = list
        .map(
          (it: any, idx: number) =>
            `${idx + 1}. [${String(it.source || "").slice(0, 40)} | ${String(it.category || "عمومی").slice(0, 40)}] تیتر: ${String(it.title || "").slice(0, 220)}${it.preview ? ` — خلاصه: ${String(it.preview).slice(0, 180)}` : ""}`,
        )
        .join("\n");
      const sys =
        "تو تحلیلگر ارشد رسانه و زبان‌شناس سیاسی هستی. یک خوشهٔ خبری که توسط چند رسانه (داخلی و/یا بین‌المللی) پوشش داده شده به تو داده می‌شود. " +
        "وظیفهٔ تو کالبدشکافی دقیق اختلاف روایت در ۳ بخش است. فقط و فقط یک شیء JSON معتبر برگردان با ساختار دقیق زیر:\n" +
        "{\n" +
        '  "summary": "جمع‌بندی دو جمله‌ای از چگونگی بازتاب این رویداد",\n' +
        '  "agreedFacts": ["فکت مورد توافق ۱", "فکت مورد توافق ۲", "فکت مورد توافق ۳"],\n' +
        '  "framingDifferences": [\n' +
        '    {"side": "نام قطب یا گروه رسانه‌ای (مثلاً رسانه‌های داخلی / رسانه‌های بین‌المللی)", "sources": ["نام منبع ۱", "نام منبع ۲"], "framing": "چگونگی برجسته‌سازی و زاویه دید", "tone": "لحن غالب"}\n' +
        "  ],\n" +
        '  "loadedVocabulary": [\n' +
        '    {"term": "واژه یا ترکیب کلیدی باردار", "usedBy": "نام رسانه یا قطب استفاده‌کننده", "connotation": "بار معنایی و هدف اقناعی آن"}\n' +
        "  ]\n" +
        "}\n" +
        "تمامی توضیحات را به فارسی روان، دقیق و بی‌طرفانه بنویس.";
      const user = `عنوان خوشه: ${String(clusterTitle).slice(0, 250)}\n\nگزارش‌های رسانه‌ها:\n${clampText(formatted, 5500)}`;
      const cfg = await getAiConfig(env, uid);
      const parsed = await askJson(cfg, sys, user, { maxTokens: 2200, temperature: 0.3 });
      return json({
        divergence: {
          summary: String(parsed.summary || "").trim(),
          agreedFacts: Array.isArray(parsed.agreedFacts)
            ? parsed.agreedFacts.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 6)
            : [],
          framingDifferences: Array.isArray(parsed.framingDifferences)
            ? parsed.framingDifferences.slice(0, 4).map((f: any) => ({
                side: String(f?.side || "قطب رسانه‌ای").trim(),
                sources: Array.isArray(f?.sources) ? f.sources.map((s: any) => String(s)).slice(0, 6) : [],
                framing: String(f?.framing || "").trim(),
                tone: String(f?.tone || "").trim(),
              }))
            : [],
          loadedVocabulary: Array.isArray(parsed.loadedVocabulary)
            ? parsed.loadedVocabulary.slice(0, 8).map((v: any) => ({
                term: String(v?.term || "").trim(),
                usedBy: String(v?.usedBy || "").trim(),
                connotation: String(v?.connotation || "").trim(),
              }))
            : [],
        },
      });
    } catch (e) {
      return json({ fallback: true, error: String((e as any)?.message || e) }, 200);
    }
  }

  // One-click graph situation brief: executive summary of the media graph.
  if (path === "/ai/graph-brief" && method === "POST") {
    try {
      const body: any = await request.json().catch(() => ({}));
      const {
        stats = {},
        topClusters = [],
        topBridges = [],
        topLeaders = [],
        syndicationCount = 0,
        blindspotSummary = "",
        emergingSignals = [],
      } = body || {};
      const clustersText = (Array.isArray(topClusters) ? topClusters : [])
        .slice(0, 6)
        .map(
          (cl: any, i: number) =>
            `${i + 1}. «${String(cl.title || "").slice(0, 180)}» (منشأ: ${cl.origin || "—"} | تعداد منابع: ${cl.size || 0} | سرعت: ${cl.velocity || "—"})`,
        )
        .join("\n");
      const bridgesText = (Array.isArray(topBridges) ? topBridges : [])
        .slice(0, 5)
        .map((b: any) => `${b.name} (امتیاز پل ارتباطی: ${b.score})`)
        .join("، ");
      const leadersText = (Array.isArray(topLeaders) ? topLeaders : [])
        .slice(0, 5)
        .map((l: any) => `${l.name} (${l.leadLag})`)
        .join("، ");
      const signalsText = (Array.isArray(emergingSignals) ? emergingSignals : [])
        .slice(0, 6)
        .join(" | ");
      const sys =
        "تو تحلیلگر ارشد اتاق وضعیت رسانه هستی. بر اساس توپولوژی فعلی گراف رسانه، یک گزارش مدیریتی یک‌صفحه‌ای و ساختاریافته به فارسی تولید کن. " +
        "فقط یک شیء JSON معتبر برگردان با ساختار دقیق زیر:\n" +
        "{\n" +
        '  "headline": "تیتر مدیریتی گزارش وضعیت گراف",\n' +
        '  "executiveSummary": "یک پاراگراف تحلیلی از آرایش کلی فضای رسانه‌ای در ساعت اخیر",\n' +
        '  "dominantClusters": [\n' +
        '    {"title": "عنوان خوشه", "origin": "منبع اولیه", "reach": 0, "analysis": "تحلیل چرایی اهمیت و جهت‌گیری این خوشه"}\n' +
        "  ],\n" +
        '  "keyInfluencersAndBridges": [\n' +
        '    {"name": "نام رسانه", "role": "نقش در شبکه (پیشتاز / پل ارتباطی / جریان‌ساز)", "insight": "توضیح نقش این رسانه در انتقال یا شکل‌دهی خبر"}\n' +
        "  ],\n" +
        '  "emergingWeakSignals": ["سیگنال نوظهور ۱", "سیگنال نوظهور ۲", "سیگنال نوظهور ۳"],\n' +
        '  "blindspotAlert": "تحلیل شکاف پوششی و نقاط کور بین رسانه‌های داخلی و بین‌المللی"\n' +
        "}";
      const user =
        `آمار شبکه: ${stats.articles || 0} مقاله، ${stats.clusters || 0} خوشه، ${stats.sources || 0} رسانه فعال، ${syndicationCount} شبکه بازنشر هم‌زمان.\n` +
        `خوشه‌های غالب:\n${clustersText || "—"}\n\n` +
        `پل‌های ارتباطی (Betweenness): ${bridgesText || "—"}\n` +
        `رسانه‌های پیشتاز زمانی (Lead-Lag): ${leadersText || "—"}\n` +
        `وضعیت نقاط کور: ${blindspotSummary || "—"}\n` +
        `سیگنال‌های نوظهور: ${signalsText || "—"}`;
      const cfg = await getAiConfig(env, uid);
      const parsed = await askJson(cfg, sys, user, { maxTokens: 2200, temperature: 0.35 });
      return json({
        brief: {
          headline: String(parsed.headline || "گزارش تحلیلی وضعیت گراف رسانه").trim(),
          executiveSummary: String(parsed.executiveSummary || "").trim(),
          dominantClusters: Array.isArray(parsed.dominantClusters)
            ? parsed.dominantClusters.slice(0, 3).map((d: any) => ({
                title: String(d?.title || "").trim(),
                origin: String(d?.origin || "").trim(),
                reach: Number(d?.reach || 0),
                analysis: String(d?.analysis || "").trim(),
              }))
            : [],
          keyInfluencersAndBridges: Array.isArray(parsed.keyInfluencersAndBridges)
            ? parsed.keyInfluencersAndBridges.slice(0, 5).map((k: any) => ({
                name: String(k?.name || "").trim(),
                role: String(k?.role || "").trim(),
                insight: String(k?.insight || "").trim(),
              }))
            : [],
          emergingWeakSignals: Array.isArray(parsed.emergingWeakSignals)
            ? parsed.emergingWeakSignals.map((s: any) => String(s).trim()).filter(Boolean).slice(0, 5)
            : [],
          blindspotAlert: String(parsed.blindspotAlert || "").trim(),
          generatedAt: Date.now(),
        },
      });
    } catch (e) {
      return json({ fallback: true, error: String((e as any)?.message || e) }, 200);
    }
  }

  return null;
}
