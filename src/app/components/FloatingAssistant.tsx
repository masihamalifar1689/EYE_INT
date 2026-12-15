import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  BarChart3,
  Check,
  Copy,
  FileText,
  Languages,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { api, type AiConfigStatus } from "../api";
import { studioUserId } from "./mobile/studio/studio";
import type { Article } from "../data";
import { AssistantMarkdown } from "./AssistantMarkdown";

type Mode = "chat" | "analysis" | "translate";
type ChatMode = "chat" | "analysis";
type Turn = { role: "user" | "assistant"; content: string; pending?: boolean; streaming?: boolean };

type Props = {
  articles: Article[];
  selectedArticle?: Article | null;
  activeView?: string;
};

type AssistantEventDetail = {
  mode?: Mode;
  prompt?: string;
  text?: string;
  to?: "fa" | "en";
};

const CHAT_KEY = "kian.assistant.chat.v2";
const TRANSLATE_KEY = "kian.assistant.translate.v2";
const MAX_STORED_TURNS = 24;

const CHAT_SUGGESTIONS: { icon: typeof MessageSquare; text: string }[] = [
  { icon: Sparkles, text: "امروز چه خبرهای مهمی در برنامه هست؟" },
  { icon: BarChart3, text: "مهم‌ترین موضوعات مشترک خبرهای امروز چیست؟" },
  { icon: FileText, text: "این خبر را ساده و یکپارچه توضیح بده." },
];

const ANALYSIS_SUGGESTIONS: { icon: typeof MessageSquare; text: string }[] = [
  { icon: BarChart3, text: "روندهای اصلی خبرهای امروز را تحلیل کن." },
  { icon: Sparkles, text: "موضوعات پرتکرار و حساس را دسته‌بندی کن." },
  { icon: FileText, text: "نقاط ابهام یا شکاف خبری مهم چیست؟" },
];

const FOLLOW_UPS = ["خلاصه‌تر بگو", "نکته‌های کلیدی را فهرست کن", "پیشنهاد ادامهٔ گفتگو چیست؟"];

function cleanText(s: string): string {
  return String(s || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function humanError(raw: string): string {
  const msg = String(raw || "").trim();
  if (/کلید هوش مصنوعی تنظیم نشده/.test(msg)) return "کلید هوش مصنوعی روی سرور تنظیم نشده است.";
  if (/paused|not available|unavailable/i.test(msg) && /400|upstream/i.test(msg)) {
    return "مدل هوش مصنوعی در حال حاضر موقتاً در دسترس نیست. چند دقیقهٔ دیگر دوباره تلاش کنید.";
  }
  if (/401|403|unauthorized|invalid.*key/i.test(msg)) return "کلید هوش مصنوعی معتبر نیست.";
  if (/429|rate.?limit/i.test(msg)) return "درخواست‌ها زیاد است. کمی بعد دوباره تلاش کنید.";
  if (/abort|timeout/i.test(msg)) return "زمان پاسخ به پایان رسید. دوباره تلاش کنید.";
  return msg.replace(/^API\s+\S+\s+failed:\s*/i, "").slice(0, 400);
}

function loadJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function saveJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage unavailable / full
  }
}

export function FloatingAssistant({ articles, selectedArticle, activeView }: Props) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>(() => {
    const saved = loadJson<{ mode?: Mode }>(CHAT_KEY);
    return saved?.mode === "analysis" ? "analysis" : "chat";
  });
  const [turns, setTurns] = useState<Turn[]>(() => {
    const saved = loadJson<{ turns?: Turn[] }>(CHAT_KEY);
    if (!Array.isArray(saved?.turns)) return [];
    return saved!.turns
      .filter((t) => t && (t.role === "user" || t.role === "assistant") && typeof t.content === "string")
      .map((t) => ({ role: t.role, content: t.content }));
  });
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<"idle" | "thinking" | "streaming">("idle");
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [trText, setTrText] = useState(() => loadJson<{ text?: string }>(TRANSLATE_KEY)?.text || "");
  const [trTo, setTrTo] = useState<"fa" | "en">(() => (loadJson<{ to?: "fa" | "en" }>(TRANSLATE_KEY)?.to === "en" ? "en" : "fa"));
  const [trResult, setTrResult] = useState("");
  const [trBusy, setTrBusy] = useState(false);
  const [trThinking, setTrThinking] = useState(false);
  const [trError, setTrError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [aiInfo, setAiInfo] = useState<AiConfigStatus | null>(null);

  const listRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stickRef = useRef(true);
  const handlerRef = useRef<(detail: AssistantEventDetail) => void>(() => {});
  const userId = useMemo(() => studioUserId(), []);

  const contextPayload = useMemo(() => {
    const list = (articles || []).slice(0, 40).map((a) => ({
      title: a.title,
      source: a.source,
      summary: cleanText(a.preview || a.content || "").slice(0, 140),
    }));
    const sel = selectedArticle
      ? {
          title: selectedArticle.title,
          source: selectedArticle.source,
          content: cleanText(selectedArticle.content || selectedArticle.preview || "").slice(0, 3500),
        }
      : null;
    return { view: activeView || "all", articles: list, selectedArticle: sel };
  }, [articles, selectedArticle, activeView]);

  // AI model/config info for the status line.
  useEffect(() => {
    let alive = true;
    api
      .aiGetConfig(userId)
      .then((cfg) => {
        if (alive) setAiInfo(cfg);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [userId]);

  // Persist conversation (only when idle, to avoid writes on every stream chunk).
  useEffect(() => {
    if (busy) return;
    saveJson(CHAT_KEY, { mode: mode === "analysis" ? "analysis" : "chat", turns: turns.slice(-MAX_STORED_TURNS) });
  }, [turns, mode, busy]);

  // Persist translation draft + target language.
  useEffect(() => {
    if (trBusy) return;
    saveJson(TRANSLATE_KEY, { text: trText.slice(0, 6000), to: trTo });
  }, [trText, trTo, trBusy]);

  // Elapsed timer while the model works.
  useEffect(() => {
    const active = busy || trBusy;
    if (!active) {
      setElapsed(0);
      return;
    }
    setElapsed(0);
    const t = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [busy, trBusy]);

  // Auto-scroll to the newest content while the reader is near the bottom.
  useEffect(() => {
    const el = listRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [turns, busy, phase]);

  // Auto-grow the composer.
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [input]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      if (mode === "translate") document.getElementById("assistant-translate-input")?.focus();
      else taRef.current?.focus();
    }, 80);
    return () => clearTimeout(t);
  }, [open, mode]);

  // Cancel any in-flight stream when the assistant unmounts.
  useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

  const stopGeneration = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const runTranslate = useCallback(
    async (raw?: string, to?: "fa" | "en") => {
      const text = (raw ?? trText).trim();
      const target = to || trTo;
      if (!text || trBusy) return;
      setTrBusy(true);
      setTrThinking(true);
      setTrError(null);
      setTrResult("");
      setCopied(false);
      const controller = new AbortController();
      abortRef.current = controller;
      let acc = "";
      try {
        const res = await api.aiAssistantStream(
          { mode: "translate", text, to: target },
          {
            signal: controller.signal,
            onDelta: (_delta, full) => {
              acc = full;
              setTrThinking(false);
              setTrResult(full);
            },
          },
          userId,
        );
        const out = (res?.text || acc || "").trim();
        if (!out) throw new Error("متن ترجمه‌شده خالی است.");
        setTrResult(out);
      } catch (e: any) {
        const isAbort = e?.name === "AbortError" || controller.signal.aborted;
        if (isAbort) {
          if (!acc.trim()) setTrError("ترجمه متوقف شد.");
        } else {
          setTrError(humanError(String(e?.message || e)));
        }
      } finally {
        setTrBusy(false);
        setTrThinking(false);
        abortRef.current = null;
      }
    },
    [trText, trTo, trBusy, userId],
  );

  const runChat = useCallback(
    async (q: string, useMode: ChatMode, priorTurns: Turn[]) => {
      setError(null);
      const history = priorTurns
        .filter((t) => !t.pending && t.content.trim())
        .slice(-12)
        .map((t) => ({ role: t.role, content: t.content }));
      setTurns([...priorTurns, { role: "user", content: q }, { role: "assistant", content: "", pending: true }]);
      setBusy(true);
      setPhase("thinking");
      stickRef.current = true;
      const controller = new AbortController();
      abortRef.current = controller;
      let received = "";
      try {
        const res = await api.aiAssistantStream(
          {
            mode: useMode,
            messages: [...history, { role: "user", content: q }],
            context: contextPayload,
          },
          {
            signal: controller.signal,
            onDelta: (_delta, full) => {
              received = full;
              setPhase("streaming");
              setTurns((prev) => {
                const next = [...prev];
                const idx = next.length - 1;
                if (next[idx]?.role === "assistant") {
                  next[idx] = { role: "assistant", content: full, streaming: true };
                }
                return next;
              });
            },
          },
          userId,
        );
        const answer = (res?.answer || received || "").trim();
        if (!answer) throw new Error("پاسخ خالی از مدل دریافت شد.");
        setTurns((prev) => {
          const next = [...prev];
          const idx = next.length - 1;
          if (next[idx]?.role === "assistant") next[idx] = { role: "assistant", content: answer };
          return next;
        });
      } catch (e: any) {
        const isAbort = e?.name === "AbortError" || controller.signal.aborted;
        if (isAbort && received.trim()) {
          const partial = received.trim();
          setTurns((prev) => {
            const next = [...prev];
            const idx = next.length - 1;
            if (next[idx]?.role === "assistant") next[idx] = { role: "assistant", content: partial };
            return next;
          });
        } else if (isAbort) {
          setTurns((prev) => prev.filter((_, i) => i !== prev.length - 1));
        } else {
          setError(humanError(String(e?.message || e)));
          setTurns((prev) => prev.filter((_, i) => i !== prev.length - 1));
        }
      } finally {
        setBusy(false);
        setPhase("idle");
        abortRef.current = null;
      }
    },
    [contextPayload, userId],
  );

  const send = useCallback(
    (text: string, forcedMode?: Mode) => {
      const q = text.trim();
      if (!q || busy || trBusy) return;
      const useMode: Mode = forcedMode || mode;
      if (useMode === "translate") {
        setMode("translate");
        setTrText(q);
        void runTranslate(q, trTo);
        return;
      }
      setMode(useMode);
      setInput("");
      void runChat(q, useMode, turns);
    },
    [busy, trBusy, mode, runTranslate, trTo, runChat, turns],
  );

  const regenerate = useCallback(() => {
    if (busy || trBusy) return;
    let idx = turns.length - 1;
    while (idx >= 0 && turns[idx].role !== "user") idx--;
    if (idx < 0) return;
    const q = turns[idx].content;
    const prior = turns.slice(0, idx);
    const useMode: ChatMode = mode === "analysis" ? "analysis" : "chat";
    void runChat(q, useMode, prior);
  }, [busy, trBusy, turns, mode, runChat]);

  const resetChat = useCallback(() => {
    if (busy) abortRef.current?.abort();
    setTurns([]);
    setError(null);
    setInput("");
  }, [busy]);

  const clearTranslate = () => {
    if (trBusy) abortRef.current?.abort();
    setTrText("");
    setTrResult("");
    setTrError(null);
  };

  const prefillSelected = () => {
    if (!selectedArticle) return;
    const body = cleanText(selectedArticle.content || selectedArticle.preview || "").slice(0, 4000);
    setTrText(`${selectedArticle.title}\n\n${body}`);
    setTrResult("");
    setTrError(null);
  };

  const copyTranslation = async () => {
    if (!trResult) return;
    try {
      await navigator.clipboard.writeText(trResult);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard not available */
    }
  };

  const copyMessage = async (index: number, content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedIdx(index);
      setTimeout(() => setCopiedIdx((v) => (v === index ? null : v)), 1600);
    } catch {
      /* clipboard not available */
    }
  };

  // External open requests (e.g. from the article reader).
  handlerRef.current = (detail: AssistantEventDetail) => {
    setOpen(true);
    const nextMode: Mode = detail.mode === "analysis" || detail.mode === "translate" ? detail.mode : "chat";
    setMode(nextMode);
    setError(null);
    if (detail.to === "en" || detail.to === "fa") setTrTo(detail.to);
    if (nextMode === "translate") {
      const text = String(detail.prompt || detail.text || "").trim();
      if (text) setTrText(text);
      return;
    }
    const prompt = String(detail.prompt || "").trim();
    if (prompt) {
      setTimeout(() => send(prompt, nextMode), 60);
    }
  };

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const detail = ((ev as CustomEvent).detail || {}) as AssistantEventDetail;
      handlerRef.current(detail);
    };
    window.addEventListener("kian:assistant", onOpen as EventListener);
    return () => window.removeEventListener("kian:assistant", onOpen as EventListener);
  }, []);

  const suggestions = mode === "analysis" ? ANALYSIS_SUGGESTIONS : CHAT_SUGGESTIONS;
  const modelLabel = aiInfo?.model || "gpt-6-astra";
  const hasKey = aiInfo?.hasKey !== false;
  const lastAssistantIdx = (() => {
    for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === "assistant") return i;
    return -1;
  })();
  const lastTurn = turns[turns.length - 1];
  const lastAnswerComplete = !busy && lastTurn?.role === "assistant" && !!lastTurn.content.trim();

  const openFromSelected = (kind: "analyze" | "summary" | "translate") => {
    if (!selectedArticle) return;
    if (kind === "translate") {
      setMode("translate");
      setTrResult("");
      setTrError(null);
      const body = cleanText(selectedArticle.content || selectedArticle.preview || "").slice(0, 4000);
      setTrText(`${selectedArticle.title}\n\n${body}`);
      return;
    }
    if (kind === "analyze") {
      send("این خبر را تحلیل کن: تصویر کلی، نکات کلیدی، پیشینه و نقاط مبهم.", "analysis");
    } else {
      send("این خبر را در سه نکتهٔ کوتاه و دقیق خلاصه کن.", "chat");
    }
  };

  const tabBtn = (m: Mode, label: string, Icon: any) => {
    const active = mode === m;
    return (
      <button
        key={m}
        type="button"
        onClick={() => {
          if (busy || trBusy) return;
          setMode(m);
          setError(null);
        }}
        disabled={busy || trBusy}
        className={`relative flex-1 inline-flex items-center justify-center gap-1.5 px-2 py-2 text-[12px] font-semibold rounded-[10px] transition-colors disabled:opacity-70 ${
          active ? "text-[var(--brand-700)] dark:text-[var(--brand-200)]" : "text-[var(--foreground-muted)] hover:text-[var(--foreground)]"
        }`}
        role="tab"
        aria-selected={active}
      >
        {active && (
          <motion.span
            layoutId="assistant-tab-pill"
            transition={{ type: "spring", stiffness: 500, damping: 38 }}
            className="absolute inset-0 rounded-[10px] bg-[var(--card)] shadow-[var(--shadow-xs)] border border-[var(--border-subtle)]"
          />
        )}
        <Icon className="relative z-10 size-3.5" />
        <span className="relative z-10">{label}</span>
      </button>
    );
  };

  return (
    <>
      {/* Floating launcher */}
      <AnimatePresence>
        {!open && (
          <motion.button
            key="assistant-launcher"
            type="button"
            initial={{ opacity: 0, scale: 0.8, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.8, y: 12 }}
            whileHover={{ scale: 1.04 }}
            whileTap={{ scale: 0.94 }}
            transition={{ type: "spring", stiffness: 420, damping: 28 }}
            onClick={() => setOpen(true)}
            aria-label="باز کردن دستیار هوشمند کیان"
            title="دستیار هوشمند کیان"
            data-testid="floating-assistant-button"
            className="fixed z-[58] left-4 md:left-6 bottom-[calc(env(safe-area-inset-bottom,0px)+5rem)] md:bottom-6 inline-flex items-center gap-2 rounded-full ps-3 pe-4 py-3 bg-gradient-to-br from-[var(--brand-400)] via-[var(--brand-500)] to-[var(--brand-700)] text-white shadow-[0_14px_34px_-10px_rgba(22,126,95,0.75)] ring-1 ring-white/25"
          >
            <span className="relative grid place-items-center size-6 rounded-full bg-white/15 ring-1 ring-white/25">
              <Sparkles className="size-3.5" />
              <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-emerald-200 shadow-[0_0_0_2px_var(--brand-500)]" />
            </span>
            <span className="hidden sm:inline text-[13px] font-bold tracking-tight">دستیار هوشمند</span>
            <span className="sm:hidden text-[13px] font-bold">دستیار</span>
          </motion.button>
        )}
      </AnimatePresence>

      {/* Mobile backdrop */}
      <AnimatePresence>
        {open && (
          <motion.div
            key="assistant-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setOpen(false)}
            className="md:hidden fixed inset-0 z-[55] bg-black/35 backdrop-blur-[2px]"
          />
        )}
      </AnimatePresence>

      {/* Panel */}
      <AnimatePresence>
        {open && (
          <motion.div
            key="assistant-panel"
            dir="rtl"
            role="dialog"
            aria-label="دستیار هوشمند کیان"
            data-testid="floating-assistant-panel"
            initial={{ opacity: 0, y: 28, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 20, scale: 0.97 }}
            transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
            style={{ transformOrigin: "bottom left" }}
            className="fixed z-[60] inset-x-0 bottom-0 md:inset-x-auto md:left-6 md:bottom-6 w-full md:w-[432px] h-[min(90dvh,800px)] md:h-[min(748px,calc(100vh-3rem))] flex flex-col overflow-hidden rounded-t-[24px] md:rounded-[24px] border border-[var(--border)] bg-[var(--card)] ai-panel-shadow"
          >
            {/* Header */}
            <div className="ai-header-mesh relative text-white px-4 pt-3.5 pb-3.5 shrink-0">
              <div className="flex items-center gap-3">
                <div className="relative grid place-items-center size-10 rounded-2xl bg-white/15 ring-1 ring-white/25 shrink-0 backdrop-blur-sm">
                  <Sparkles className="size-5" />
                  {busy && (
                    <span className="absolute inset-0 rounded-2xl border border-white/50 border-t-transparent animate-spin" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[14.5px] font-bold leading-tight tracking-tight">دستیار هوشمند کیان</div>
                  <div className="mt-1 flex items-center gap-1.5 text-[11px] text-white/80 leading-tight">
                    <span
                      className={`inline-block size-1.5 rounded-full ${
                        busy ? "bg-amber-300 animate-pulse" : hasKey ? "bg-emerald-300" : "bg-red-300"
                      }`}
                    />
                    <span className="truncate">
                      {busy
                        ? phase === "thinking"
                          ? "در حال خواندن اخبار و اندیشیدن…"
                          : "در حال نوشتن پاسخ…"
                        : hasKey
                          ? `${modelLabel} · ${(articles || []).length.toLocaleString("fa-IR")} خبر در دسترس`
                          : "کلید هوش مصنوعی تنظیم نشده است"}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={resetChat}
                  disabled={turns.length === 0 && !busy}
                  aria-label="گفتگوی جدید"
                  title="گفتگوی جدید"
                  className="grid place-items-center size-8 rounded-xl hover:bg-white/15 transition-colors disabled:opacity-35"
                >
                  <Plus className="size-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  aria-label="بستن دستیار"
                  title="بستن (Esc)"
                  className="grid place-items-center size-8 rounded-xl hover:bg-white/15 transition-colors"
                >
                  <X className="size-4" />
                </button>
              </div>
            </div>

            {/* Tabs */}
            <div
              className="grid grid-cols-3 gap-1 p-1 px-2 border-b border-[var(--border-subtle)] bg-[var(--background-subtle)] shrink-0"
              role="tablist"
              aria-label="حالت‌های دستیار"
            >
              {tabBtn("chat", "گفتگو", MessageSquare)}
              {tabBtn("analysis", "تحلیل اخبار", BarChart3)}
              {tabBtn("translate", "ترجمه", Languages)}
            </div>

            {mode !== "translate" ? (
              <>
                {/* Context strip for the open article */}
                {selectedArticle && (
                  <div className="shrink-0 flex items-center gap-2 px-3.5 py-2 border-b border-[var(--border-subtle)] bg-[var(--card)]">
                    <FileText className="size-3.5 text-[var(--brand-600)] dark:text-[var(--brand-400)] shrink-0" />
                    <span className="text-[11.5px] text-[var(--foreground-muted)] truncate flex-1">
                      مقالهٔ باز: <span className="text-[var(--foreground)] font-medium">{selectedArticle.title}</span>
                    </span>
                    <div className="hidden sm:flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={busy || trBusy}
                        onClick={() => openFromSelected("summary")}
                        className="px-2 py-1 rounded-lg text-[10.5px] font-semibold bg-[var(--accent)] text-[var(--accent-foreground)] hover:brightness-95 disabled:opacity-40 transition"
                      >
                        خلاصه
                      </button>
                      <button
                        type="button"
                        disabled={busy || trBusy}
                        onClick={() => openFromSelected("analyze")}
                        className="px-2 py-1 rounded-lg text-[10.5px] font-semibold bg-[var(--accent)] text-[var(--accent-foreground)] hover:brightness-95 disabled:opacity-40 transition"
                      >
                        تحلیل
                      </button>
                      <button
                        type="button"
                        disabled={busy || trBusy}
                        onClick={() => openFromSelected("translate")}
                        className="px-2 py-1 rounded-lg text-[10.5px] font-semibold bg-[var(--accent)] text-[var(--accent-foreground)] hover:brightness-95 disabled:opacity-40 transition"
                      >
                        ترجمه
                      </button>
                    </div>
                  </div>
                )}

                {/* Conversation */}
                <div
                  ref={listRef}
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
                  }}
                  className="flex-1 overflow-y-auto px-3.5 py-4 space-y-4 ai-thin-scroll"
                  aria-live="polite"
                >
                  {turns.length === 0 && (
                    <div className="flex flex-col gap-4 pt-1">
                      <div className="flex flex-col items-center text-center gap-2.5">
                        <div className="relative size-13 grid place-items-center rounded-2xl bg-gradient-to-br from-[var(--brand-400)] to-[var(--brand-700)] text-white shadow-[0_10px_24px_-10px_rgba(22,126,95,0.8)]">
                          <Sparkles className="size-6" />
                        </div>
                        <div>
                          <div className="font-display text-[16px] font-bold text-[var(--foreground)]">
                            {mode === "analysis" ? "تحلیل هوشمند اخبار امروز" : "چه خبری را بررسی کنیم؟"}
                          </div>
                          <p className="text-[12px] text-[var(--foreground-muted)] mt-1 leading-6 max-w-[40ch]">
                            {mode === "analysis"
                              ? "دستیار تیترهای موجود و مقالهٔ باز را می‌خواند و تصویر کلی، روندها و نکات کلیدی را می‌دهد."
                              : "دربارهٔ اخبار برنامه بپرسید، خلاصه بگیرید یا از دستیار بخواهید رویدادها را یکپارچه توضیح دهد."}
                          </p>
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        {suggestions.map(({ icon: Icon, text }) => (
                          <button
                            key={text}
                            type="button"
                            onClick={() => send(text)}
                            className="group w-full text-right flex items-center gap-2.5 px-3.5 py-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--background-subtle)] hover:bg-[var(--accent)] hover:border-[var(--brand-500)]/30 transition-colors"
                          >
                            <span className="grid place-items-center size-7 rounded-xl bg-[var(--card)] border border-[var(--border-subtle)] text-[var(--brand-600)] dark:text-[var(--brand-400)] shrink-0">
                              <Icon className="size-3.5" />
                            </span>
                            <span className="text-[12.5px] text-[var(--foreground)] leading-6">{text}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {turns.map((t, i) => {
                    if (t.role === "user") {
                      return (
                        <div key={i} className="flex justify-start">
                          <div className="max-w-[88%] rounded-2xl rounded-tr-md px-3.5 py-2.5 text-[13px] leading-6 bg-gradient-to-br from-[var(--brand-500)] to-[var(--brand-700)] text-white shadow-[0_6px_16px_-8px_rgba(22,126,95,0.6)] whitespace-pre-wrap select-text">
                            {t.content}
                          </div>
                        </div>
                      );
                    }

                    const isLast = i === turns.length - 1;
                    const emptyPending = t.pending && !t.content;
                    return (
                      <div key={i} className="flex items-start gap-2.5">
                        <div className="mt-0.5 grid place-items-center size-7 rounded-xl bg-gradient-to-br from-[var(--brand-400)] to-[var(--brand-700)] text-white shrink-0 shadow-[var(--shadow-xs)]">
                          <Sparkles className="size-3.5" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="rounded-2xl rounded-tl-md border border-[var(--border-subtle)] bg-[var(--background-subtle)] px-3.5 py-3">
                            {emptyPending ? (
                              <div className="flex items-center gap-2 text-[12.5px]">
                                <span className="inline-flex gap-1 items-center">
                                  <span className="size-1.5 rounded-full bg-[var(--brand-500)] animate-bounce [animation-delay:-0.3s]" />
                                  <span className="size-1.5 rounded-full bg-[var(--brand-500)] animate-bounce [animation-delay:-0.15s]" />
                                  <span className="size-1.5 rounded-full bg-[var(--brand-500)] animate-bounce" />
                                </span>
                                <span className="ai-shimmer-text font-medium">
                                  {phase === "thinking" ? "در حال تحلیل و آماده‌سازی پاسخ" : "در حال دریافت پاسخ"}
                                </span>
                                {elapsed > 0 && (
                                  <span className="text-[11px] text-[var(--foreground-subtle)] tabular-nums">
                                    {elapsed.toLocaleString("fa-IR")} ثانیه
                                  </span>
                                )}
                              </div>
                            ) : (
                              <>
                                <AssistantMarkdown content={t.content} />
                                {isLast && busy && phase === "streaming" && <span className="ai-caret" aria-hidden="true" />}
                              </>
                            )}
                          </div>

                          {/* Message actions */}
                          {!t.pending && !!t.content.trim() && (
                            <div className="flex items-center gap-1 mt-1.5 px-0.5">
                              <button
                                type="button"
                                onClick={() => copyMessage(i, t.content)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10.5px] text-[var(--foreground-subtle)] hover:text-[var(--foreground)] hover:bg-[var(--background-muted)] transition-colors"
                                aria-label="کپی پاسخ"
                              >
                                {copiedIdx === i ? (
                                  <>
                                    <Check className="size-3 text-[var(--brand-500)]" /> کپی شد
                                  </>
                                ) : (
                                  <>
                                    <Copy className="size-3" /> کپی
                                  </>
                                )}
                              </button>
                              {isLast && lastAnswerComplete && (
                                <button
                                  type="button"
                                  onClick={regenerate}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10.5px] text-[var(--foreground-subtle)] hover:text-[var(--foreground)] hover:bg-[var(--background-muted)] transition-colors"
                                  aria-label="تولید دوبارهٔ پاسخ"
                                >
                                  <RefreshCw className="size-3" /> پاسخ دوباره
                                </button>
                              )}
                              {elapsed === 0 && isLast && !busy && t.content.length > 600 && (
                                <span className="text-[10.5px] text-[var(--foreground-subtle)] ms-auto">
                                  {t.content.length.toLocaleString("fa-IR")} نویسه
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {/* Follow-up chips */}
                  {lastAnswerComplete && !error && (
                    <div className="flex flex-wrap gap-1.5 ps-9">
                      {FOLLOW_UPS.map((f) => (
                        <button
                          key={f}
                          type="button"
                          onClick={() => send(f)}
                          className="px-2.5 py-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--card)] hover:bg-[var(--accent)] text-[11px] text-[var(--foreground-muted)] hover:text-[var(--foreground)] transition-colors"
                        >
                          {f}
                        </button>
                      ))}
                    </div>
                  )}

                  {error && (
                    <div
                      role="alert"
                      className="rounded-2xl border border-red-300/60 bg-red-50 dark:border-red-800/60 dark:bg-red-950/30 px-3.5 py-2.5 text-[12px] text-red-700 dark:text-red-300 leading-6"
                    >
                      <div className="font-semibold mb-0.5">پاسخ دریافت نشد</div>
                      <div>{error}</div>
                      {lastTurn?.role === "user" && (
                        <button
                          type="button"
                          onClick={regenerate}
                          className="mt-1.5 inline-flex items-center gap-1 font-semibold underline underline-offset-2"
                        >
                          <RefreshCw className="size-3" /> تلاش دوباره
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Composer */}
                <div className="border-t border-[var(--border-subtle)] bg-[var(--card)] px-3 pt-2.5 pb-3 shrink-0">
                  <div className="flex items-end gap-2 rounded-[18px] border border-[var(--border)] bg-[var(--background-subtle)] p-1.5 ps-3 focus-within:border-[var(--brand-400)] focus-within:ring-2 focus-within:ring-[var(--ring)]/25 transition-shadow">
                    <textarea
                      ref={taRef}
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          send(input);
                        }
                      }}
                      rows={1}
                      disabled={busy}
                      placeholder={mode === "analysis" ? "چه تحلیلی می‌خواهید؟" : "پیام خود را بنویسید…"}
                      aria-label="متن پیام"
                      className="flex-1 resize-none bg-transparent max-h-[132px] min-h-[36px] py-1.5 text-[13px] leading-6 text-[var(--foreground)] placeholder:text-[var(--foreground-subtle)] outline-none disabled:opacity-60"
                    />
                    {busy ? (
                      <button
                        type="button"
                        onClick={stopGeneration}
                        aria-label="توقف تولید پاسخ"
                        title="توقف"
                        className="grid place-items-center size-9 rounded-[13px] bg-[var(--foreground)] text-[var(--background)] hover:opacity-90 transition-opacity shrink-0"
                      >
                        <Square className="size-3.5 fill-current" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => send(input)}
                        disabled={!input.trim()}
                        aria-label="ارسال پیام"
                        title="ارسال (Enter)"
                        className="grid place-items-center size-9 rounded-[13px] bg-gradient-to-br from-[var(--brand-500)] to-[var(--brand-700)] text-white disabled:opacity-35 disabled:grayscale hover:brightness-105 transition shrink-0"
                      >
                        <Send className="size-4" />
                      </button>
                    )}
                  </div>
                  <div className="flex items-center justify-between mt-2 px-1">
                    <span className="text-[10.5px] text-[var(--foreground-subtle)]">
                      Enter ارسال · Shift+Enter خط جدید
                    </span>
                    <span className="text-[10.5px] text-[var(--foreground-subtle)] tabular-nums">
                      {modelLabel} · دسترسی به {(articles || []).length.toLocaleString("fa-IR")} تیتر
                    </span>
                  </div>
                </div>
              </>
            ) : (
              /* Translation tab */
              <div className="flex-1 flex flex-col overflow-y-auto p-3.5 gap-3 ai-thin-scroll">
                <div className="flex items-center justify-between gap-2">
                  <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--background-subtle)] p-0.5" role="group" aria-label="زبان مقصد">
                    {(
                      [
                        ["fa", "به فارسی"],
                        ["en", "به انگلیسی"],
                      ] as const
                    ).map(([v, label]) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setTrTo(v)}
                        className={`px-3 py-1.5 rounded-[10px] text-[12px] font-semibold transition-colors ${
                          trTo === v
                            ? "bg-[var(--card)] text-[var(--brand-700)] dark:text-[var(--brand-200)] shadow-[var(--shadow-xs)] border border-[var(--border-subtle)]"
                            : "text-[var(--foreground-muted)] hover:text-[var(--foreground)] border border-transparent"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-1">
                    {selectedArticle && (
                      <button
                        type="button"
                        onClick={prefillSelected}
                        disabled={trBusy}
                        className="inline-flex items-center gap-1 text-[11.5px] px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--card)] text-[var(--foreground-muted)] hover:text-[var(--foreground)] hover:bg-[var(--accent)] transition-colors disabled:opacity-40"
                      >
                        <Plus className="size-3" />
                        خبر باز
                      </button>
                    )}
                    {(trText || trResult) && (
                      <button
                        type="button"
                        onClick={clearTranslate}
                        aria-label="پاک کردن"
                        title="پاک کردن"
                        className="grid place-items-center size-8 rounded-lg text-[var(--foreground-muted)] hover:text-[var(--foreground)] hover:bg-[var(--background-muted)] transition-colors"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="relative">
                  <textarea
                    id="assistant-translate-input"
                    value={trText}
                    onChange={(e) => setTrText(e.target.value)}
                    rows={6}
                    dir="auto"
                    placeholder="متن خبر یا تیتر را اینجا بچسبانید تا با هوش مصنوعی ترجمه شود…"
                    className="w-full rounded-2xl border border-[var(--border)] bg-[var(--background-subtle)] px-3.5 py-3 text-[13px] leading-7 text-[var(--foreground)] placeholder:text-[var(--foreground-subtle)] outline-none focus:border-[var(--brand-400)] focus:ring-2 focus:ring-[var(--ring)]/25 resize-y min-h-[140px]"
                  />
                  {trText && (
                    <span className="absolute bottom-2 left-3 text-[10.5px] text-[var(--foreground-subtle)] tabular-nums pointer-events-none">
                      {trText.length.toLocaleString("fa-IR")} نویسه
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => runTranslate()}
                    disabled={trBusy || !trText.trim()}
                    className="flex-1 inline-flex items-center justify-center gap-2 rounded-2xl bg-gradient-to-br from-[var(--brand-500)] to-[var(--brand-700)] px-3 py-3 text-[13px] font-bold text-white disabled:opacity-40 disabled:grayscale hover:brightness-105 transition"
                  >
                    {trBusy ? <Loader2 className="size-4 animate-spin" /> : <Languages className="size-4" />}
                    {trBusy ? "در حال ترجمه…" : trTo === "fa" ? "ترجمه به فارسی" : "Translate to English"}
                  </button>
                  {trBusy && (
                    <button
                      type="button"
                      onClick={stopGeneration}
                      aria-label="توقف ترجمه"
                      title="توقف"
                      className="grid place-items-center size-11 rounded-2xl bg-[var(--foreground)] text-[var(--background)] hover:opacity-90 transition"
                    >
                      <Square className="size-3.5 fill-current" />
                    </button>
                  )}
                </div>

                {trError && (
                  <div role="alert" className="rounded-2xl border border-red-300/60 bg-red-50 dark:border-red-800/60 dark:bg-red-950/30 px-3.5 py-2.5 text-[12px] text-red-700 dark:text-red-300 leading-6">
                    {trError}
                  </div>
                )}

                {(trResult || trThinking) && (
                  <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--background-subtle)] p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11.5px] font-bold text-[var(--foreground-muted)] flex items-center gap-1.5">
                        <Languages className="size-3.5 text-[var(--brand-600)] dark:text-[var(--brand-400)]" />
                        {trTo === "fa" ? "ترجمهٔ فارسی" : "English Translation"}
                      </span>
                      {trResult && !trBusy && (
                        <button
                          type="button"
                          onClick={copyTranslation}
                          className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-[var(--brand-600)] dark:text-[var(--brand-400)] hover:underline"
                        >
                          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                          {copied ? "کپی شد" : "کپی"}
                        </button>
                      )}
                    </div>
                    {trThinking && !trResult ? (
                      <div className="flex items-center gap-2 text-[12.5px] text-[var(--foreground-muted)]">
                        <span className="inline-flex gap-1">
                          <span className="size-1.5 rounded-full bg-[var(--brand-500)] animate-bounce [animation-delay:-0.3s]" />
                          <span className="size-1.5 rounded-full bg-[var(--brand-500)] animate-bounce [animation-delay:-0.15s]" />
                          <span className="size-1.5 rounded-full bg-[var(--brand-500)] animate-bounce" />
                        </span>
                        <span className="ai-shimmer-text font-medium">در حال ترجمه</span>
                        {elapsed > 0 && <span className="text-[11px] tabular-nums">{elapsed.toLocaleString("fa-IR")} ثانیه</span>}
                      </div>
                    ) : (
                      <>
                        <div
                          dir={trTo === "fa" ? "rtl" : "ltr"}
                          className={`text-[13.5px] leading-8 text-[var(--foreground)] whitespace-pre-wrap select-text ${
                            trTo === "en" ? "text-left font-sans" : ""
                          }`}
                        >
                          {trResult}
                          {trBusy && <span className="ai-caret" aria-hidden="true" />}
                        </div>
                      </>
                    )}
                  </div>
                )}

                {!trResult && !trBusy && !trError && (
                  <div className="mt-auto text-center px-4 py-2 text-[11.5px] text-[var(--foreground-subtle)] leading-6">
                    ترجمهٔ روان خبری با حفظ نام‌ها، اعداد و نقل‌قول‌ها · {modelLabel}
                  </div>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
