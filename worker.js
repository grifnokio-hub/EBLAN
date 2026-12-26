/**
 * All-in-One Utility & Business Bot для Cloudflare Workers
 * Модули:
 *  1. Статус-карточка в стиле юзербота (/ping, .ping) + баннер + кастомные эмодзи
 *  2. Авто-время в «О себе» (Telegram Business) и в Канале-Био (Cron)
 *  3. Пингчекер сайтов (/check) + авто-монитор аптайма (/monitor)
 *  4. Логгер удалённых и изменённых сообщений в ЛС (KV TTL 3 дня + D1) (/logs)
 *  5. Расшифровщик ГС и кружочков (Workers AI Whisper / Gemini) (.stt или переслать ГС)
 *  6. Конвертер валют (фиат + крипта) и величин (.conv)
 *  7. Переводчик (.tr) и Поисковик (.search / .wiki)
 *  8. Быстрый закладчик в Notion / GitHub (Obsidian) / D1 (.save #тег)
 */

const DEFAULT_CONFIG = {
  brand_name: "cloudflare",
  banner_type: "none", // "none" | "file_id" | "url"
  banner_value: "",
  preview_mode: false,
  emojis: {
    brand: { fallback: "⏹", id: "" },
    ping: { fallback: "⚡", id: "" },
    uptime: { fallback: "⏱", id: "" },
  },
  timezone: "Europe/Moscow",
  target_lang: "Русский",
  bio_enabled: false,
  bio_template: "🕒 {time} | ⚡ {ping}ms | ⏱ {uptime}",
  channel_id: "",
  channel_title: "",
  channel_enabled: false,
  channel_template: "🕒 Время: {time} ({date})\n⏱ Аптайм: {uptime} | ⚡ {ping} ms",
  logger_enabled: true,
  log_chat_id: "", // пусто = слать владельцу в личку с ботом
  monitors: [], // [{ url, name, down }]
  awaiting: "",
};

let d1Ready = false;
let notionTitlePropCache = {};

// ─────────────────────────── Конфиг, KV и D1 ───────────────────────────

function cfg(env) {
  return {
    botToken: String(env.BOT_TOKEN || "").trim(),
    webhookSecret: String(env.WEBHOOK_SECRET || "").trim(),
    setupKey: String(env.SETUP_KEY || "").trim(),
    ownerIdEnv: String(env.OWNER_ID || "").trim(),
    prefix: String(env.STORAGE_PREFIX || "halcyon").trim() || "halcyon",
    webhookPath: "/" + String(env.WEBHOOK_PATH || "/webhook").trim().replace(/^\/+/, ""),
    defaultTz: String(env.DEFAULT_TIMEZONE || "Europe/Moscow").trim(),
    defaultLang: String(env.DEFAULT_LANG || "Русский").trim(),
    logTtl: Math.max(60, Number(env.LOG_TTL_SECONDS || 259200)),
    geminiKeys: String(env.GEMINI_API_KEY || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    notionToken: String(env.NOTION_TOKEN || "").trim(),
    notionDbId: String(env.NOTION_DATABASE_ID || "").trim(),
    ghToken: String(env.GITHUB_TOKEN || "").trim(),
    ghRepo: String(env.GITHUB_REPO || "").trim(),
    ghPath: String(env.GITHUB_PATH || "Inbox.md").trim() || "Inbox.md",
    ghBranch: String(env.GITHUB_BRANCH || "main").trim() || "main",
  };
}

const kName = (env, key) => `${cfg(env).prefix}:${key}`;

async function kvGet(env, key, fallback = null) {
  try {
    const raw = await env.KV.get(kName(env, key));
    return raw === null || raw === undefined ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function kvPut(env, key, value, ttl = null) {
  try {
    const opts = ttl ? { expirationTtl: ttl } : undefined;
    await env.KV.put(kName(env, key), JSON.stringify(value), opts);
  } catch (err) {
    console.warn("KV put err:", err?.message);
  }
}

async function ensureD1(env) {
  if (!env.DB) return false;
  if (d1Ready) return true;
  try {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS message_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        chat_title TEXT,
        msg_id INTEGER NOT NULL,
        from_name TEXT,
        action TEXT NOT NULL,
        old_text TEXT,
        new_text TEXT,
        created_at INTEGER NOT NULL
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS bookmarks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tags TEXT,
        content TEXT NOT NULL,
        source TEXT,
        target TEXT,
        created_at INTEGER NOT NULL
      )`),
    ]);
    d1Ready = true;
    return true;
  } catch (err) {
    console.warn("D1 init failed:", err?.message);
    return false;
  }
}

async function loadState(env) {
  const C = cfg(env);
  const stored = await kvGet(env, "config", {});
  const state = {
    ...DEFAULT_CONFIG,
    timezone: C.defaultTz,
    target_lang: C.defaultLang,
    ...(stored && typeof stored === "object" ? stored : {}),
  };
  state.emojis = {
    brand: { ...DEFAULT_CONFIG.emojis.brand, ...(stored?.emojis?.brand || {}) },
    ping: { ...DEFAULT_CONFIG.emojis.ping, ...(stored?.emojis?.ping || {}) },
    uptime: { ...DEFAULT_CONFIG.emojis.uptime, ...(stored?.emojis?.uptime || {}) },
  };
  if (!Array.isArray(state.monitors)) state.monitors = [];
  return state;
}

const saveState = (env, state) => kvPut(env, "config", state);

async function getOwnerId(env) {
  const fromEnv = cfg(env).ownerIdEnv;
  if (fromEnv && /^\d+$/.test(fromEnv)) return Number(fromEnv);
  const fromKv = await kvGet(env, "owner_id", null);
  return fromKv ? Number(fromKv) : null;
}

async function ensureBootTs(env) {
  let boot = await kvGet(env, "boot_ts", null);
  if (!boot) {
    boot = Date.now();
    await kvPut(env, "boot_ts", boot);
  }
  return Number(boot);
}

// ─────────────────────────── Базовые утилиты ───────────────────────────

function esc(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function uint8ToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const utf8ToBase64 = (str) => uint8ToBase64(new TextEncoder().encode(str));

function base64ToUtf8(b64) {
  const bin = atob(String(b64 || "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function fmtUptime(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(totalSec / 86400);
  const rem = totalSec % 86400;
  const h = Math.floor(rem / 3600);
  const m = String(Math.floor((rem % 3600) / 60)).padStart(2, "0");
  const s = String(rem % 60).padStart(2, "0");
  return d > 0 ? `${d}d ${h}:${m}:${s}` : `${h}:${m}:${s}`;
}

function getTimeParts(tz) {
  const now = new Date();
  const fmt = (zone) => ({
    time: new Intl.DateTimeFormat("ru-RU", { timeZone: zone, hour: "2-digit", minute: "2-digit", hour12: false }).format(now),
    date: new Intl.DateTimeFormat("ru-RU", { timeZone: zone, day: "2-digit", month: "2-digit", year: "numeric" }).format(now),
    tz: zone,
  });
  try {
    return fmt(tz || "UTC");
  } catch {
    return fmt("UTC");
  }
}

function renderTemplate(tpl, vars) {
  return String(tpl || "")
    .replace(/\{time\}/gi, vars.time)
    .replace(/\{date\}/gi, vars.date)
    .replace(/\{uptime\}/gi, vars.uptime)
    .replace(/\{ping\}/gi, vars.ping)
    .replace(/\{tz\}/gi, vars.tz);
}

const btn = (text, data) => ({ text, callback_data: data });

// ─────────────────────────── Telegram API ───────────────────────────

class TgError extends Error {
  constructor(method, code, description) {
    super(`${method}: ${code} ${description}`);
    this.code = code;
    this.description = description || "";
  }
}

async function tg(env, method, payload = {}) {
  const token = cfg(env).botToken;
  if (!token) throw new Error("BOT_TOKEN не задан");
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  let data = {};
  try {
    data = await resp.json();
  } catch {}
  if (!data.ok) throw new TgError(method, data.error_code ?? resp.status, data.description);
  return data.result;
}

async function measureTgPing(env) {
  const t0 = performance.now();
  await tg(env, "getMe");
  return (performance.now() - t0).toFixed(3);
}

async function sendMsg(env, chatId, text, replyMarkup = undefined, replyTo = null, extra = {}) {
  const payload = { chat_id: chatId, text, parse_mode: "HTML", ...extra };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  if (replyTo) payload.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
  return tg(env, "sendMessage", payload);
}

async function editMsg(env, chatId, messageId, text, replyMarkup = undefined) {
  const payload = { chat_id: chatId, message_id: messageId, text, parse_mode: "HTML" };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tg(env, "editMessageText", payload);
}

const answerCb = (env, id, text = undefined, alert = false) =>
  tg(env, "answerCallbackQuery", { callback_query_id: id, text, show_alert: alert });

async function sendStatusCard(env, chatId, state, pingMs, uptimeStr, replyTo = null) {
  const emoji = (slot, custom) =>
    custom && slot?.id ? `<tg-emoji emoji-id="${esc(slot.id)}">${slot.fallback}</tg-emoji>` : slot?.fallback || "•";

  const makeCaption = (custom) =>
    `<blockquote>${emoji(state.emojis.brand, custom)} ${esc(state.brand_name)}</blockquote>\n` +
    `<blockquote>${emoji(state.emojis.ping, custom)} ${esc(pingMs)} — <i>ping.</i></blockquote>\n` +
    `<blockquote>${emoji(state.emojis.uptime, custom)} ${esc(uptimeStr)} — <i>uptime.</i></blockquote>`;

  const hasBanner = state.banner_type !== "none" && Boolean(state.banner_value);
  const replyParams = replyTo ? { message_id: replyTo, allow_sending_without_reply: true } : undefined;

  const trySend = (custom) => {
    const caption = makeCaption(custom);
    if (hasBanner && state.banner_type === "url" && state.preview_mode) {
      return tg(env, "sendMessage", {
        chat_id: chatId,
        text: caption,
        parse_mode: "HTML",
        reply_parameters: replyParams,
        link_preview_options: {
          is_disabled: false,
          url: state.banner_value,
          prefer_large_media: true,
          show_above_text: true,
        },
      });
    }
    if (hasBanner) {
      return tg(env, "sendPhoto", {
        chat_id: chatId,
        photo: state.banner_value,
        caption,
        parse_mode: "HTML",
        reply_parameters: replyParams,
      });
    }
    return tg(env, "sendMessage", {
      chat_id: chatId,
      text: caption,
      parse_mode: "HTML",
      reply_parameters: replyParams,
    });
  };

  try {
    return await trySend(true);
  } catch (err) {
    if (/CUSTOM_EMOJI|emoji|HTML|parse/i.test(err?.description || "")) return await trySend(false);
    throw err;
  }
}

// ─────────────────────────── Модуль 1: Конвертер (.conv) ───────────────────────────

const UNIT_GROUPS = {
  length: {
    base: "m",
    factors: { mm: 0.001, мм: 0.001, cm: 0.01, см: 0.01, m: 1, м: 1, km: 1000, км: 1000, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344 },
  },
  weight: {
    base: "g",
    factors: { mg: 0.001, мг: 0.001, g: 1, г: 1, kg: 1000, кг: 1000, t: 1e6, т: 1e6, oz: 28.3495231, lb: 453.59237 },
  },
  data: {
    base: "b",
    factors: { b: 1, byte: 1, kb: 1024, кб: 1024, mb: 1024 ** 2, мб: 1024 ** 2, gb: 1024 ** 3, гб: 1024 ** 3, tb: 1024 ** 4, тб: 1024 ** 4 },
  },
};

const CURRENCY_ALIASES = {
  $: "usd", долл: "usd", доллар: "usd", долларов: "usd",
  "€": "eur", евро: "eur",
  "₽": "rub", руб: "rub", рубль: "rub", рублей: "rub",
  "₴": "uah", грн: "uah",
  "₸": "kzt", тенге: "kzt",
  тон: "ton", биток: "btc", эфир: "eth",
};

function convertUnits(amount, fromRaw, toRaw) {
  const from = fromRaw.toLowerCase();
  const to = (toRaw || "").toLowerCase();

  // Температура
  const temps = new Set(["c", "с", "f", "ф", "k", "к"]);
  if (temps.has(from) && (!to || temps.has(to))) {
    const norm = (x) => (x === "с" ? "c" : x === "ф" ? "f" : x === "к" ? "k" : x);
    const f = norm(from);
    const cVal = f === "c" ? amount : f === "f" ? ((amount - 32) * 5) / 9 : amount - 273.15;
    const out = { c: cVal, f: (cVal * 9) / 5 + 32, k: cVal + 273.15 };
    if (to) return `${amount} °${f.toUpperCase()} = <b>${out[norm(to)].toFixed(2)} °${norm(to).toUpperCase()}</b>`;
    return `${amount} °${f.toUpperCase()} =\n• <b>${out.c.toFixed(2)} °C</b>\n• <b>${out.f.toFixed(2)} °F</b>\n• <b>${out.k.toFixed(2)} K</b>`;
  }

  for (const grp of Object.values(UNIT_GROUPS)) {
    if (from in grp.factors) {
      if (to && !(to in grp.factors)) return null;
      const baseVal = amount * grp.factors[from];
      if (to) {
        const res = baseVal / grp.factors[to];
        return `${amount} ${from} = <b>${Number(res.toFixed(6))} ${to}</b>`;
      }
      const preview = Object.entries(grp.factors)
        .filter(([k]) => /^[a-z]+$/.test(k) && k !== from)
        .slice(0, 5)
        .map(([k, factor]) => `• <b>${Number((baseVal / factor).toFixed(4))} ${k}</b>`);
      return `${amount} ${from} =\n${preview.join("\n")}`;
    }
  }
  return null;
}

async function handleConvert(argStr) {
  const parts = String(argStr || "").trim().replace(/,/g, ".").split(/\s+/).filter(Boolean);
  if (parts.length < 2 || isNaN(Number(parts[0]))) {
    return (
      "💱 <b>Конвертер валют и величин</b>\n\n" +
      "Примеры:\n" +
      "• <code>.conv 100 usd rub</code>\n" +
      "• <code>.conv 50 ton</code> (в RUB/USD/EUR)\n" +
      "• <code>.conv 10 km mi</code> / <code>36.6 c f</code> / <code>5 gb mb</code>"
    );
  }
  const amount = Number(parts[0]);
  const fromUnit = CURRENCY_ALIASES[parts[1].toLowerCase()] || parts[1].toLowerCase();
  const toUnit = parts[2] ? CURRENCY_ALIASES[parts[2].toLowerCase()] || parts[2].toLowerCase() : "";

  const unitResult = convertUnits(amount, parts[1], parts[2] || "");
  if (unitResult) return `📐 <b>Конвертация величин</b>\n<blockquote>${unitResult}</blockquote>`;

  // Валюты + Крипта через jsDelivr CDN (без ключей и лимитов)
  let rates = null;
  try {
    const r = await fetch(`https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/${encodeURIComponent(fromUnit)}.json`);
    if (r.ok) {
      const data = await r.json();
      rates = data?.[fromUnit] || null;
    }
  } catch {}

  if (!rates) {
    try {
      const r2 = await fetch(`https://open.er-api.com/v6/latest/${encodeURIComponent(fromUnit.toUpperCase())}`);
      if (r2.ok) {
        const d2 = await r2.json();
        if (d2?.rates) {
          rates = Object.fromEntries(Object.entries(d2.rates).map(([k, v]) => [k.toLowerCase(), v]));
        }
      }
    } catch {}
  }

  if (!rates) return `❌ Не найдена валюта или единица: <code>${esc(parts[1])}</code>`;

  const fmtNum = (n) => (n >= 1 ? n.toLocaleString("ru-RU", { maximumFractionDigits: 2 }) : n.toPrecision(4));
  if (toUnit) {
    const rate = rates[toUnit];
    if (!rate) return `❌ Не найдена целевая валюта: <code>${esc(parts[2])}</code>`;
    return (
      `💱 <b>${amount} ${fromUnit.toUpperCase()}</b>\n` +
      `<blockquote>→ <b>${fmtNum(amount * rate)} ${toUnit.toUpperCase()}</b></blockquote>`
    );
  }

  const defaults = ["rub", "usd", "eur", "uah", "kzt", "ton", "btc"].filter((c) => c !== fromUnit && rates[c]);
  const lines = defaults.slice(0, 5).map((c) => `• <b>${fmtNum(amount * rates[c])} ${c.toUpperCase()}</b>`);
  return `💱 <b>${amount} ${fromUnit.toUpperCase()}</b>\n<blockquote>${lines.join("\n")}</blockquote>`;
}

// ─────────────────────────── Модуль 2: Переводчик (.tr) ───────────────────────────

async function callGemini(env, prompt, useSearch = false) {
  const keys = cfg(env).geminiKeys;
  if (!keys.length) return null;
  const models = ["gemini-2.5-flash", "gemini-flash-latest"];
  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2 },
  };
  if (useSearch) body.tools = [{ google_search: {} }];

  for (const model of models) {
    for (const key of keys) {
      try {
        const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify(body),
        });
        if (!resp.ok) continue;
        const data = await resp.json();
        const cand = data?.candidates?.[0];
        const text = (cand?.content?.parts || []).map((p) => p.text || "").join("").trim();
        if (!text) continue;
        const chunks = cand?.groundingMetadata?.groundingChunks || [];
        const links = chunks
          .map((c) => c.web)
          .filter((w) => w?.uri && w?.title)
          .slice(0, 4);
        return { text, links };
      } catch {}
    }
  }
  return null;
}

const LANG_HINTS = {
  ru: "Russian", рус: "Russian", русский: "Russian",
  en: "English", англ: "English", english: "English",
  uk: "Ukrainian", укр: "Ukrainian",
  de: "German", нем: "German",
  fr: "French", фр: "French",
  es: "Spanish", исп: "Spanish",
  zh: "Chinese", кит: "Chinese",
  ja: "Japanese", яп: "Japanese",
  pl: "Polish", пол: "Polish",
  tr: "Turkish", тур: "Turkish",
};

async function translateText(env, text, targetLang) {
  const prompt = `Translate the following text into ${targetLang}. Keep tone and formatting natural. Return ONLY the translation:\n\n${text}`;
  const gem = await callGemini(env, prompt, false);
  if (gem?.text) return { text: gem.text, engine: "Gemini" };

  if (env.AI) {
    try {
      const res = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
        messages: [
          { role: "system", content: `You are a precise translator. Translate user text into ${targetLang}. Reply ONLY with the translated text, no notes.` },
          { role: "user", content: text.slice(0, 3500) },
        ],
      });
      if (res?.response) return { text: res.response.trim(), engine: "Workers AI" };
    } catch {}
    try {
      const isCyrillic = /[а-яё]/i.test(text);
      const out = await env.AI.run("@cf/meta/m2m100-1.2b", {
        text: text.slice(0, 2000),
        source_lang: isCyrillic ? "russian" : "english",
        target_lang: targetLang.toLowerCase().startsWith("en") ? "english" : "russian",
      });
      if (out?.translated_text) return { text: out.translated_text.trim(), engine: "Workers AI (M2M100)" };
    } catch {}
  }

  return null;
}

// ─────────────────────────── Модуль 3: Поисковик (.search) ───────────────────────────

async function webSearch(env, query) {
  // 1. Gemini + Google Search Grounding (если задан GEMINI_API_KEY)
  const gem = await callGemini(
    env,
    `Ответь кратко и по делу на русском языке на запрос, используя актуальный поиск: "${query}". Без лишней воды, 3-6 предложений.`,
    true
  );
  if (gem?.text) {
    const src = gem.links.length
      ? "\n\n🔗 <b>Источники:</b>\n" + gem.links.map((l) => `• <a href="${esc(l.uri)}">${esc(l.title)}</a>`).join("\n")
      : "";
    return `🔎 <b>Поиск:</b> <i>${esc(query)}</i>\n<blockquote>${esc(gem.text)}</blockquote>${src}`;
  }

  // 2. Фоллбэк без ключей: Wikipedia API (RU -> EN) + DuckDuckGo Instant Answer
  for (const lang of ["ru", "en"]) {
    try {
      const sResp = await fetch(
        `https://${lang}.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=1&format=json`
      );
      if (sResp.ok) {
        const sData = await sResp.json();
        const title = sData?.[1]?.[0];
        if (title) {
          const sumResp = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`);
          if (sumResp.ok) {
            const sum = await sumResp.json();
            if (sum?.extract) {
              const pageUrl = sum.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title)}`;
              return (
                `📚 <b>Wikipedia (${lang.toUpperCase()}): ${esc(sum.title)}</b>\n` +
                `<blockquote>${esc(sum.extract.slice(0, 900))}</blockquote>\n` +
                `🔗 <a href="${esc(pageUrl)}">Читать полностью</a>`
              );
            }
          }
        }
      }
    } catch {}
  }

  try {
    const ddg = await fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1`);
    if (ddg.ok) {
      const d = await ddg.json();
      if (d?.AbstractText) {
        return (
          `🦆 <b>DuckDuckGo: ${esc(d.Heading || query)}</b>\n` +
          `<blockquote>${esc(d.AbstractText.slice(0, 900))}</blockquote>` +
          (d.AbstractURL ? `\n🔗 <a href="${esc(d.AbstractURL)}">Источник</a>` : "")
        );
      }
    }
  } catch {}

  return (
    `🤷 Ничего не нашлось в Wikipedia/DuckDuckGo по запросу <i>${esc(query)}</i>.\n` +
    `<i>Совет: добавь секрет <code>GEMINI_API_KEY</code> — тогда заработает полноценный Google Поиск!</i>`
  );
}

// ─────────────────────────── Модуль 4: Расшифровщик ГС (.stt) ───────────────────────────

async function transcribeTelegramAudio(env, fileId) {
  if (!env.AI) {
    throw new Error("Биндинг [ai] не подключён в wrangler.toml");
  }
  const fileInfo = await tg(env, "getFile", { file_id: fileId });
  if (!fileInfo?.file_path) throw new Error("Telegram не вернул путь к файлу");
  if (fileInfo.file_size && fileInfo.file_size > 20 * 1024 * 1024) {
    throw new Error("Файл больше 20 МБ (лимит Bot API)");
  }

  const dl = await fetch(`https://api.telegram.org/file/bot${cfg(env).botToken}/${fileInfo.file_path}`);
  if (!dl.ok) throw new Error(`Ошибка скачивания аудио: HTTP ${dl.status}`);
  const buf = new Uint8Array(await dl.arrayBuffer());

  try {
    const res = await env.AI.run("@cf/openai/whisper-large-v3-turbo", {
      audio: uint8ToBase64(buf),
    });
    if (res?.text) return res.text.trim();
  } catch {}

  const res2 = await env.AI.run("@cf/openai/whisper", {
    audio: [...buf],
  });
  return (res2?.text || "").trim();
}

// ─────────────────────────── Модуль 5: Закладчик (.save) ───────────────────────────

async function saveToNotion(env, title, bodyText, tags, sourceInfo) {
  const C = cfg(env);
  if (!C.notionToken || !C.notionDbId) return null;

  const headers = {
    Authorization: `Bearer ${C.notionToken}`,
    "Notion-Version": "2022-06-28",
    "Content-Type": "application/json",
  };

  let schema = notionTitlePropCache[C.notionDbId];
  if (!schema) {
    const dbResp = await fetch(`https://api.notion.com/v1/databases/${C.notionDbId}`, { headers });
    if (!dbResp.ok) throw new Error(`Notion DB error ${dbResp.status}`);
    const dbData = await dbResp.json();
    const props = dbData?.properties || {};
    const titleEntry = Object.entries(props).find(([, v]) => v.type === "title");
    schema = {
      titleProp: titleEntry ? titleEntry[0] : "Name",
      tagsProp: Object.entries(props).find(([k, v]) => v.type === "multi_select" && /tag|тег/i.test(k))?.[0] || null,
      urlProp: Object.entries(props).find(([, v]) => v.type === "url")?.[0] || null,
    };
    notionTitlePropCache[C.notionDbId] = schema;
  }

  const properties = {
    [schema.titleProp]: { title: [{ text: { content: title.slice(0, 120) || "Заметка из Telegram" } }] },
  };
  if (schema.tagsProp && tags.length) {
    properties[schema.tagsProp] = { multi_select: tags.map((t) => ({ name: t.replace(/^#/, "").slice(0, 50) })) };
  }
  const urlMatch = bodyText.match(/https?:\/\/\S+/i);
  if (schema.urlProp && urlMatch) {
    properties[schema.urlProp] = { url: urlMatch[0] };
  }

  const blocks = [
    {
      object: "block",
      type: "paragraph",
      paragraph: { rich_text: [{ type: "text", text: { content: bodyText.slice(0, 1900) } }] },
    },
    {
      object: "block",
      type: "callout",
      callout: {
        rich_text: [{ type: "text", text: { content: `Источник: ${sourceInfo} | Теги: ${tags.join(" ") || "нет"}` } }],
      },
    },
  ];

  const resp = await fetch("https://api.notion.com/v1/pages", {
    method: "POST",
    headers,
    body: JSON.stringify({
      parent: { database_id: C.notionDbId },
      properties,
      children: blocks,
    }),
  });
  if (!resp.ok) {
    const errBody = await resp.text();
    throw new Error(`Notion ${resp.status}: ${errBody.slice(0, 150)}`);
  }
  const page = await resp.json();
  return page?.url || "Notion";
}

async function saveToGitHub(env, bodyText, tags, sourceInfo, tz) {
  const C = cfg(env);
  if (!C.ghToken || !C.ghRepo) return null;

  const { time, date } = getTimeParts(tz);
  const tagStr = tags.length ? tags.join(" ") : "#inbox";
  const headers = {
    Authorization: `Bearer ${C.ghToken}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "Cloudflare-Worker-TgBot",
    "Content-Type": "application/json",
  };

  let targetPath = C.ghPath.replace(/^\/+/, "");
  let existingSha = undefined;
  let newContent = "";

  if (targetPath.endsWith("/")) {
    // Отдельный файл под заметку (идеально для Obsidian Vault)
    const stamp = `${date.split(".").reverse().join("-")}_${time.replace(":", "-")}_${Math.floor(Math.random() * 1000)}`;
    targetPath = `${targetPath}${stamp}.md`;
    newContent =
      `---\ndate: ${date} ${time}\ntags: [${tags.map((t) => t.replace(/^#/, "")).join(", ")}]\nsource: "${sourceInfo}"\n---\n\n` +
      `${bodyText}\n`;
  } else {
    // Дописываем в единый Inbox.md
    const getUrl = `https://api.github.com/repos/${C.ghRepo}/contents/${targetPath}?ref=${encodeURIComponent(C.ghBranch)}`;
    const getResp = await fetch(getUrl, { headers });
    let oldText = "# Inbox\n\n";
    if (getResp.ok) {
      const fileData = await getResp.json();
      existingSha = fileData.sha;
      oldText = fileData.content ? base64ToUtf8(fileData.content) : "";
    }
    const entry = `\n- **${date} ${time}** ${tagStr} _(${sourceInfo})_\n  ${bodyText.replace(/\n/g, "\n  ")}\n`;
    newContent = oldText.trimEnd() + "\n" + entry;
  }

  const putUrl = `https://api.github.com/repos/${C.ghRepo}/contents/${targetPath}`;
  const putResp = await fetch(putUrl, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      message: `tg-save: ${tagStr}`,
      content: utf8ToBase64(newContent),
      branch: C.ghBranch,
      sha: existingSha,
    }),
  });
  if (!putResp.ok) {
    const err = await putResp.text();
    throw new Error(`GitHub ${putResp.status}: ${err.slice(0, 140)}`);
  }
  const out = await putResp.json();
  return out?.content?.html_url || `https://github.com/${C.ghRepo}`;
}

async function handleSaveCommand(env, msg, argStr, state) {
  const reply = msg.reply_to_message;
  const tags = (argStr.match(/#[A-Za-zА-Яа-яёЁ0-9_]+/g) || []);
  const noteExtra = argStr.replace(/#[A-Za-zА-Яа-яёЁ0-9_]+/g, "").trim();

  let content = "";
  let sourceInfo = msg.chat?.title || msg.chat?.first_name || `chat_${msg.chat?.id}`;
  if (reply) {
    const rText = reply.text || reply.caption || "[Медиа без текста]";
    const fromName = reply.from ? [reply.from.first_name, reply.from.last_name].filter(Boolean).join(" ") : "Неизвестный";
    sourceInfo = `${fromName} (${sourceInfo})`;
    content = noteExtra ? `${noteExtra}\n\n${rText}` : rText;
  } else {
    content = noteExtra;
  }

  if (!content) {
    return "📌 Ответь командой <code>.save #тег</code> на любое сообщение или напиши <code>.save #идея текст</code>.";
  }

  const savedTo = [];
  const errors = [];

  try {
    const notionUrl = await saveToNotion(env, content.split("\n")[0], content, tags, sourceInfo);
    if (notionUrl) savedTo.push(`<a href="${esc(notionUrl)}">Notion</a>`);
  } catch (err) {
    errors.push(`Notion: ${err.message}`);
  }

  try {
    const ghUrl = await saveToGitHub(env, content, tags, sourceInfo, state.timezone);
    if (ghUrl) savedTo.push(`<a href="${esc(ghUrl)}">GitHub/Obsidian</a>`);
  } catch (err) {
    errors.push(`GitHub: ${err.message}`);
  }

  if (await ensureD1(env)) {
    try {
      await env.DB.prepare(
        "INSERT INTO bookmarks (tags, content, source, target, created_at) VALUES (?, ?, ?, ?, ?)"
      )
        .bind(tags.join(" "), content, sourceInfo, savedTo.length ? "external" : "d1", Math.floor(Date.now() / 1000))
        .run();
      savedTo.push("D1-база (/saved)");
    } catch {}
  }

  if (!savedTo.length && !errors.length) {
    return "⚠️ Не настроены Notion, GitHub или D1. Добавь секреты в Cloudflare или привяжи D1.";
  }

  let out = `🔖 <b>Сохранено!</b>\n<blockquote>${esc(content.slice(0, 300))}${content.length > 300 ? "…" : ""}</blockquote>`;
  if (tags.length) out += `\n🏷 Теги: <code>${esc(tags.join(" "))}</code>`;
  if (savedTo.length) out += `\n📦 Куда: ${savedTo.join(" • ")}`;
  if (errors.length) out += `\n⚠️ Ошибки: <code>${esc(errors.join("; "))}</code>`;
  return out;
}

// ─────────────────────────── Модуль 6: Логгер ЛС (KV + D1) ───────────────────────────

function extractMsgSnapshot(msg) {
  const text = msg.text || msg.caption || "";
  let media = "";
  if (msg.photo) media = "[Фото]";
  else if (msg.voice) media = "[Голосовое]";
  else if (msg.video_note) media = "[Кружочек]";
  else if (msg.video) media = "[Видео]";
  else if (msg.document) media = `[Файл: ${msg.document.file_name || "doc"}]`;
  else if (msg.sticker) media = `[Стикер ${msg.sticker.emoji || ""}]`;

  const fullText = [media, text].filter(Boolean).join(" ").trim();
  if (!fullText) return null;

  const fromName = msg.from
    ? [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ") + (msg.from.username ? ` (@${msg.from.username})` : "")
    : "Неизвестно";
  const chatTitle =
    [msg.chat?.first_name, msg.chat?.last_name].filter(Boolean).join(" ") ||
    msg.chat?.title ||
    String(msg.chat?.id);

  return {
    text: fullText,
    from_id: msg.from?.id || 0,
    from_name: fromName,
    chat_title: chatTitle,
    ts: msg.date || Math.floor(Date.now() / 1000),
  };
}

async function logIncomingBusinessMsg(env, msg, state) {
  if (!state.logger_enabled) return;
  const snap = extractMsgSnapshot(msg);
  if (!snap) return;
  const key = `msg:${msg.chat.id}:${msg.message_id}`;
  await kvPut(env, key, snap, cfg(env).logTtl);
}

async function logEditedBusinessMsg(env, msg, state) {
  if (!state.logger_enabled) return;
  const ownerId = await getOwnerId(env);
  const destChat = state.log_chat_id || ownerId;
  if (!destChat) return;

  const key = `msg:${msg.chat.id}:${msg.message_id}`;
  const oldSnap = await kvGet(env, key, null);
  const newSnap = extractMsgSnapshot(msg);
  if (!newSnap) return;

  await kvPut(env, key, newSnap, cfg(env).logTtl);
  if (!oldSnap || oldSnap.text === newSnap.text) return;

  if (await ensureD1(env)) {
    await env.DB.prepare(
      "INSERT INTO message_logs (chat_id, chat_title, msg_id, from_name, action, old_text, new_text, created_at) VALUES (?, ?, ?, ?, 'edit', ?, ?, ?)"
    )
      .bind(String(msg.chat.id), newSnap.chat_title, msg.message_id, newSnap.from_name, oldSnap.text, newSnap.text, Math.floor(Date.now() / 1000))
      .run()
      .catch(() => {});
  }

  await sendMsg(
    env,
    destChat,
    `✏️ <b>Сообщение изменено</b>\n` +
      `👤 Чат: <b>${esc(newSnap.chat_title)}</b> • От: ${esc(newSnap.from_name)}\n\n` +
      `<b>Было:</b>\n<blockquote>${esc(oldSnap.text.slice(0, 1500))}</blockquote>\n` +
      `<b>Стало:</b>\n<blockquote>${esc(newSnap.text.slice(0, 1500))}</blockquote>`
  ).catch(() => {});
}

async function logDeletedBusinessMsgs(env, delObj, state) {
  if (!state.logger_enabled) return;
  const ownerId = await getOwnerId(env);
  const destChat = state.log_chat_id || ownerId;
  if (!destChat) return;

  const chatId = delObj.chat?.id;
  const chatTitle =
    [delObj.chat?.first_name, delObj.chat?.last_name].filter(Boolean).join(" ") ||
    delObj.chat?.title ||
    String(chatId);

  const recovered = [];
  for (const msgId of delObj.message_ids || []) {
    const key = `msg:${chatId}:${msgId}`;
    const snap = await kvGet(env, key, null);
    if (!snap) continue;
    recovered.push({ msgId, ...snap });
    if (await ensureD1(env)) {
      await env.DB.prepare(
        "INSERT INTO message_logs (chat_id, chat_title, msg_id, from_name, action, old_text, new_text, created_at) VALUES (?, ?, ?, ?, 'delete', ?, '', ?)"
      )
        .bind(String(chatId), chatTitle, msgId, snap.from_name, snap.text, Math.floor(Date.now() / 1000))
        .run()
        .catch(() => {});
    }
  }

  if (!recovered.length) return;
  const body = recovered
    .map((r) => `<blockquote><b>${esc(r.from_name)}:</b>\n${esc(r.text.slice(0, 1000))}</blockquote>`)
    .join("\n");

  await sendMsg(
    env,
    destChat,
    `🗑 <b>Удалено сообщений: ${recovered.length}</b>\n👤 Чат: <b>${esc(chatTitle)}</b>\n\n${body}`
  ).catch(() => {});
}

// ─────────────────────────── Панели и Cron (Авто-Био + Монитор) ───────────────────────────

async function syncCronTasks(env, force = false) {
  const state = await loadState(env);
  const bootTs = await ensureBootTs(env);

  // 1. Авто-Био и Канал-Био
  if (state.bio_enabled || state.channel_enabled) {
    const needsPing =
      (state.bio_enabled && /\{ping\}/i.test(state.bio_template)) ||
      (state.channel_enabled && /\{ping\}/i.test(state.channel_template));
    let pingStr = (await kvGet(env, "last_ping", "0.000")) || "0.000";
    if (needsPing) {
      try {
        pingStr = await measureTgPing(env);
        await kvPut(env, "last_ping", pingStr);
      } catch {}
    }

    const vars = {
      ...getTimeParts(state.timezone),
      uptime: fmtUptime(Date.now() - bootTs),
      ping: pingStr,
    };

    if (state.bio_enabled) {
      const biz = await kvGet(env, "business_conn", null);
      if (biz?.id && biz?.is_enabled !== false) {
        const nextBio = renderTemplate(state.bio_template, vars).slice(0, 140);
        const lastBio = await kvGet(env, "last_bio_text", "");
        if (force || nextBio !== lastBio) {
          try {
            await tg(env, "setBusinessAccountBio", { business_connection_id: biz.id, bio: nextBio });
            await kvPut(env, "last_bio_text", nextBio);
            await kvPut(env, "last_bio_err", "");
          } catch (err) {
            await kvPut(env, "last_bio_err", err?.description || err?.message || "err");
          }
        }
      }
    }

    if (state.channel_enabled && state.channel_id) {
      const nextDesc = renderTemplate(state.channel_template, vars).slice(0, 255);
      const lastDesc = await kvGet(env, "last_ch_text", "");
      if (force || nextDesc !== lastDesc) {
        try {
          await tg(env, "setChatDescription", { chat_id: state.channel_id, description: nextDesc });
          await kvPut(env, "last_ch_text", nextDesc);
          await kvPut(env, "last_ch_err", "");
        } catch (err) {
          if (!/not modified/i.test(err?.description || "")) {
            await kvPut(env, "last_ch_err", err?.description || err?.message || "err");
          }
        }
      }
    }
  }

  // 2. Мониторинг сайтов (пингчекер по расписанию)
  if (state.monitors.length) {
    const ownerId = await getOwnerId(env);
    let changed = false;
    for (const mon of state.monitors) {
      let isDown = false;
      let statusInfo = "";
      const t0 = performance.now();
      try {
        const r = await fetch(mon.url, { method: "GET", redirect: "follow" });
        const ms = Math.round(performance.now() - t0);
        if (r.status >= 500) {
          isDown = true;
          statusInfo = `HTTP ${r.status} (${ms} ms)`;
        } else {
          statusInfo = `HTTP ${r.status} (${ms} ms)`;
        }
      } catch (err) {
        isDown = true;
        statusInfo = err?.message || "Timeout/Error";
      }

      if (Boolean(mon.down) !== isDown) {
        mon.down = isDown;
        changed = true;
        if (ownerId) {
          const alertText = isDown
            ? `🔴 <b>Сервер упал!</b>\n<blockquote>${esc(mon.url)}\n${esc(statusInfo)}</blockquote>`
            : `🟢 <b>Сервер снова в строю!</b>\n<blockquote>${esc(mon.url)}\n${esc(statusInfo)}</blockquote>`;
          await sendMsg(env, ownerId, alertText).catch(() => {});
        }
      }
    }
    if (changed) await saveState(env, state);
  }
}

function buildMainPanel(state, biz, ownerId) {
  const bannerTxt = state.banner_type === "none" ? "❌ нет" : state.banner_type === "file_id" ? "🖼 Фото TG" : "🔗 URL";
  return (
    `⚙️ <b>Панель управления</b>\n\n` +
    `👤 Владелец: <code>${ownerId ?? "не задан"}</code>\n` +
    `🏷 Бренд: <b>${esc(state.brand_name)}</b> • Баннер: ${bannerTxt}\n` +
    `🕵️ Логгер удалений/правок ЛС: ${state.logger_enabled ? "✅ ВКЛ" : "❌ ВЫКЛ"}\n` +
    `💼 «О себе» (Business): ${biz?.id ? (state.bio_enabled ? "✅ ВКЛ" : "⏸ на паузе") : "❌ не подключён"}\n` +
    `📢 Канал-Био: ${state.channel_id ? (state.channel_enabled ? "✅ ВКЛ" : "⏸ на паузе") : "❌ не задан"}\n` +
    `📡 Мониторинг URL: <b>${state.monitors.length}</b> шт.`
  );
}

function buildMainKb(state) {
  return {
    inline_keyboard: [
      [btn("⚡ Тест /ping", "act:ping"), btn("🕒 Авто-Био и Канал", "nav:bio")],
      [btn("🖼 Баннер", "ask:banner"), btn("🏷 Заголовок", "ask:brand")],
      [btn(state.logger_enabled ? "🕵️ Логгер: ✅ ВКЛ" : "🕵️ Логгер: ❌ ВЫКЛ", "tog:logger"), btn("📜 Логи /logs", "act:logs")],
      [btn(state.preview_mode ? "📰 URL: Превью" : "🖼 URL: Фото", "tog:preview"), btn("🗑 Сброс баннера", "act:clear_banner")],
      [btn("🌐 Язык перевода", "ask:lang"), btn("✨ Премиум-эмодзи", "nav:emoji")],
    ],
  };
}

function buildBioPanel(state, biz, meta) {
  const vars = { ...getTimeParts(state.timezone), uptime: fmtUptime(Date.now() - meta.bootTs), ping: meta.lastPing };
  return (
    `🕒 <b>Авто-время в «О себе» и Канале-Био</b>\n\n` +
    `🌍 Пояс: <code>${esc(state.timezone)}</code>\n` +
    `Теги: <code>{time}</code> <code>{date}</code> <code>{uptime}</code> <code>{ping}</code> <code>{tz}</code>\n\n` +
    `💼 <b>Профиль («О себе»):</b> ${biz?.id ? (biz.can_change_bio ? "✅ подключён" : "⚠️ нет прав на Bio") : "❌ не подключён"}\n` +
    `• Превью: <code>${esc(renderTemplate(state.bio_template, vars).slice(0, 140))}</code>\n` +
    (meta.lastBioErr ? `• ⚠️ <code>${esc(meta.lastBioErr)}</code>\n` : "") +
    `\n📢 <b>Канал-Био:</b> ${state.channel_id ? `<code>${esc(state.channel_id)}</code>` : "❌ не задан"}\n` +
    `• Превью:\n<code>${esc(renderTemplate(state.channel_template, vars).slice(0, 255))}</code>` +
    (meta.lastChErr ? `\n• ⚠️ <code>${esc(meta.lastChErr)}</code>` : "")
  );
}

function buildBioKb(state) {
  return {
    inline_keyboard: [
      [btn(state.bio_enabled ? "💼 Био: ✅ ВКЛ" : "💼 Био: ❌ ВЫКЛ", "tog:bio"), btn("✏️ Шаблон Био", "ask:bio_tpl")],
      [btn(state.channel_enabled ? "📢 Канал: ✅ ВКЛ" : "📢 Канал: ❌ ВЫКЛ", "tog:ch"), btn("✏️ Шаблон Канала", "ask:ch_tpl")],
      [btn("📢 Выбрать канал", "ask:ch_id"), btn("🌍 Часовой пояс", "ask:tz")],
      [btn("▶️ Обновить сейчас", "act:sync_bio"), btn("🔙 Назад", "nav:main")],
    ],
  };
}

// ─────────────────────────── Единый обработчик команд ───────────────────────────

async function executeUserCommand(env, msg, state, isBusiness = false) {
  const text = String(msg.text || msg.caption || "").trim();
  const ownerId = await getOwnerId(env);
  // Если команда вызвана из чужой ЛС (через Telegram Business), ответ шлём владельцу в личку с ботом!
  const replyChat = isBusiness ? ownerId : msg.chat.id;
  const replyTo = isBusiness ? null : msg.message_id;

  // 1. .ping / /ping
  if (/^[/.]ping(?:@\w+)?$/i.test(text)) {
    const [bootTs, pingMs] = await Promise.all([ensureBootTs(env), measureTgPing(env)]);
    await kvPut(env, "last_ping", pingMs);
    await sendStatusCard(env, replyChat, state, pingMs, fmtUptime(Date.now() - bootTs), replyTo);
    return true;
  }

  // 2. .conv / /conv
  const convMatch = text.match(/^[/.](?:conv|c)(?:@\w+)?(?:\s+([\s\S]+))?$/i);
  if (convMatch) {
    const res = await handleConvert(convMatch[1] || "");
    await sendMsg(env, replyChat, res, undefined, replyTo);
    return true;
  }

  // 3. .tr / /tr
  const trMatch = text.match(/^[/.]tr(?:@\w+)?(?:\s+([\s\S]+))?$/i);
  if (trMatch) {
    const rawArg = (trMatch[1] || "").trim();
    const parts = rawArg.split(/\s+/);
    let targetLang = state.target_lang || "Русский";
    let queryText = rawArg;

    if (parts[0] && LANG_HINTS[parts[0].toLowerCase()]) {
      targetLang = LANG_HINTS[parts[0].toLowerCase()];
      queryText = parts.slice(1).join(" ").trim();
    }
    if (!queryText && msg.reply_to_message) {
      queryText = msg.reply_to_message.text || msg.reply_to_message.caption || "";
    }
    if (!queryText) {
      await sendMsg(env, replyChat, "🌐 Ответь <code>.tr [en/ru/de]</code> на сообщение или напиши <code>.tr en Привет</code>.", undefined, replyTo);
      return true;
    }
    const tr = await translateText(env, queryText, targetLang);
    if (!tr) {
      await sendMsg(env, replyChat, "❌ Не удалось перевести (проверь биндинг <code>[ai]</code> или <code>GEMINI_API_KEY</code>).", undefined, replyTo);
    } else {
      await sendMsg(
        env,
        replyChat,
        `🌐 <b>Перевод (${esc(targetLang)})</b> <i>• ${tr.engine}</i>\n<blockquote>${esc(tr.text)}</blockquote>`,
        undefined,
        replyTo
      );
    }
    return true;
  }

  // 4. .stt / /stt (расшифровка голосовых и кружочков)
  if (/^[/.]stt(?:@\w+)?$/i.test(text)) {
    const targetMsg = msg.reply_to_message || msg;
    const media = targetMsg.voice || targetMsg.video_note || targetMsg.audio;
    if (!media?.file_id) {
      await sendMsg(env, replyChat, "🎙 Ответь командой <code>.stt</code> на голосовое сообщение или видеокружочек (или просто перешли ГС боту).", undefined, replyTo);
      return true;
    }
    const wait = await sendMsg(env, replyChat, "🎙 Расшифровываю...", undefined, replyTo);
    try {
      const transcript = await transcribeTelegramAudio(env, media.file_id);
      await editMsg(
        env,
        replyChat,
        wait.message_id,
        transcript ? `🎙 <b>Расшифровка:</b>\n<blockquote>${esc(transcript)}</blockquote>` : "🔇 Речь не распознана."
      );
    } catch (err) {
      await editMsg(env, replyChat, wait.message_id, `❌ Ошибка расшифровки: <code>${esc(err.message)}</code>`);
    }
    return true;
  }

  // 5. .search / .s / .wiki
  const searchMatch = text.match(/^[/.](?:search|s|wiki)(?:@\w+)?(?:\s+([\s\S]+))?$/i);
  if (searchMatch) {
    const q = (searchMatch[1] || "").trim();
    if (!q) {
      await sendMsg(env, replyChat, "🔎 Напиши запрос: <code>.search кто создал cloudflare</code>", undefined, replyTo);
      return true;
    }
    const wait = await sendMsg(env, replyChat, "🔎 Ищу...", undefined, replyTo);
    const out = await webSearch(env, q);
    await editMsg(env, replyChat, wait.message_id, out, undefined);
    return true;
  }

  // 6. .check <url>
  const checkMatch = text.match(/^[/.]check(?:@\w+)?(?:\s+(\S+))?/i);
  if (checkMatch) {
    let url = (checkMatch[1] || "").trim();
    if (!url) {
      await sendMsg(env, replyChat, "🌐 Укажи сайт: <code>.check google.com</code>", undefined, replyTo);
      return true;
    }
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    const t0 = performance.now();
    try {
      const r = await fetch(url, { redirect: "follow" });
      const ms = (performance.now() - t0).toFixed(3);
      await sendMsg(
        env,
        replyChat,
        `<blockquote>🌐 <b>${esc(url)}</b></blockquote>\n<blockquote>${r.ok ? "🟢" : "🟡"} HTTP <b>${r.status}</b></blockquote>\n<blockquote>⚡ ${ms} — <i>ping.</i></blockquote>`,
        undefined,
        replyTo
      );
    } catch (err) {
      const ms = (performance.now() - t0).toFixed(3);
      await sendMsg(
        env,
        replyChat,
        `<blockquote>🌐 <b>${esc(url)}</b></blockquote>\n<blockquote>🔴 ${esc(err?.message || "Ошибка")}</blockquote>\n<blockquote>⚡ ${ms} — <i>err.</i></blockquote>`,
        undefined,
        replyTo
      );
    }
    return true;
  }

  // 7. .save [#теги]
  const saveMatch = text.match(/^[/.]save(?:@\w+)?(?:\s+([\s\S]+))?$/i);
  if (saveMatch) {
    const res = await handleSaveCommand(env, msg, saveMatch[1] || "", state);
    await sendMsg(env, replyChat, res, undefined, replyTo, { disable_web_page_preview: true });
    return true;
  }

  return false;
}

// ─────────────────────────── Обработка сообщений и событий ───────────────────────────

async function handleAwaiting(env, msg, state) {
  const chatId = msg.chat.id;
  const text = String(msg.text || "").trim();
  const mode = state.awaiting;

  if (/^(\/cancel|отмена)$/i.test(text)) {
    state.awaiting = "";
    await saveState(env, state);
    await sendMsg(env, chatId, "Отменено.", undefined, msg.message_id);
    return;
  }

  if (mode === "banner") {
    const photos = msg.photo || msg.reply_to_message?.photo;
    if (Array.isArray(photos) && photos.length) {
      state.banner_type = "file_id";
      state.banner_value = photos[photos.length - 1].file_id;
    } else if (/^https?:\/\/\S+/i.test(text)) {
      state.banner_type = "url";
      state.banner_value = text;
    } else {
      await sendMsg(env, chatId, "Отправь фото или ссылку <code>https://...</code>", undefined, msg.message_id);
      return;
    }
    state.awaiting = "";
    await saveState(env, state);
    await sendMsg(env, chatId, "✅ Баннер обновлён! Проверь: /ping", undefined, msg.message_id);
  } else if (mode === "brand") {
    state.brand_name = text.slice(0, 64) || "cloudflare";
    state.awaiting = "";
    await saveState(env, state);
    await sendMsg(env, chatId, `✅ Заголовок: <b>${esc(state.brand_name)}</b>`, undefined, msg.message_id);
  } else if (mode === "lang") {
    state.target_lang = text.slice(0, 40) || "Русский";
    state.awaiting = "";
    await saveState(env, state);
    await sendMsg(env, chatId, `✅ Язык перевода: <b>${esc(state.target_lang)}</b>`, undefined, msg.message_id);
  } else if (mode === "tz") {
    try {
      new Intl.DateTimeFormat("ru-RU", { timeZone: text }).format(new Date());
    } catch {
      await sendMsg(env, chatId, "❌ Неизвестный пояс. Пример: <code>Europe/Moscow</code>", undefined, msg.message_id);
      return;
    }
    state.timezone = text;
    state.awaiting = "";
    await saveState(env, state);
    await sendMsg(env, chatId, `✅ Часовой пояс: <code>${esc(text)}</code>`, undefined, msg.message_id);
  } else if (mode === "bio_tpl") {
    state.bio_template = text.slice(0, 140);
    state.awaiting = "";
    await saveState(env, state);
    await sendMsg(env, chatId, "✅ Шаблон «О себе» сохранён.", undefined, msg.message_id);
  } else if (mode === "ch_tpl") {
    state.channel_template = text.slice(0, 255);
    state.awaiting = "";
    await saveState(env, state);
    await sendMsg(env, chatId, "✅ Шаблон Канала-Био сохранён.", undefined, msg.message_id);
  } else if (mode === "ch_id") {
    if (msg.forward_origin?.type === "channel" && msg.forward_origin.chat) {
      state.channel_id = String(msg.forward_origin.chat.id);
      state.channel_title = msg.forward_origin.chat.title || state.channel_id;
    } else if (/^(@[A-Za-z0-9_]{4,}|-100\d+)$/.test(text)) {
      state.channel_id = text;
      state.channel_title = text;
    } else {
      await sendMsg(env, chatId, "Перешли пост из канала или напиши <code>@username</code> / <code>-100...</code>", undefined, msg.message_id);
      return;
    }
    state.awaiting = "";
    await saveState(env, state);
    await sendMsg(env, chatId, `✅ Канал привязан: <b>${esc(state.channel_title)}</b>`, undefined, msg.message_id);
  }
}

async function handleMessage(msg, env) {
  if (!msg.from || msg.from.is_bot) return;
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  const text = String(msg.text || msg.caption || "").trim();

  if (/^\/id(?:@\w+)?$/i.test(text)) {
    const fwd = msg.forward_origin?.type === "channel" ? `\n📢 Channel ID: <code>${msg.forward_origin.chat.id}</code>` : "";
    await sendMsg(env, chatId, `👤 User ID: <code>${userId}</code>\n💬 Chat ID: <code>${chatId}</code>${fwd}`, undefined, msg.message_id);
    return;
  }

  const claim = text.match(/^\/claim(?:@\w+)?\s+(\S+)$/i);
  if (claim) {
    const secret = cfg(env).setupKey;
    if (!secret || claim[1] !== secret) {
      await sendMsg(env, chatId, "❌ Неверный SETUP_KEY.", undefined, msg.message_id);
      return;
    }
    await kvPut(env, "owner_id", userId);
    await sendMsg(env, chatId, `✅ Владелец привязан (<code>${userId}</code>). Открой /settings`, undefined, msg.message_id);
    return;
  }

  const ownerId = await getOwnerId(env);
  if (!ownerId) {
    await sendMsg(env, chatId, `⚠️ Владелец не задан. Отправь <code>/claim ТВОЙ_SETUP_KEY</code>`, undefined, msg.message_id);
    return;
  }
  if (userId !== ownerId) return;

  const state = await loadState(env);

  // Авто-расшифровка при отправке/пересылке голосового или кружочка боту в личку
  if (!text && msg.chat.type === "private") {
    const media = msg.voice || msg.video_note || msg.audio;
    if (media?.file_id) {
      const wait = await sendMsg(env, chatId, "🎙 Расшифровываю...", undefined, msg.message_id);
      try {
        const transcript = await transcribeTelegramAudio(env, media.file_id);
        await editMsg(
          env,
          chatId,
          wait.message_id,
          transcript ? `🎙 <b>Расшифровка:</b>\n<blockquote>${esc(transcript)}</blockquote>` : "🔇 Речь не распознана."
        );
      } catch (err) {
        await editMsg(env, chatId, wait.message_id, `❌ Ошибка: <code>${esc(err.message)}</code>`);
      }
      return;
    }
  }

  if (state.awaiting && !/^[/.](start|help|ping|settings|bio|logs|saved|monitor)\b/i.test(text)) {
    await handleAwaiting(env, msg, state);
    return;
  }
  if (state.awaiting) {
    state.awaiting = "";
    await saveState(env, state);
  }

  // Быстрая установка баннера
  if (/^[/.]setbanner\b/i.test(text)) {
    const arg = text.replace(/^[/.]setbanner(?:@\w+)?\s*/i, "").trim();
    const photos = msg.photo || msg.reply_to_message?.photo;
    if (/^(off|clear)$/i.test(arg)) {
      state.banner_type = "none";
      state.banner_value = "";
      await saveState(env, state);
      await sendMsg(env, chatId, "🗑 Баннер удалён.", undefined, msg.message_id);
      return;
    }
    if (Array.isArray(photos) && photos.length) {
      state.banner_type = "file_id";
      state.banner_value = photos[photos.length - 1].file_id;
      await saveState(env, state);
      await sendMsg(env, chatId, "✅ Баннер установлен! Проверь /ping", undefined, msg.message_id);
      return;
    }
    if (/^https?:\/\/\S+/i.test(arg)) {
      state.banner_type = "url";
      state.banner_value = arg;
      await saveState(env, state);
      await sendMsg(env, chatId, "✅ Баннер (URL) установлен!", undefined, msg.message_id);
      return;
    }
    state.awaiting = "banner";
    await saveState(env, state);
    await sendMsg(env, chatId, "🖼 Отправь картинку или ссылку <code>https://...</code>", undefined, msg.message_id);
    return;
  }

  // Общие модули (.ping, .conv, .tr, .stt, .search, .check, .save)
  if (await executeUserCommand(env, msg, state, false)) return;

  // Эмодзи
  if (/^[/.]emoji(?:@\w+)?/i.test(text)) {
    const src = msg.reply_to_message || msg;
    const entities = src.entities || src.caption_entities || [];
    const raw = src.text || src.caption || "";
    const found = entities
      .filter((e) => e.type === "custom_emoji" && e.custom_emoji_id)
      .map((e) => ({ id: e.custom_emoji_id, fallback: raw.slice(e.offset, e.offset + e.length) || "✨" }));
    if (!found.length) {
      await sendMsg(env, chatId, "✨ Отправь или ответь на сообщение с Premium-эмодзи: <code>/emoji ⚡</code>", undefined, msg.message_id);
      return;
    }
    await kvPut(env, "pending_emoji", found[0]);
    const list = found.map((e, i) => `${i + 1}. ${e.fallback} → <code>${e.id}</code>`).join("\n");
    await sendMsg(
      env,
      chatId,
      `✨ Найдено:\n${list}\n\nКуда поставить первый (<code>${found[0].id}</code>)?`,
      {
        inline_keyboard: [
          [btn("⏹ Заголовок", "emj:brand"), btn("⚡ Пинг", "emj:ping"), btn("⏱ Аптайм", "emj:uptime")],
          [btn("🗑 Сбросить все", "emj:reset")],
        ],
      },
      msg.message_id
    );
    return;
  }

  // Монитор сайтов (/monitor add|del|list)
  const monMatch = text.match(/^[/.]monitor(?:@\w+)?(?:\s+(.*))?$/i);
  if (monMatch) {
    const parts = (monMatch[1] || "").trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] || "list").toLowerCase();
    if (sub === "add" && parts[1]) {
      const u = /^https?:\/\//i.test(parts[1]) ? parts[1] : "https://" + parts[1];
      if (!state.monitors.some((m) => m.url === u)) {
        state.monitors.push({ url: u, down: false });
        await saveState(env, state);
      }
      await sendMsg(env, chatId, `📡 Добавлен в мониторинг: <code>${esc(u)}</code>`, undefined, msg.message_id);
    } else if ((sub === "del" || sub === "rm") && parts[1]) {
      const idx = Number(parts[1]) - 1;
      if (idx >= 0 && idx < state.monitors.length) {
        const [removed] = state.monitors.splice(idx, 1);
        await saveState(env, state);
        await sendMsg(env, chatId, `🗑 Удалён: <code>${esc(removed.url)}</code>`, undefined, msg.message_id);
      } else {
        await sendMsg(env, chatId, "❌ Неверный номер.", undefined, msg.message_id);
      }
    } else {
      const list = state.monitors.length
        ? state.monitors.map((m, i) => `${i + 1}. ${m.down ? "🔴" : "🟢"} <code>${esc(m.url)}</code>`).join("\n")
        : "<i>Список пуст</i>";
      await sendMsg(
        env,
        chatId,
        `📡 <b>Мониторинг сайтов (раз в минуту):</b>\n${list}\n\n• <code>/monitor add site.com</code>\n• <code>/monitor del 1</code>`,
        undefined,
        msg.message_id
      );
    }
    return;
  }

  // История логов D1 (/logs)
  if (/^\/logs(?:@\w+)?$/i.test(text)) {
    if (!(await ensureD1(env))) {
      await sendMsg(env, chatId, "ℹ️ D1-база не подключена — сейчас логгер присылает удаления/правки напрямую сюда в реальном времени через KV.", undefined, msg.message_id);
      return;
    }
    const { results } = await env.DB.prepare(
      "SELECT chat_title, from_name, action, old_text, new_text, created_at FROM message_logs ORDER BY id DESC LIMIT 10"
    ).all();
    if (!results?.length) {
      await sendMsg(env, chatId, "📭 Записей в D1 пока нет.", undefined, msg.message_id);
      return;
    }
    const lines = results.map((r) => {
      const icon = r.action === "delete" ? "🗑" : "✏️";
      return `<blockquote>${icon} <b>${esc(r.chat_title)}</b> (${esc(r.from_name)})\n${esc((r.old_text || "").slice(0, 180))}</blockquote>`;
    });
    await sendMsg(env, chatId, `📜 <b>Последние 10 событий (D1):</b>\n${lines.join("\n")}`, undefined, msg.message_id);
    return;
  }

  // Закладки из D1 (/saved)
  if (/^\/saved(?:@\w+)?$/i.test(text)) {
    if (!(await ensureD1(env))) {
      await sendMsg(env, chatId, "ℹ️ Подключи D1-базу, чтобы просматривать историю закладок прямо в боте.", undefined, msg.message_id);
      return;
    }
    const { results } = await env.DB.prepare("SELECT tags, content, source FROM bookmarks ORDER BY id DESC LIMIT 10").all();
    if (!results?.length) {
      await sendMsg(env, chatId, "📭 Закладок пока нет. Отправь <code>.save #идея текст</code>.", undefined, msg.message_id);
      return;
    }
    const lines = results.map((r) => `<blockquote>🏷 <code>${esc(r.tags || "без тега")}</code>\n${esc(r.content.slice(0, 200))}</blockquote>`);
    await sendMsg(env, chatId, `🔖 <b>Последние закладки:</b>\n${lines.join("\n")}`, undefined, msg.message_id);
    return;
  }

  if (/^\/settings(?:@\w+)?$/i.test(text)) {
    const biz = await kvGet(env, "business_conn", null);
    await sendMsg(env, chatId, buildMainPanel(state, biz, ownerId), buildMainKb(state), msg.message_id);
    return;
  }

  if (/^\/bio(?:@\w+)?$/i.test(text)) {
    const [biz, bootTs, lastPing, lastBioErr, lastChErr] = await Promise.all([
      kvGet(env, "business_conn", null),
      ensureBootTs(env),
      kvGet(env, "last_ping", "24.000"),
      kvGet(env, "last_bio_err", ""),
      kvGet(env, "last_ch_err", ""),
    ]);
    await sendMsg(env, chatId, buildBioPanel(state, biz, { bootTs, lastPing, lastBioErr, lastChErr }), buildBioKb(state), msg.message_id);
    return;
  }

  if (/^\/(start|help)(?:@\w+)?$/i.test(text)) {
    await sendMsg(
      env,
      chatId,
      `🤖 <b>Halcyon Worker — твой комбайн на Cloudflare</b>\n\n` +
        `⚡ <b>Статус и сеть:</b>\n` +
        `• /ping (<code>.ping</code>) — карточка с баннером, пингом и аптаймом\n` +
        `• <code>.check url</code> — пинг сайта • <code>/monitor</code> — алерты падений\n\n` +
        `🛠 <b>Утилиты (работают и в чужих ЛС через Business!):</b>\n` +
        `• <code>.conv 100 usd rub</code> / <code>10 km mi</code> — конвертер\n` +
        `• <code>.tr [en/ru] текст</code> (или реплай) — переводчик\n` +
        `• <code>.stt</code> (или перешли ГС/кружочек боту) — расшифровка Whisper\n` +
        `• <code>.search запрос</code> — поисковик (Google/Wiki)\n` +
        `• <code>.save #тег</code> (реплаем или текстом) — в Notion / GitHub (Obsidian) / D1\n\n` +
        `🕵️ <b>Логгер и Авто-Био:</b>\n` +
        `• Ловит удаления и правки в ЛС (KV 3 дня + D1 <code>/logs</code>)\n` +
        `• <code>/bio</code> — авто-время в «О себе» и Канале-Био\n` +
        `• <code>/settings</code> — баннер, эмодзи, настройки`,
      { inline_keyboard: [[btn("⚙️ Открыть панель", "nav:main"), btn("⚡ Тест /ping", "act:ping")]] },
      msg.message_id
    );
  }
}

// ─────────────────────────── Колбэки ───────────────────────────

async function handleCallback(cb, env) {
  const ownerId = await getOwnerId(env);
  if (!ownerId || cb.from.id !== ownerId) {
    await answerCb(env, cb.id, "⛔ Только для владельца", true);
    return;
  }

  const chatId = cb.message?.chat?.id;
  const msgId = cb.message?.message_id;
  const data = cb.data || "";
  const state = await loadState(env);

  const showMain = async () => {
    const biz = await kvGet(env, "business_conn", null);
    await editMsg(env, chatId, msgId, buildMainPanel(state, biz, ownerId), buildMainKb(state)).catch(() => {});
  };
  const showBio = async () => {
    const [biz, bootTs, lastPing, lastBioErr, lastChErr] = await Promise.all([
      kvGet(env, "business_conn", null),
      ensureBootTs(env),
      kvGet(env, "last_ping", "24.000"),
      kvGet(env, "last_bio_err", ""),
      kvGet(env, "last_ch_err", ""),
    ]);
    await editMsg(env, chatId, msgId, buildBioPanel(state, biz, { bootTs, lastPing, lastBioErr, lastChErr }), buildBioKb(state)).catch(() => {});
  };

  if (data === "nav:main") {
    await answerCb(env, cb.id);
    await showMain();
  } else if (data === "nav:bio") {
    await answerCb(env, cb.id);
    await showBio();
  } else if (data === "nav:emoji") {
    await answerCb(env, cb.id);
    await sendMsg(env, chatId, "✨ Отправь <code>/emoji</code> с нужным Premium-эмодзи, например: <code>/emoji ⚡</code>");
  } else if (data === "act:ping") {
    await answerCb(env, cb.id, "Замеряем...");
    const [bootTs, pingMs] = await Promise.all([ensureBootTs(env), measureTgPing(env)]);
    await sendStatusCard(env, chatId, state, pingMs, fmtUptime(Date.now() - bootTs));
  } else if (data === "act:clear_banner") {
    state.banner_type = "none";
    state.banner_value = "";
    await saveState(env, state);
    await answerCb(env, cb.id, "Баннер удалён");
    await showMain();
  } else if (data === "act:sync_bio") {
    await answerCb(env, cb.id, "Обновляем...");
    await syncCronTasks(env, true);
    await showBio();
  } else if (data === "act:logs") {
    await answerCb(env, cb.id);
    await sendMsg(env, chatId, "📜 Используй команду /logs для последних удалений/правок из D1 или /saved для закладок.");
  } else if (data === "tog:preview") {
    state.preview_mode = !state.preview_mode;
    await saveState(env, state);
    await answerCb(env, cb.id, "Сохранено");
    await showMain();
  } else if (data === "tog:logger") {
    state.logger_enabled = !state.logger_enabled;
    await saveState(env, state);
    await answerCb(env, cb.id, state.logger_enabled ? "Логгер ВКЛ" : "Логгер ВЫКЛ");
    await showMain();
  } else if (data === "tog:bio") {
    state.bio_enabled = !state.bio_enabled;
    await saveState(env, state);
    await answerCb(env, cb.id, state.bio_enabled ? "Авто-Био ВКЛ" : "Авто-Био ВЫКЛ");
    if (state.bio_enabled) await syncCronTasks(env, true);
    await showBio();
  } else if (data === "tog:ch") {
    state.channel_enabled = !state.channel_enabled;
    await saveState(env, state);
    await answerCb(env, cb.id, state.channel_enabled ? "Канал-Био ВКЛ" : "Канал-Био ВЫКЛ");
    if (state.channel_enabled) await syncCronTasks(env, true);
    await showBio();
  } else if (data.startsWith("ask:")) {
    const mode = data.slice(4);
    state.awaiting = mode;
    await saveState(env, state);
    await answerCb(env, cb.id);
    const prompts = {
      banner: "🖼 Отправь фото или ссылку <code>https://...</code>",
      brand: "🏷 Введи новый заголовок (например: <code>halcyon</code>):",
      lang: "🌐 Введи язык перевода по умолчанию (например: <code>Русский</code>, <code>English</code>):",
      tz: "🌍 Введи часовой пояс (например: <code>Europe/Moscow</code>):",
      bio_tpl: "✏️ Шаблон «О себе» (до 140 символов). Теги: <code>{time} {date} {uptime} {ping} {tz}</code>",
      ch_tpl: "✏️ Шаблон Канала-Био (до 255 символов). Теги: <code>{time} {date} {uptime} {ping} {tz}</code>",
      ch_id: "📢 Перешли пост из канала или введи <code>@username</code> / <code>-100...</code>:",
    };
    await sendMsg(env, chatId, prompts[mode] || "Введи значение:");
  } else if (data.startsWith("emj:")) {
    const slot = data.slice(4);
    if (slot === "reset") {
      state.emojis = structuredClone(DEFAULT_CONFIG.emojis);
      await saveState(env, state);
      await answerCb(env, cb.id, "Сброшено!", true);
      return;
    }
    const pending = await kvGet(env, "pending_emoji", null);
    if (!pending || !state.emojis[slot]) {
      await answerCb(env, cb.id, "Сначала отправь /emoji", true);
      return;
    }
    state.emojis[slot] = pending;
    await saveState(env, state);
    await answerCb(env, cb.id, `Сохранено для ${slot}!`);
  }
}

// ─────────────────────────── Обработка Business-событий и Инлайна ───────────────────────────

async function handleBusinessMessage(msg, env) {
  const state = await loadState(env);
  await logIncomingBusinessMsg(env, msg, state);

  // Если это твоя собственная команда в ЛС с кем-то (.save, .tr, .conv, .stt, .search, .ping) —
  // выполняем её и отправляем результат только тебе в личку с ботом!
  const ownerId = await getOwnerId(env);
  if (ownerId && msg.from?.id === ownerId && /^[/.](ping|conv|c|tr|stt|search|s|wiki|check|save)\b/i.test(msg.text || "")) {
    await executeUserCommand(env, msg, state, true);
  }
}

async function handleInlineQuery(iq, env) {
  const ownerId = await getOwnerId(env);
  if (!ownerId || iq.from.id !== ownerId) {
    await tg(env, "answerInlineQuery", { inline_query_id: iq.id, results: [], cache_time: 10 });
    return;
  }
  const [state, bootTs, pingMs] = await Promise.all([loadState(env), ensureBootTs(env), measureTgPing(env)]);
  const uptimeStr = fmtUptime(Date.now() - bootTs);
  const caption =
    `<blockquote>${state.emojis.brand.fallback} ${esc(state.brand_name)}</blockquote>\n` +
    `<blockquote>${state.emojis.ping.fallback} ${esc(pingMs)} — <i>ping.</i></blockquote>\n` +
    `<blockquote>${state.emojis.uptime.fallback} ${esc(uptimeStr)} — <i>uptime.</i></blockquote>`;

  const result =
    state.banner_type === "file_id" && state.banner_value
      ? { type: "photo", id: "ping_cached", photo_file_id: state.banner_value, title: `⚡ Ping: ${pingMs} ms`, caption, parse_mode: "HTML" }
      : {
          type: "article",
          id: "ping_art",
          title: `⚡ Ping: ${pingMs} ms`,
          description: `Uptime: ${uptimeStr}`,
          input_message_content: {
            message_text: caption,
            parse_mode: "HTML",
            ...(state.banner_type === "url" && state.banner_value
              ? { link_preview_options: { is_disabled: false, url: state.banner_value, prefer_large_media: true, show_above_text: true } }
              : {}),
          },
        };

  await tg(env, "answerInlineQuery", { inline_query_id: iq.id, results: [result], cache_time: 0, is_personal: true });
}

// ─────────────────────────── Точка входа Worker ───────────────────────────

const BOT_COMMANDS = [
  { command: "ping", description: "⚡ Статус, пинг и аптайм" },
  { command: "settings", description: "⚙️ Панель управления" },
  { command: "bio", description: "🕒 Авто-время в «О себе» и Канале" },
  { command: "logs", description: "📜 Лог удалений и правок (D1)" },
  { command: "saved", description: "🔖 Закладки (D1)" },
  { command: "monitor", description: "📡 Мониторинг сайтов" },
  { command: "setbanner", description: "🖼 Картинка-баннер" },
  { command: "emoji", description: "✨ Вытащить ID Premium-эмодзи" },
  { command: "help", description: "❓ Все команды (.conv .tr .stt .save)" },
];

async function handleUpdate(update, env) {
  try {
    if (update.business_connection) {
      const bc = update.business_connection;
      const ownerId = await getOwnerId(env);
      if (!ownerId || bc.user?.id === ownerId) {
        await kvPut(env, "business_conn", {
          id: bc.id,
          is_enabled: Boolean(bc.is_enabled),
          can_change_bio: Boolean(bc.rights?.can_change_bio),
        });
        await kvPut(env, "last_bio_err", "");
      }
      return;
    }
    if (update.business_message) return await handleBusinessMessage(update.business_message, env);
    if (update.edited_business_message) return await logEditedBusinessMsg(env, update.edited_business_message, await loadState(env));
    if (update.deleted_business_messages) return await logDeletedBusinessMsgs(env, update.deleted_business_messages, await loadState(env));
    if (update.inline_query) return await handleInlineQuery(update.inline_query, env);
    if (update.callback_query) return await handleCallback(update.callback_query, env);
    if (update.message) return await handleMessage(update.message, env);
  } catch (err) {
    console.error("Update error:", err?.stack || err);
  }
}

async function handleSetup(env, url) {
  const C = cfg(env);
  if (!C.setupKey || url.searchParams.get("key") !== C.setupKey) {
    return new Response(JSON.stringify({ ok: false, error: "Invalid SETUP_KEY" }), { status: 403 });
  }
  await ensureBootTs(env);
  await ensureD1(env);
  const webhookUrl = `${url.origin}${C.webhookPath}`;
  await tg(env, "setWebhook", {
    url: webhookUrl,
    secret_token: C.webhookSecret || undefined,
    drop_pending_updates: true,
    allowed_updates: [
      "message",
      "callback_query",
      "inline_query",
      "business_connection",
      "business_message",
      "edited_business_message",
      "deleted_business_messages",
    ],
  });
  await tg(env, "setMyCommands", { commands: BOT_COMMANDS });
  const me = await tg(env, "getMe");
  return new Response(JSON.stringify({ ok: true, bot: `@${me.username}`, webhook: webhookUrl }, null, 2), {
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET") {
      if (url.pathname === "/health") return new Response("OK");
      if (url.pathname === "/setup") return handleSetup(env, url);
      return new Response("Halcyon Worker is running.\nSetup: GET /setup?key=SETUP_KEY");
    }
    if (request.method === "POST" && url.pathname === cfg(env).webhookPath) {
      const secret = cfg(env).webhookSecret;
      if (secret && request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) {
        return new Response("Forbidden", { status: 403 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      ctx.waitUntil(handleUpdate(update, env));
      return new Response("OK");
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(syncCronTasks(env, false));
  },
};