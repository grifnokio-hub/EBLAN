/**
 * Boykisser Utility Bot для Cloudflare Workers (100% Free, Bot API Webhook)
 * Модули:
 *  - Няшный /ping (.ping) с баннером Бойкиссера и цитатами <blockquote>
 *  - Авто-время в Канале-Био (setChatDescription по Cron, отдельно для каждого хозяина)
 *  - Пингчекер сайтов (.check) и мониторинг падений (/monitor)
 *  - Конвертер валют/крипты/величин (.conv)
 *  - Переводчик (.tr) и Расшифровщик ГС/кружочков (.stt или переслать ГС) — Workers AI
 *  - Поисковик (.search / .wiki)
 *  - Быстрый закладчик в Notion / GitHub (Obsidian) / D1 (.save #тег)
 *  - Логгер изменённых сообщений в группах, где есть бот (KV 3 дня + D1) (/logs)
 */

const DEFAULT_CONFIG = {
  brand_name: "eblan • boykisser",
  banner_type: "none", // "none" | "file_id" | "url"
  banner_value: "",
  preview_mode: false,
  timezone: "Europe/Moscow",
  target_lang: "Русский",
  channel_id: "",
  channel_title: "",
  channel_enabled: false,
  channel_template: "🐾 мяу~ {time} ({date}) • ⚡ {ping} ms • ⏱ {uptime}",
  logger_enabled: true,
  monitors: [],
};

const AWAITING_TTL_SECONDS = 600; // 10 минут на ввод значения
const MAX_OWNERS = 5;

const BOYKISSER_QUOTES = [
  "Любишь пинговать сервачки, да? :3",
  "Ты ведь зашёл проверить аптайм, owo?",
  "Лапки на клавиатуре, пинг на минимуме~ 🐾",
  "Мяу! Все пакеты долетели с любовью ^w^",
  "Какой милый сервер у нас тут, uwu~",
];

let d1Ready = false;
let notionSchemaCache = {};

// ─────────────────────────── Конфиг, KV и D1 ───────────────────────────

function cfg(env) {
  return {
    botToken: String(env.BOT_TOKEN || "").trim(),
    webhookSecret: String(env.WEBHOOK_SECRET || "").trim(),
    setupKey: String(env.SETUP_KEY || "").trim(),
    ownerIdEnv: String(env.OWNER_ID || "").trim(),
    prefix: String(env.STORAGE_PREFIX || "boykisser").trim() || "boykisser",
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
  if (!env.KV) return fallback;
  try {
    const raw = await env.KV.get(kName(env, key));
    return raw === null || raw === undefined ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function kvPut(env, key, value, ttl = null) {
  if (!env.KV) return;
  try {
    await env.KV.put(kName(env, key), JSON.stringify(value), ttl ? { expirationTtl: ttl } : undefined);
  } catch {}
}

async function kvDelete(env, key) {
  if (!env.KV) return;
  try {
    await env.KV.delete(kName(env, key));
  } catch {}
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
  } catch {
    return false;
  }
}

function normalizeState(raw) {
  const state = { ...raw };
  delete state.awaiting;
  state.monitors = Array.isArray(state.monitors) ? state.monitors.map((m) => ({ ...m })) : [];
  return state;
}

async function loadGlobalState(env) {
  const C = cfg(env);
  const stored = await kvGet(env, "config", {});
  return normalizeState({
    ...DEFAULT_CONFIG,
    timezone: C.defaultTz,
    target_lang: C.defaultLang,
    ...(stored && typeof stored === "object" ? stored : {}),
  });
}

async function loadUserState(env, userId) {
  const base = await loadGlobalState(env);
  if (userId == null) return base;
  const userStored = await kvGet(env, `user:${userId}`, null);
  if (!userStored || typeof userStored !== "object") return base;
  return normalizeState({
    ...base,
    ...userStored,
  });
}

async function saveUserState(env, userId, state) {
  if (userId == null) return;
  await kvPut(env, `user:${userId}`, normalizeState(state));
}

const awaitingKey = (chatId, userId) => `awaiting:${chatId}:${userId}`;

async function getAwaiting(env, chatId, userId) {
  const val = await kvGet(env, awaitingKey(chatId, userId), "");
  return typeof val === "string" ? val : "";
}

async function setAwaiting(env, chatId, userId, mode) {
  if (!mode) {
    await kvDelete(env, awaitingKey(chatId, userId));
    return;
  }
  await kvPut(env, awaitingKey(chatId, userId), mode, AWAITING_TTL_SECONDS);
}

async function clearAwaiting(env, chatId, userId) {
  await kvDelete(env, awaitingKey(chatId, userId));
}

async function getOwners(env) {
  const fromEnv = cfg(env).ownerIdEnv;
  const owners = new Set();
  if (fromEnv) {
    for (const part of String(fromEnv).split(/[,\s]+/)) {
      if (/^\d+$/.test(part)) owners.add(Number(part));
    }
  }
  const fromKv = await kvGet(env, "owner_ids", null);
  if (Array.isArray(fromKv)) {
    for (const id of fromKv) {
      if (id != null && /^\d+$/.test(String(id))) owners.add(Number(id));
    }
  } else {
    const legacy = await kvGet(env, "owner_id", null);
    if (legacy != null && /^\d+$/.test(String(legacy))) owners.add(Number(legacy));
  }
  return [...owners];
}

async function saveOwners(env, owners) {
  const unique = [...new Set(owners.map(Number).filter((id) => Number.isFinite(id) && id > 0))];
  const capped = unique.slice(0, MAX_OWNERS);
  await kvPut(env, "owner_ids", capped);
  await kvPut(env, "owner_id", capped[0] ?? null);
  return capped;
}

async function ensureBootTs(env) {
  let boot = await kvGet(env, "boot_ts", null);
  if (!boot) {
    boot = Date.now();
    await kvPut(env, "boot_ts", boot);
  }
  return Number(boot);
}

// ─────────────────────────── Утилиты ───────────────────────────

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

async function tg(env, method, payload = {}) {
  const token = cfg(env).botToken;
  if (!token) throw new Error("BOT_TOKEN не задан в Cloudflare Secrets");
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  let data = {};
  try {
    data = await resp.json();
  } catch {}
  if (!data.ok) throw new Error(`${method}: ${data.error_code ?? resp.status} ${data.description || ""}`);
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
  try {
    return await tg(env, "sendMessage", payload);
  } catch (err) {
    if (replyTo && /reply|message.*not found/i.test(err?.message || "")) {
      delete payload.reply_parameters;
      return tg(env, "sendMessage", payload);
    }
    throw err;
  }
}

async function editMsg(env, chatId, messageId, text, replyMarkup = undefined) {
  const payload = { chat_id: chatId, message_id: messageId, text, parse_mode: "HTML" };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  try {
    return await tg(env, "editMessageText", payload);
  } catch (err) {
    if (/message is not modified/i.test(err?.message || "")) return null;
    throw err;
  }
}

const answerCb = (env, id, text = undefined, alert = false) =>
  tg(env, "answerCallbackQuery", { callback_query_id: id, text, show_alert: alert });

async function sendStatusCard(env, chatId, state, pingMs, uptimeStr, replyTo = null) {
  const quote = BOYKISSER_QUOTES[Math.floor(Math.random() * BOYKISSER_QUOTES.length)];
  const caption =
    `<blockquote>🐾 <b>${esc(state.brand_name)}</b></blockquote>\n` +
    `<blockquote>⚡ <code>${esc(pingMs)}</code> — <i>ping.</i></blockquote>\n` +
    `<blockquote>⏱ <code>${esc(uptimeStr)}</code> — <i>uptime.</i></blockquote>\n` +
    `<i>${esc(quote)}</i>`;

  const hasBanner = state.banner_type !== "none" && Boolean(state.banner_value);

  if (hasBanner && state.banner_type === "url" && state.preview_mode) {
    try {
      return await sendMsg(env, chatId, caption, undefined, replyTo, {
        link_preview_options: {
          is_disabled: false,
          url: state.banner_value,
          prefer_large_media: true,
          show_above_text: true,
        },
      });
    } catch (err) {
      console.error("StatusCard URL preview fallback:", err?.message || err);
    }
  }

  if (hasBanner) {
    const photoPayload = {
      chat_id: chatId,
      photo: state.banner_value,
      caption,
      parse_mode: "HTML",
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    };
    try {
      return await tg(env, "sendPhoto", photoPayload);
    } catch (err) {
      console.error("StatusCard sendPhoto fallback:", err?.message || err);
      const fallbackText = `${caption}\n\n<i>⚠️ Баннер не отправлен (${esc((err?.message || "err").slice(0, 80))})</i>`;
      return sendMsg(env, chatId, fallbackText, undefined, replyTo);
    }
  }

  return sendMsg(env, chatId, caption, undefined, replyTo);
}

// ─────────────────────────── Конвертер (.conv) ───────────────────────────

const UNIT_GROUPS = {
  length: {
    factors: { mm: 0.001, мм: 0.001, cm: 0.01, см: 0.01, m: 1, м: 1, km: 1000, км: 1000, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344 },
  },
  weight: {
    factors: { mg: 0.001, мг: 0.001, g: 1, г: 1, kg: 1000, кг: 1000, t: 1e6, т: 1e6, oz: 28.3495231, lb: 453.59237 },
  },
  data: {
    factors: { b: 1, byte: 1, kb: 1024, кб: 1024, mb: 1024 ** 2, мб: 1024 ** 2, gb: 1024 ** 3, гб: 1024 ** 3, tb: 1024 ** 4, тб: 1024 ** 4 },
  },
};

const CURRENCY_ALIASES = {
  $: "usd", долл: "usd", доллар: "usd", "€": "eur", евро: "eur",
  "₽": "rub", руб: "rub", рубль: "rub", "₴": "uah", грн: "uah",
  "₸": "kzt", тенге: "kzt", тон: "ton", биток: "btc", эфир: "eth",
};

function convertUnits(amount, fromRaw, toRaw) {
  const from = fromRaw.toLowerCase();
  const to = (toRaw || "").toLowerCase();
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
      if (to) return `${amount} ${from} = <b>${Number((baseVal / grp.factors[to]).toFixed(6))} ${to}</b>`;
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
      "🐾 <b>Няшный конвертер валют и величин</b>\n\n" +
      "Примеры:\n• <code>.conv 100 usd rub</code>\n• <code>.conv 50 ton</code>\n• <code>.conv 10 km mi</code> / <code>36.6 c f</code>"
    );
  }
  const amount = Number(parts[0]);
  const fromUnit = CURRENCY_ALIASES[parts[1].toLowerCase()] || parts[1].toLowerCase();
  const toUnit = parts[2] ? CURRENCY_ALIASES[parts[2].toLowerCase()] || parts[2].toLowerCase() : "";

  const unitRes = convertUnits(amount, parts[1], parts[2] || "");
  if (unitRes) return `📐 <b>Посчитал для тебя, милашка~</b>\n<blockquote>${unitRes}</blockquote>`;

  let rates = null;
  try {
    const r = await fetch(`https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/${encodeURIComponent(fromUnit)}.json`);
    if (r.ok) rates = (await r.json())?.[fromUnit] || null;
  } catch {}
  if (!rates) {
    try {
      const r2 = await fetch(`https://open.er-api.com/v6/latest/${encodeURIComponent(fromUnit.toUpperCase())}`);
      if (r2.ok) {
        const d2 = await r2.json();
        if (d2?.rates) rates = Object.fromEntries(Object.entries(d2.rates).map(([k, v]) => [k.toLowerCase(), v]));
      }
    } catch {}
  }

  if (!rates) return `😿 Лапки не нашли валюту <code>${esc(parts[1])}</code>~`;
  const fmtNum = (n) => (n >= 1 ? n.toLocaleString("ru-RU", { maximumFractionDigits: 2 }) : n.toPrecision(4));
  if (toUnit) {
    if (!rates[toUnit]) return `😿 Валюта <code>${esc(parts[2])}</code> не найдена~`;
    return `💱 <b>${amount} ${fromUnit.toUpperCase()}</b> :3\n<blockquote>→ <b>${fmtNum(amount * rates[toUnit])} ${toUnit.toUpperCase()}</b></blockquote>`;
  }
  const list = ["rub", "usd", "eur", "uah", "kzt", "ton", "btc"]
    .filter((c) => c !== fromUnit && rates[c])
    .slice(0, 5)
    .map((c) => `• <b>${fmtNum(amount * rates[c])} ${c.toUpperCase()}</b>`);
  return `💱 <b>${amount} ${fromUnit.toUpperCase()}</b> :3\n<blockquote>${list.join("\n")}</blockquote>`;
}

// ─────────────────────────── Переводчик (.tr) и Поиск (.search) ───────────────────────────

async function callGemini(env, prompt, useSearch = false) {
  const keys = cfg(env).geminiKeys;
  if (!keys.length) return null;
  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2 },
    ...(useSearch ? { tools: [{ google_search: {} }] } : {}),
  };
  for (const model of ["gemini-2.5-flash", "gemini-flash-latest"]) {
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
        const links = (cand?.groundingMetadata?.groundingChunks || []).map((c) => c.web).filter((w) => w?.uri && w?.title).slice(0, 4);
        return { text, links };
      } catch {}
    }
  }
  return null;
}

const LANG_HINTS = {
  ru: "Russian", рус: "Russian", русский: "Russian",
  en: "English", англ: "English", english: "English",
  uk: "Ukrainian", укр: "Ukrainian", de: "German", нем: "German",
  fr: "French", фр: "French", es: "Spanish", исп: "Spanish",
  zh: "Chinese", кит: "Chinese", ja: "Japanese", яп: "Japanese",
};

async function translateText(env, text, targetLang) {
  const gem = await callGemini(env, `Translate into ${targetLang}. Return ONLY the translation:\n\n${text}`, false);
  if (gem?.text) return { text: gem.text, engine: "Gemini" };

  if (env.AI) {
    try {
      const res = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
        messages: [
          { role: "system", content: `Translate user text into ${targetLang}. Reply ONLY with the translation.` },
          { role: "user", content: text.slice(0, 3500) },
        ],
      });
      if (res?.response) return { text: res.response.trim(), engine: "Workers AI" };
    } catch {}
    try {
      const out = await env.AI.run("@cf/meta/m2m100-1.2b", {
        text: text.slice(0, 2000),
        source_lang: /[а-яё]/i.test(text) ? "russian" : "english",
        target_lang: targetLang.toLowerCase().startsWith("en") ? "english" : "russian",
      });
      if (out?.translated_text) return { text: out.translated_text.trim(), engine: "M2M100" };
    } catch {}
  }
  return null;
}

async function webSearch(env, query) {
  const gem = await callGemini(env, `Ответь кратко (3-5 предложений) на русском на запрос: "${query}"`, true);
  if (gem?.text) {
    const src = gem.links.length
      ? "\n\n🔗 <b>Источники:</b>\n" + gem.links.map((l) => `• <a href="${esc(l.uri)}">${esc(l.title)}</a>`).join("\n")
      : "";
    return `🔎 <b>Вот что нашёл, ня~</b> <i>${esc(query)}</i>\n<blockquote>${esc(gem.text)}</blockquote>${src}`;
  }

  for (const lang of ["ru", "en"]) {
    try {
      const sResp = await fetch(`https://${lang}.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=1&format=json`);
      const title = sResp.ok ? (await sResp.json())?.[1]?.[0] : null;
      if (title) {
        const sumResp = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`);
        const sum = sumResp.ok ? await sumResp.json() : null;
        if (sum?.extract) {
          const pageUrl = sum.content_urls?.desktop?.page || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title)}`;
          return `📚 <b>Вики (${lang.toUpperCase()}): ${esc(sum.title)}</b>\n<blockquote>${esc(sum.extract.slice(0, 900))}</blockquote>\n🔗 <a href="${esc(pageUrl)}">Читать дальше :3</a>`;
        }
      }
    } catch {}
  }

  try {
    const ddg = await fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1`);
    const d = ddg.ok ? await ddg.json() : null;
    if (d?.AbstractText) {
      return `🦆 <b>${esc(d.Heading || query)}</b>\n<blockquote>${esc(d.AbstractText.slice(0, 900))}</blockquote>` + (d.AbstractURL ? `\n🔗 <a href="${esc(d.AbstractURL)}">Источник</a>` : "");
    }
  } catch {}
  return `😿 Ушки ничего не нашли по запросу <i>${esc(query)}</i>~`;
}

// ─────────────────────────── Расшифровщик ГС (.stt) ───────────────────────────

async function transcribeTelegramAudio(env, fileId) {
  if (!env.AI) throw new Error("Не подключён [ai] в wrangler.toml");
  const fileInfo = await tg(env, "getFile", { file_id: fileId });
  if (!fileInfo?.file_path) throw new Error("Не удалось получить файл");
  if (fileInfo.file_size && fileInfo.file_size > 20 * 1024 * 1024) throw new Error("Файл больше 20 МБ");

  const dl = await fetch(`https://api.telegram.org/file/bot${cfg(env).botToken}/${fileInfo.file_path}`);
  if (!dl.ok) throw new Error(`HTTP ${dl.status}`);
  const buf = new Uint8Array(await dl.arrayBuffer());

  try {
    const res = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: uint8ToBase64(buf) });
    if (res?.text) return res.text.trim();
  } catch {}
  const res2 = await env.AI.run("@cf/openai/whisper", { audio: [...buf] });
  return (res2?.text || "").trim();
}

// ─────────────────────────── Закладчик (.save) ───────────────────────────

async function saveToNotion(env, title, bodyText, tags) {
  const C = cfg(env);
  if (!C.notionToken || !C.notionDbId) return null;
  const headers = { Authorization: `Bearer ${C.notionToken}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json" };

  let schema = notionSchemaCache[C.notionDbId];
  if (!schema) {
    const dbResp = await fetch(`https://api.notion.com/v1/databases/${C.notionDbId}`, { headers });
    if (!dbResp.ok) throw new Error(`Notion ${dbResp.status}`);
    const props = (await dbResp.json())?.properties || {};
    schema = {
      titleProp: Object.entries(props).find(([, v]) => v.type === "title")?.[0] || "Name",
      tagsProp: Object.entries(props).find(([k, v]) => v.type === "multi_select" && /tag|тег/i.test(k))?.[0] || null,
      urlProp: Object.entries(props).find(([, v]) => v.type === "url")?.[0] || null,
    };
    notionSchemaCache[C.notionDbId] = schema;
  }

  const properties = { [schema.titleProp]: { title: [{ text: { content: title.slice(0, 120) || "Заметка :3" } }] } };
  if (schema.tagsProp && tags.length) properties[schema.tagsProp] = { multi_select: tags.map((t) => ({ name: t.replace(/^#/, "").slice(0, 50) })) };
  const urlMatch = bodyText.match(/https?:\/\/\S+/i);
  if (schema.urlProp && urlMatch) properties[schema.urlProp] = { url: urlMatch[0] };

  const resp = await fetch("https://api.notion.com/v1/pages", {
    method: "POST",
    headers,
    body: JSON.stringify({
      parent: { database_id: C.notionDbId },
      properties,
      children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: bodyText.slice(0, 1900) } }] } }],
    }),
  });
  if (!resp.ok) throw new Error(`Notion ${resp.status}`);
  return (await resp.json())?.url || "Notion";
}

async function saveToGitHub(env, bodyText, tags, sourceInfo, tz) {
  const C = cfg(env);
  if (!C.ghToken || !C.ghRepo) return null;
  const { time, date } = getTimeParts(tz);
  const tagStr = tags.length ? tags.join(" ") : "#inbox";
  const headers = { Authorization: `Bearer ${C.ghToken}`, Accept: "application/vnd.github+json", "User-Agent": "Boykisser-Worker", "Content-Type": "application/json" };

  let targetPath = C.ghPath.replace(/^\/+/, "");
  let existingSha = undefined;
  let newContent = "";

  if (targetPath.endsWith("/")) {
    const stamp = `${date.split(".").reverse().join("-")}_${time.replace(":", "-")}_${Math.floor(Math.random() * 999)}`;
    targetPath = `${targetPath}${stamp}.md`;
    newContent = `---\ndate: ${date} ${time}\ntags: [${tags.map((t) => t.replace(/^#/, "")).join(", ")}]\nsource: "${sourceInfo}"\n---\n\n${bodyText}\n`;
  } else {
    const getResp = await fetch(`https://api.github.com/repos/${C.ghRepo}/contents/${targetPath}?ref=${encodeURIComponent(C.ghBranch)}`, { headers });
    let oldText = "# Inbox :3\n\n";
    if (getResp.ok) {
      const fd = await getResp.json();
      existingSha = fd.sha;
      oldText = fd.content ? base64ToUtf8(fd.content) : "";
    }
    newContent = oldText.trimEnd() + `\n\n- **${date} ${time}** ${tagStr} _(${sourceInfo})_\n  ${bodyText.replace(/\n/g, "\n  ")}\n`;
  }

  const putResp = await fetch(`https://api.github.com/repos/${C.ghRepo}/contents/${targetPath}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ message: `save: ${tagStr}`, content: utf8ToBase64(newContent), branch: C.ghBranch, sha: existingSha }),
  });
  if (!putResp.ok) throw new Error(`GitHub ${putResp.status}`);
  return (await putResp.json())?.content?.html_url || `https://github.com/${C.ghRepo}`;
}

async function handleSaveCommand(env, msg, argStr, state) {
  const reply = msg.reply_to_message;
  const tags = argStr.match(/#[A-Za-zА-Яа-яёЁ0-9_]+/g) || [];
  const noteExtra = argStr.replace(/#[A-Za-zА-Яа-яёЁ0-9_]+/g, "").trim();

  let content = noteExtra;
  let sourceInfo = msg.chat?.title || msg.chat?.first_name || "ЛС";
  if (reply) {
    const rText = reply.text || reply.caption || "[Медиа]";
    const fromName = reply.from ? [reply.from.first_name, reply.from.last_name].filter(Boolean).join(" ") : "Кто-то";
    sourceInfo = `${fromName} (${sourceInfo})`;
    content = noteExtra ? `${noteExtra}\n\n${rText}` : rText;
  }
  if (!content) return "🐾 Ответь <code>.save #тег</code> на сообщение или напиши <code>.save #идея текст</code> :3";

  const savedTo = [];
  const errors = [];
  try {
    const u = await saveToNotion(env, content.split("\n")[0], content, tags);
    if (u) savedTo.push(`<a href="${esc(u)}">Notion</a>`);
  } catch (e) { errors.push(e.message); }
  try {
    const u = await saveToGitHub(env, content, tags, sourceInfo, state.timezone);
    if (u) savedTo.push(`<a href="${esc(u)}">GitHub/Obsidian</a>`);
  } catch (e) { errors.push(e.message); }

  if (await ensureD1(env)) {
    await env.DB.prepare("INSERT INTO bookmarks (tags, content, source, target, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(tags.join(" "), content, sourceInfo, savedTo.length ? "external" : "d1", Math.floor(Date.now() / 1000))
      .run()
      .catch(() => {});
    savedTo.push("D1 (/saved)");
  }

  if (!savedTo.length && !errors.length) return "😿 Настрой Notion, GitHub или D1, чтобы сохранять вкусняшки~";
  let out = `🔖 <b>Спрятал в норку! :3</b>\n<blockquote>${esc(content.slice(0, 300))}${content.length > 300 ? "…" : ""}</blockquote>`;
  if (tags.length) out += `\n🏷 Теги: <code>${esc(tags.join(" "))}</code>`;
  if (savedTo.length) out += `\n📦 Куда: ${savedTo.join(" • ")}`;
  if (errors.length) out += `\n⚠️ Ошибки: <code>${esc(errors.join("; "))}</code>`;
  return out;
}

// ─────────────────────────── Логгер правок в группах (KV + D1) ───────────────────────────

function snapMsg(msg) {
  const txt = msg.text || msg.caption || "";
  if (!txt) return null;
  const fromName = msg.from ? [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ") : "Кто-то";
  const chatTitle = msg.chat?.title || msg.chat?.first_name || String(msg.chat?.id);
  return { text: txt, from_name: fromName, chat_title: chatTitle };
}

async function getLoggerRecipients(env) {
  const owners = await getOwners(env);
  if (!owners.length) return [];
  const active = [];
  for (const oid of owners) {
    const st = await loadUserState(env, oid);
    if (st.logger_enabled) active.push(oid);
  }
  return active;
}

async function cacheGroupMsg(env, msg) {
  if (msg.chat?.type === "private") return;
  const snap = snapMsg(msg);
  if (!snap) return;
  const recipients = await getLoggerRecipients(env);
  if (!recipients.length) return;
  await kvPut(env, `gmsg:${msg.chat.id}:${msg.message_id}`, snap, cfg(env).logTtl);
}

async function handleEditedGroupMsg(env, msg) {
  if (msg.chat?.type === "private") return;
  const recipients = await getLoggerRecipients(env);
  const newSnap = snapMsg(msg);
  if (!newSnap || !recipients.length) return;

  const key = `gmsg:${msg.chat.id}:${msg.message_id}`;
  const oldSnap = await kvGet(env, key, null);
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

  const notifyText =
    `✏️ <b>Кто-то исправил сообщение в группе~ owo</b>\n` +
    `💬 Чат: <b>${esc(newSnap.chat_title)}</b> • От: ${esc(newSnap.from_name)}\n\n` +
    `<b>Было:</b>\n<blockquote>${esc(oldSnap.text.slice(0, 1200))}</blockquote>\n` +
    `<b>Стало:</b>\n<blockquote>${esc(newSnap.text.slice(0, 1200))}</blockquote>`;
  for (const oid of recipients) {
    await sendMsg(env, oid, notifyText).catch((e) => console.error("Log notify err:", e?.message || e));
  }
}

// ─────────────────────────── Cron: Канал-Био и Монитор ───────────────────────────

async function syncCronTasks(env, force = false, onlyOwnerId = null) {
  const bootTs = await ensureBootTs(env);
  const owners = onlyOwnerId != null ? [Number(onlyOwnerId)] : await getOwners(env);
  const targets = owners.length ? owners : [null];

  let pingCache = null;
  const syncedChannels = new Set();
  const monitorResults = new Map();

  for (const oid of targets) {
    const state = oid != null ? await loadUserState(env, oid) : await loadGlobalState(env);
    const suffix = oid != null ? String(oid) : "global";

    if (state.channel_enabled && state.channel_id && !syncedChannels.has(state.channel_id)) {
      syncedChannels.add(state.channel_id);
      let pingStr = (await kvGet(env, "last_ping", "0.000")) || "0.000";
      if (/\{ping\}/i.test(state.channel_template)) {
        if (pingCache === null) {
          try {
            pingCache = await measureTgPing(env);
            await kvPut(env, "last_ping", pingCache);
          } catch {
            pingCache = pingStr;
          }
        }
        pingStr = pingCache;
      }
      const vars = { ...getTimeParts(state.timezone), uptime: fmtUptime(Date.now() - bootTs), ping: pingStr };
      const nextDesc = renderTemplate(state.channel_template, vars).slice(0, 255);
      const lastDesc = await kvGet(env, `last_ch_text:${suffix}`, "");
      if (force || nextDesc !== lastDesc) {
        try {
          await tg(env, "setChatDescription", { chat_id: state.channel_id, description: nextDesc });
          await kvPut(env, `last_ch_text:${suffix}`, nextDesc);
          await kvPut(env, `last_ch_err:${suffix}`, "");
        } catch (err) {
          if (!/not modified/i.test(err?.message || "")) {
            await kvPut(env, `last_ch_err:${suffix}`, err?.message || "err");
          }
        }
      }
    }

    if (state.monitors.length) {
      let changed = false;
      for (const mon of state.monitors) {
        let check = monitorResults.get(mon.url);
        if (!check) {
          let isDown = false;
          let info = "";
          const t0 = performance.now();
          try {
            const r = await fetch(mon.url, { redirect: "follow" });
            const ms = Math.round(performance.now() - t0);
            isDown = r.status >= 500;
            info = `HTTP ${r.status} (${ms} ms)`;
          } catch (err) {
            isDown = true;
            info = err?.message || "Timeout";
          }
          check = { isDown, info };
          monitorResults.set(mon.url, check);
        }

        if (Boolean(mon.down) !== check.isDown) {
          mon.down = check.isDown;
          changed = true;
          if (oid != null) {
            const text = check.isDown
              ? `😿 <b>Ой-ой, сайт прилёг!</b>\n<blockquote>${esc(mon.url)}\n${esc(check.info)}</blockquote>`
              : `🐾 <b>Ура, сайт снова ожил! :3</b>\n<blockquote>${esc(mon.url)}\n${esc(check.info)}</blockquote>`;
            await sendMsg(env, oid, text).catch((e) => console.error("Monitor notify err:", e?.message || e));
          }
        }
      }
      if (changed && oid != null) await saveUserState(env, oid, state);
    }
  }
}

// ─────────────────────────── Панели управления ───────────────────────────

function buildMainPanel(state, owners, currentUserId) {
  const bannerTxt = state.banner_type === "none" ? "❌ нет" : state.banner_type === "file_id" ? "🖼 Бойкиссер (фото)" : "🔗 URL";
  const ownersList = Array.isArray(owners) ? owners : [];
  const ownersTxt = ownersList.length
    ? ownersList.map((id) => (id === currentUserId ? `<code>${id}</code> (ты)` : `<code>${id}</code>`)).join(", ") + ` (${ownersList.length}/${MAX_OWNERS})`
    : "не задан";
  return (
    `🐾 <b>Панель управления Бойкиссером :3</b>\n\n` +
    `👤 Хозяева: ${ownersTxt}\n` +
    `🏷 Надпись: <b>${esc(state.brand_name)}</b> • Баннер: ${bannerTxt}\n` +
    `📢 Канал-Био: ${state.channel_id ? (state.channel_enabled ? "✅ ВКЛ" : "⏸ пауза") : "❌ не выбран"}\n` +
    `🕵️ Лог правок в группах: ${state.logger_enabled ? "✅ ВКЛ" : "❌ ВЫКЛ"}\n` +
    `📡 Сайтов на контроле: <b>${state.monitors.length}</b>`
  );
}

function buildMainKb(state) {
  return {
    inline_keyboard: [
      [btn("⚡ Мяу /ping", "act:ping"), btn("🐾 Бупнуть!", "act:boop")],
      [btn("📢 Канал-Био (авто-время)", "nav:bio"), btn("🖼 Задать баннер", "ask:banner")],
      [btn("🏷 Заголовок", "ask:brand"), btn(state.preview_mode ? "📰 URL: Превью" : "🖼 URL: Фото", "tog:preview")],
      [btn(state.logger_enabled ? "🕵️ Лог групп: ✅" : "🕵️ Лог групп: ❌", "tog:logger"), btn("🌐 Язык (.tr)", "ask:lang")],
      [btn("🗑 Убрать баннер", "act:clear_banner")],
    ],
  };
}

function buildBioPanel(state, meta) {
  const vars = { ...getTimeParts(state.timezone), uptime: fmtUptime(Date.now() - meta.bootTs), ping: meta.lastPing };
  return (
    `🕒 <b>Авто-время в Канале-Био :3</b>\n\n` +
    `🌍 Пояс: <code>${esc(state.timezone)}</code>\n` +
    `Теги: <code>{time}</code> <code>{date}</code> <code>{uptime}</code> <code>{ping}</code> <code>{tz}</code>\n\n` +
    `📢 Канал: ${state.channel_id ? `<b>${esc(state.channel_title)}</b> (<code>${esc(state.channel_id)}</code>)` : "❌ не выбран"}\n` +
    `• Статус: ${state.channel_enabled ? "✅ ВКЛ (раз в минуту)" : "❌ ВЫКЛ"}\n` +
    `• Превью:\n<code>${esc(renderTemplate(state.channel_template, vars).slice(0, 255))}</code>` +
    (meta.lastChErr ? `\n• ⚠️ <code>${esc(meta.lastChErr)}</code>` : "") +
    `\n\n<i>Добавь меня админом в свой канал (с правом менять описание канала) и перешли сюда любой пост из него~</i>`
  );
}

function buildBioKb(state) {
  return {
    inline_keyboard: [
      [btn(state.channel_enabled ? "📢 Канал-Био: ✅ ВКЛ" : "📢 Канал-Био: ❌ ВЫКЛ", "tog:ch"), btn("✏️ Шаблон", "ask:ch_tpl")],
      [btn("📢 Выбрать канал", "ask:ch_id"), btn("🌍 Часовой пояс", "ask:tz")],
      [btn("▶️ Обновить сейчас", "act:sync_bio"), btn("🔙 Назад", "nav:main")],
    ],
  };
}

// ─────────────────────────── Обработка сообщений ───────────────────────────

function isKnownCommand(text) {
  return /^[/.](start|help|ping|settings|bio|logs|saved|monitor|setbanner|id|claim|conv|c|tr|stt|search|s|wiki|check|save)\b/i.test(text);
}

async function handleAwaiting(env, msg, state, mode) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const text = String(msg.text || msg.caption || "").trim();

  if (/^(\/cancel|отмена)$/i.test(text)) {
    await clearAwaiting(env, chatId, userId);
    await sendMsg(env, chatId, "Лапки убраны, отменил~ :3", undefined, msg.message_id);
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
      await sendMsg(env, chatId, "Скинь картинку или ссылку <code>https://...</code> (или напиши <code>отмена</code>) :3", undefined, msg.message_id);
      return;
    }
    await clearAwaiting(env, chatId, userId);
    await saveUserState(env, userId, state);
    await sendMsg(env, chatId, "✅ Красота сохранена! Жми /ping ^w^", undefined, msg.message_id);
  } else if (mode === "brand") {
    state.brand_name = text.slice(0, 64) || "eblan • boykisser";
    await clearAwaiting(env, chatId, userId);
    await saveUserState(env, userId, state);
    await sendMsg(env, chatId, `✅ Заголовок обновлён: <b>${esc(state.brand_name)}</b> :3`, undefined, msg.message_id);
  } else if (mode === "lang") {
    state.target_lang = text.slice(0, 40) || "Русский";
    await clearAwaiting(env, chatId, userId);
    await saveUserState(env, userId, state);
    await sendMsg(env, chatId, `✅ Язык перевода: <b>${esc(state.target_lang)}</b>`, undefined, msg.message_id);
  } else if (mode === "tz") {
    try {
      new Intl.DateTimeFormat("ru-RU", { timeZone: text }).format(new Date());
    } catch {
      await sendMsg(env, chatId, "😿 Не знаю такой пояс. Пример: <code>Europe/Moscow</code>", undefined, msg.message_id);
      return;
    }
    state.timezone = text;
    await clearAwaiting(env, chatId, userId);
    await saveUserState(env, userId, state);
    await sendMsg(env, chatId, `✅ Часовой пояс: <code>${esc(text)}</code> :3`, undefined, msg.message_id);
  } else if (mode === "ch_tpl") {
    state.channel_template = text.slice(0, 255);
    await clearAwaiting(env, chatId, userId);
    await saveUserState(env, userId, state);
    await sendMsg(env, chatId, "✅ Шаблон Канала-Био обновлён! ~nya", undefined, msg.message_id);
  } else if (mode === "ch_id") {
    const fwdChat =
      msg.forward_origin?.type === "channel"
        ? msg.forward_origin.chat
        : msg.forward_from_chat?.type === "channel"
          ? msg.forward_from_chat
          : null;
    if (fwdChat) {
      state.channel_id = String(fwdChat.id);
      state.channel_title = fwdChat.title || state.channel_id;
    } else if (/^(@[A-Za-z0-9_]{4,}|-100\d+)$/.test(text)) {
      state.channel_id = text;
      state.channel_title = text;
    } else {
      await sendMsg(env, chatId, "Перешли пост из канала или напиши <code>@username</code> / <code>-100...</code>", undefined, msg.message_id);
      return;
    }
    await clearAwaiting(env, chatId, userId);
    await saveUserState(env, userId, state);
    await sendMsg(env, chatId, `✅ Канал привязан: <b>${esc(state.channel_title)}</b> :3`, undefined, msg.message_id);
  }
}

async function handleMessage(msg, env) {
  if (!msg.from || msg.from.is_bot) return;
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  let text = String(msg.text || msg.caption || "").trim();

  // Снимаем упоминание бота в начале сообщения: "@MyBot /ping" -> "/ping"
  text = text.replace(/^@[A-Za-z0-9_]+bot\b\s*/i, "").trim();

  await cacheGroupMsg(env, msg);

  // ── /id — публичная ──
  if (/^\/id(?:@\w+)?$/i.test(text)) {
    const fwdChat = msg.forward_origin?.type === "channel" ? msg.forward_origin.chat : msg.forward_from_chat;
    const fwd = fwdChat ? `\n📢 Channel ID: <code>${fwdChat.id}</code>` : "";
    await sendMsg(env, chatId, `🐾 Твой ID: <code>${userId}</code>\n💬 Chat ID: <code>${chatId}</code>${fwd}`, undefined, msg.message_id);
    return;
  }

  // ── /claim — привязка аккаунта (только в личке с ботом) ──
  const claim = text.match(/^\/claim(?:@\w+)?(?:\s+(\S+))?$/i);
  if (claim) {
    if (msg.chat.type !== "private") {
      await sendMsg(
        env,
        chatId,
        "🔒 Для безопасности отправь <code>/claim SETUP_KEY</code> боту в <b>личные сообщения</b>, чтобы не светить ключ в группе!",
        undefined,
        msg.message_id
      );
      return;
    }
    const secret = cfg(env).setupKey;
    if (!secret) {
      await sendMsg(env, chatId, "❌ <code>SETUP_KEY</code> не задан в Secrets Cloudflare Worker!", undefined, msg.message_id);
      return;
    }
    const provided = claim[1];
    if (!provided) {
      await sendMsg(env, chatId, "🐾 Использование: <code>/claim ТВОЙ_SETUP_KEY</code>", undefined, msg.message_id);
      return;
    }
    if (provided !== secret) {
      await sendMsg(env, chatId, "😿 Неверный <code>SETUP_KEY</code>~", undefined, msg.message_id);
      return;
    }
    let owners = await getOwners(env);
    if (owners.includes(userId)) {
      await sendMsg(
        env,
        chatId,
        `🐾 Ты уже хозяин (<code>${userId}</code>) :3\nХозяев: <b>${owners.length}/${MAX_OWNERS}</b>\nОткрой /settings`,
        undefined,
        msg.message_id
      );
      return;
    }
    if (owners.length >= MAX_OWNERS) {
      await sendMsg(env, chatId, `😿 Уже добавлено максимум ${MAX_OWNERS} хозяев~`, undefined, msg.message_id);
      return;
    }
    owners = await saveOwners(env, [...owners, userId]);
    await sendMsg(
      env,
      chatId,
      `🐾 Ура! Ты теперь хозяин (<code>${userId}</code>) :3\nХозяев: <b>${owners.length}/${MAX_OWNERS}</b>\nОткрой /settings`,
      undefined,
      msg.message_id
    );
    return;
  }

  const owners = await getOwners(env);
  const isOwnerUser = owners.includes(userId);

  // Если хозяев ещё нет — подсказываем при явной команде или в личке
  if (!owners.length) {
    if (msg.chat.type === "private" || isKnownCommand(text)) {
      await sendMsg(env, chatId, "🐾 Сначала привяжи меня в личных сообщениях: <code>/claim ТВОЙ_SETUP_KEY</code>", undefined, msg.message_id);
    }
    return;
  }

  const state = await loadUserState(env, userId);

  // ── Голосовые в личке (только хозяева) ──
  if (!text && msg.chat.type === "private" && isOwnerUser) {
    const media = msg.voice || msg.video_note || msg.audio;
    if (media?.file_id) {
      const wait = await sendMsg(env, chatId, "🐾 Слушаю ушками и расшифровываю...", undefined, msg.message_id);
      try {
        const transcript = await transcribeTelegramAudio(env, media.file_id);
        await editMsg(env, chatId, wait.message_id, transcript ? `🎙 <b>Вот что там сказали :3</b>\n<blockquote>${esc(transcript)}</blockquote>` : "🔇 Тишина какая-то~");
      } catch (err) {
        await editMsg(env, chatId, wait.message_id, `😿 Ошибка: <code>${esc(err.message)}</code>`);
      }
      return;
    }
  }

  // ── Ожидание ввода (изолировано по chatId + userId) ──
  if (isOwnerUser) {
    const awaitingMode = await getAwaiting(env, chatId, userId);
    if (awaitingMode) {
      if (!isKnownCommand(text)) {
        await handleAwaiting(env, msg, state, awaitingMode);
        return;
      }
      await clearAwaiting(env, chatId, userId);
    }
  }

  // ═══════════════ ПУБЛИЧНЫЕ КОМАНДЫ (все пользователи) ═══════════════

  if (/^[/.]ping(?:@\w+)?$/i.test(text)) {
    const [bootTs, pingMs] = await Promise.all([ensureBootTs(env), measureTgPing(env)]);
    await kvPut(env, "last_ping", pingMs);
    await sendStatusCard(env, chatId, state, pingMs, fmtUptime(Date.now() - bootTs), msg.message_id);
    return;
  }

  const convMatch = text.match(/^[/.](?:conv|c)(?:@\w+)?(?:\s+([\s\S]+))?$/i);
  if (convMatch) {
    await sendMsg(env, chatId, await handleConvert(convMatch[1] || ""), undefined, msg.message_id);
    return;
  }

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
    if (!queryText && msg.reply_to_message) queryText = msg.reply_to_message.text || msg.reply_to_message.caption || "";
    if (!queryText) {
      await sendMsg(env, chatId, "🌐 Ответь <code>.tr [en/ru]</code> на сообщение или напиши <code>.tr en Привет</code> :3", undefined, msg.message_id);
      return;
    }
    const tr = await translateText(env, queryText, targetLang);
    await sendMsg(
      env,
      chatId,
      tr ? `🌐 <b>Перевод (${esc(targetLang)})</b> <i>• ${tr.engine}</i>\n<blockquote>${esc(tr.text)}</blockquote>` : "😿 Не получилось перевести~",
      undefined,
      msg.message_id
    );
    return;
  }

  if (/^[/.]stt(?:@\w+)?$/i.test(text)) {
    const targetMsg = msg.reply_to_message || msg;
    const media = targetMsg.voice || targetMsg.video_note || targetMsg.audio;
    if (!media?.file_id) {
      await sendMsg(env, chatId, "🎙 Ответь <code>.stt</code> на ГС/кружочек или просто перешли его мне в личку :3", undefined, msg.message_id);
      return;
    }
    const wait = await sendMsg(env, chatId, "🐾 Слушаю...", undefined, msg.message_id);
    try {
      const transcript = await transcribeTelegramAudio(env, media.file_id);
      await editMsg(env, chatId, wait.message_id, transcript ? `🎙 <b>Расшифровка :3</b>\n<blockquote>${esc(transcript)}</blockquote>` : "🔇 Ничего не слышно~");
    } catch (err) {
      await editMsg(env, chatId, wait.message_id, `😿 Ошибка: <code>${esc(err.message)}</code>`);
    }
    return;
  }

  const searchMatch = text.match(/^[/.](?:search|s|wiki)(?:@\w+)?(?:\s+([\s\S]+))?$/i);
  if (searchMatch) {
    const q = (searchMatch[1] || "").trim();
    if (!q) {
      await sendMsg(env, chatId, "🔎 Напиши запрос: <code>.search бойкиссер</code> :3", undefined, msg.message_id);
      return;
    }
    const wait = await sendMsg(env, chatId, "🐾 Ищу лапками...", undefined, msg.message_id);
    await editMsg(env, chatId, wait.message_id, await webSearch(env, q));
    return;
  }

  const checkMatch = text.match(/^[/.]check(?:@\w+)?(?:\s+(\S+))?/i);
  if (checkMatch) {
    let url = (checkMatch[1] || "").trim();
    if (!url) {
      await sendMsg(env, chatId, "🌐 Укажи сайт: <code>.check google.com</code>", undefined, msg.message_id);
      return;
    }
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    const t0 = performance.now();
    try {
      const r = await fetch(url, { redirect: "follow" });
      const ms = (performance.now() - t0).toFixed(3);
      await sendMsg(env, chatId, `<blockquote>🌐 <b>${esc(url)}</b></blockquote>\n<blockquote>${r.ok ? "🟢" : "🟡"} HTTP <b>${r.status}</b></blockquote>\n<blockquote>⚡ ${ms} — <i>ping.</i></blockquote>`, undefined, msg.message_id);
    } catch (err) {
      const ms = (performance.now() - t0).toFixed(3);
      await sendMsg(env, chatId, `<blockquote>🌐 <b>${esc(url)}</b></blockquote>\n<blockquote>🔴 ${esc(err?.message || "Ошибка")}</blockquote>\n<blockquote>⚡ ${ms} — <i>err.</i></blockquote>`, undefined, msg.message_id);
    }
    return;
  }

  if (/^\/(start|help)(?:@\w+)?$/i.test(text)) {
    await sendMsg(
      env,
      chatId,
      `🐾 <b>Мяу! Я твой няшный Boykisser-бот на Cloudflare :3</b>\n\n` +
        `⚡ <b>Статус и сеть:</b>\n` +
        `• /ping (<code>.ping</code>) — карточка с баннером, пингом и аптаймом\n` +
        `• <code>.check url</code> — проверить сайт • <code>/monitor</code> — следить за сайтом\n\n` +
        `🛠 <b>Полезняшки:</b>\n` +
        `• <code>.conv 100 usd rub</code> / <code>10 km mi</code> — конвертер\n` +
        `• <code>.tr [en/ru] текст</code> (или реплай) — переводчик\n` +
        `• <code>.stt</code> или просто перешли ГС/кружочек — расшифровка\n` +
        `• <code>.search запрос</code> — поиск в инете/Вики\n` +
        `• <code>.save #тег</code> — закладка в Notion / GitHub / D1\n\n` +
        `📢 <b>Оформление и Канал-Био (для хозяев):</b>\n` +
        `• /setbanner — скинь картинку Бойкиссера для карточки\n` +
        `• /bio — авто-время в описании твоего канала\n` +
        `• /settings — личная панель настроек\n\n` +
        `<i>Для команд с точкой в группах отключи Group Privacy в @BotFather (/setprivacy → Disable)</i>`,
      { inline_keyboard: [[btn("⚙️ Панель", "nav:main"), btn("⚡ Мяу /ping", "act:ping")]] },
      msg.message_id
    );
    return;
  }

  // ═══════════════ КОМАНДЫ ТОЛЬКО ДЛЯ ХОЗЯЕВ ═══════════════
  if (!isOwnerUser) return;

  if (/^[/.]setbanner\b/i.test(text)) {
    const arg = text.replace(/^[/.]setbanner(?:@\w+)?\s*/i, "").trim();
    const photos = msg.photo || msg.reply_to_message?.photo;
    if (/^(off|clear)$/i.test(arg)) {
      state.banner_type = "none";
      state.banner_value = "";
      await saveUserState(env, userId, state);
      await sendMsg(env, chatId, "🗑 Баннер убран~", undefined, msg.message_id);
      return;
    }
    if (Array.isArray(photos) && photos.length) {
      state.banner_type = "file_id";
      state.banner_value = photos[photos.length - 1].file_id;
      await saveUserState(env, userId, state);
      await sendMsg(env, chatId, "✅ Баннер с милашкой сохранён! Проверь /ping :3", undefined, msg.message_id);
      return;
    }
    if (/^https?:\/\/\S+/i.test(arg)) {
      state.banner_type = "url";
      state.banner_value = arg;
      await saveUserState(env, userId, state);
      await sendMsg(env, chatId, "✅ Баннер (ссылка) сохранён! :3", undefined, msg.message_id);
      return;
    }
    await setAwaiting(env, chatId, userId, "banner");
    await sendMsg(env, chatId, "🖼 Отправь картинку (например, Бойкиссера!) или прямую ссылку <code>https://...</code>", undefined, msg.message_id);
    return;
  }

  const saveMatch = text.match(/^[/.]save(?:@\w+)?(?:\s+([\s\S]+))?$/i);
  if (saveMatch) {
    await sendMsg(env, chatId, await handleSaveCommand(env, msg, saveMatch[1] || "", state), undefined, msg.message_id, { disable_web_page_preview: true });
    return;
  }

  const monMatch = text.match(/^[/.]monitor(?:@\w+)?(?:\s+(.*))?$/i);
  if (monMatch) {
    const parts = (monMatch[1] || "").trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] || "list").toLowerCase();
    if (sub === "add" && parts[1]) {
      const u = /^https?:\/\//i.test(parts[1]) ? parts[1] : "https://" + parts[1];
      if (!state.monitors.some((m) => m.url === u)) {
        state.monitors.push({ url: u, down: false });
        await saveUserState(env, userId, state);
      }
      await sendMsg(env, chatId, `📡 Буду приглядывать за <code>${esc(u)}</code> :3`, undefined, msg.message_id);
    } else if ((sub === "del" || sub === "rm") && parts[1]) {
      const idx = Number(parts[1]) - 1;
      if (idx >= 0 && idx < state.monitors.length) {
        const [rm] = state.monitors.splice(idx, 1);
        await saveUserState(env, userId, state);
        await sendMsg(env, chatId, `🗑 Убрал: <code>${esc(rm.url)}</code>`, undefined, msg.message_id);
      }
    } else {
      const list = state.monitors.length ? state.monitors.map((m, i) => `${i + 1}. ${m.down ? "🔴" : "🟢"} <code>${esc(m.url)}</code>`).join("\n") : "<i>Пока пусто~</i>";
      await sendMsg(env, chatId, `📡 <b>Твой мониторинг сайтов:</b>\n${list}\n\n• <code>/monitor add site.com</code>\n• <code>/monitor del 1</code>`, undefined, msg.message_id);
    }
    return;
  }

  if (/^\/logs(?:@\w+)?$/i.test(text)) {
    if (!(await ensureD1(env))) {
      await sendMsg(env, chatId, "ℹ️ D1-база не подключена — но я всё равно буду кидать правки в группах в ЛС в реальном времени :3", undefined, msg.message_id);
      return;
    }
    const { results } = await env.DB.prepare("SELECT chat_title, from_name, old_text FROM message_logs ORDER BY id DESC LIMIT 10").all();
    const body = results?.length
      ? results.map((r) => `<blockquote>✏️ <b>${esc(r.chat_title)}</b> (${esc(r.from_name)})\n${esc((r.old_text || "").slice(0, 180))}</blockquote>`).join("\n")
      : "<i>Пока пусто~</i>";
    await sendMsg(env, chatId, `📜 <b>Последние правки (D1):</b>\n${body}`, undefined, msg.message_id);
    return;
  }

  if (/^\/saved(?:@\w+)?$/i.test(text)) {
    if (!(await ensureD1(env))) {
      await sendMsg(env, chatId, "ℹ️ Подключи D1-базу в wrangler.toml, чтобы хранить закладки прямо здесь~", undefined, msg.message_id);
      return;
    }
    const { results } = await env.DB.prepare("SELECT tags, content FROM bookmarks ORDER BY id DESC LIMIT 10").all();
    const body = results?.length
      ? results.map((r) => `<blockquote>🏷 <code>${esc(r.tags || "без тега")}</code>\n${esc(r.content.slice(0, 200))}</blockquote>`).join("\n")
      : "<i>Пока пусто~ Отправь .save #идея текст</i>";
    await sendMsg(env, chatId, `🔖 <b>Сохранённые закладки:</b>\n${body}`, undefined, msg.message_id);
    return;
  }

  if (/^\/settings(?:@\w+)?$/i.test(text)) {
    await sendMsg(env, chatId, buildMainPanel(state, owners, userId), buildMainKb(state), msg.message_id);
    return;
  }

  if (/^\/bio(?:@\w+)?$/i.test(text)) {
    const [bootTs, lastPing, lastChErr] = await Promise.all([
      ensureBootTs(env),
      kvGet(env, "last_ping", "24.000"),
      kvGet(env, `last_ch_err:${userId}`, ""),
    ]);
    await sendMsg(env, chatId, buildBioPanel(state, { bootTs, lastPing, lastChErr }), buildBioKb(state), msg.message_id);
    return;
  }
}

// ─────────────────────────── Колбэки ───────────────────────────

async function handleCallback(cb, env) {
  const owners = await getOwners(env);
  const userId = cb.from.id;
  if (!owners.length || !owners.includes(userId)) {
    await answerCb(env, cb.id, "Фыр! Это только для хозяина :3", true);
    return;
  }
  const chatId = cb.message?.chat?.id;
  const msgId = cb.message?.message_id;
  const data = cb.data || "";
  const state = await loadUserState(env, userId);

  const showMain = () => editMsg(env, chatId, msgId, buildMainPanel(state, owners, userId), buildMainKb(state));
  const showBio = async () => {
    const [bootTs, lastPing, lastChErr] = await Promise.all([
      ensureBootTs(env),
      kvGet(env, "last_ping", "24.000"),
      kvGet(env, `last_ch_err:${userId}`, ""),
    ]);
    await editMsg(env, chatId, msgId, buildBioPanel(state, { bootTs, lastPing, lastChErr }), buildBioKb(state));
  };

  if (data === "nav:main") {
    await answerCb(env, cb.id);
    await showMain();
  } else if (data === "nav:bio") {
    await answerCb(env, cb.id);
    await showBio();
  } else if (data === "act:ping") {
    await answerCb(env, cb.id, "Мяу~");
    const [bootTs, pingMs] = await Promise.all([ensureBootTs(env), measureTgPing(env)]);
    await sendStatusCard(env, chatId, state, pingMs, fmtUptime(Date.now() - bootTs));
  } else if (data === "act:boop") {
    const q = BOYKISSER_QUOTES[Math.floor(Math.random() * BOYKISSER_QUOTES.length)];
    await answerCb(env, cb.id, `🐾 *буп в носик!* ${q}`, true);
  } else if (data === "act:clear_banner") {
    state.banner_type = "none";
    state.banner_value = "";
    await saveUserState(env, userId, state);
    await answerCb(env, cb.id, "Баннер убран~");
    await showMain();
  } else if (data === "act:sync_bio") {
    await answerCb(env, cb.id, "Обновляю...");
    await syncCronTasks(env, true, userId);
    await showBio();
  } else if (data === "tog:preview") {
    state.preview_mode = !state.preview_mode;
    await saveUserState(env, userId, state);
    await answerCb(env, cb.id, "Сохранено :3");
    await showMain();
  } else if (data === "tog:logger") {
    state.logger_enabled = !state.logger_enabled;
    await saveUserState(env, userId, state);
    await answerCb(env, cb.id, state.logger_enabled ? "Лог групп ВКЛ" : "Лог групп ВЫКЛ");
    await showMain();
  } else if (data === "tog:ch") {
    state.channel_enabled = !state.channel_enabled;
    await saveUserState(env, userId, state);
    await answerCb(env, cb.id, state.channel_enabled ? "Канал-Био ВКЛ" : "Канал-Био ВЫКЛ");
    if (state.channel_enabled) await syncCronTasks(env, true, userId);
    await showBio();
  } else if (data.startsWith("ask:")) {
    const mode = data.slice(4);
    const prompts = {
      banner: "🖼 Отправь картинку Бойкиссера (или любую другую) / ссылку <code>https://...</code> :3",
      brand: "🏷 Введи новый заголовок (например: <code>eblan • boykisser</code>):",
      lang: "🌐 Введи язык перевода (например: <code>Русский</code>, <code>English</code>):",
      tz: "🌍 Введи часовой пояс (например: <code>Europe/Moscow</code>):",
      ch_tpl: "✏️ Шаблон Канала-Био (до 255 символов). Теги: <code>{time} {date} {uptime} {ping} {tz}</code>",
      ch_id: "📢 Перешли пост из канала или введи <code>@username</code> / <code>-100...</code>:",
    };
    if (!prompts[mode]) {
      await answerCb(env, cb.id, "Неизвестное действие", true);
      return;
    }
    await setAwaiting(env, chatId, userId, mode);
    await answerCb(env, cb.id);
    await sendMsg(env, chatId, prompts[mode]);
  }
}

// ─────────────────────────── Инлайн и Точка входа ───────────────────────────

async function handleInlineQuery(iq, env) {
  const owners = await getOwners(env);
  if (!owners.length || !owners.includes(iq.from.id)) {
    await tg(env, "answerInlineQuery", { inline_query_id: iq.id, results: [], cache_time: 10 });
    return;
  }
  const [state, bootTs, pingMs] = await Promise.all([loadUserState(env, iq.from.id), ensureBootTs(env), measureTgPing(env)]);
  const uptimeStr = fmtUptime(Date.now() - bootTs);
  const caption =
    `<blockquote>🐾 <b>${esc(state.brand_name)}</b></blockquote>\n` +
    `<blockquote>⚡ <code>${esc(pingMs)}</code> — <i>ping.</i></blockquote>\n` +
    `<blockquote>⏱ <code>${esc(uptimeStr)}</code> — <i>uptime.</i></blockquote>`;

  const result =
    state.banner_type === "file_id" && state.banner_value
      ? { type: "photo", id: "bk_cached", photo_file_id: state.banner_value, title: `🐾 Ping: ${pingMs} ms`, caption, parse_mode: "HTML" }
      : {
          type: "article",
          id: "bk_art",
          title: `🐾 Ping: ${pingMs} ms`,
          description: `Uptime: ${uptimeStr} :3`,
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

const BOT_COMMANDS = [
  { command: "ping", description: "🐾 Пинг и аптайм с Бойкиссером" },
  { command: "settings", description: "⚙️ Панель управления" },
  { command: "bio", description: "🕒 Авто-время в Канале-Био" },
  { command: "setbanner", description: "🖼 Поставить картинку-баннер" },
  { command: "monitor", description: "📡 Мониторинг сайтов" },
  { command: "logs", description: "📜 История правок в группах" },
  { command: "saved", description: "🔖 Сохранённые закладки" },
  { command: "help", description: "❓ Все команды (.conv .tr .stt .save)" },
];

async function handleUpdate(update, env) {
  try {
    if (update.inline_query) return await handleInlineQuery(update.inline_query, env);
    if (update.callback_query) return await handleCallback(update.callback_query, env);
    if (update.edited_message) return await handleEditedGroupMsg(env, update.edited_message);
    if (update.message) return await handleMessage(update.message, env);
  } catch (err) {
    const errText = err?.message || String(err);
    console.error("Update err:", err?.stack || err);
    if (update.callback_query?.id) {
      await answerCb(env, update.callback_query.id, `😿 Ошибка: ${errText.slice(0, 180)}`, true).catch(() => {});
    } else if (update.message?.chat?.id && (update.message.chat.type === "private" || isKnownCommand(String(update.message.text || update.message.caption || "")))) {
      await sendMsg(env, update.message.chat.id, `😿 Ошибка: <code>${esc(errText.slice(0, 300))}</code>`, undefined, update.message.message_id).catch(() => {});
    }
  }
}

async function handleSetup(env, url) {
  try {
    const C = cfg(env);
    if (!C.botToken) {
      return new Response(JSON.stringify({ ok: false, error: "BOT_TOKEN is not configured in Cloudflare Secrets" }, null, 2), {
        status: 500,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    if (!C.setupKey) {
      return new Response(JSON.stringify({ ok: false, error: "SETUP_KEY is not configured in Cloudflare Secrets" }, null, 2), {
        status: 500,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    if (url.searchParams.get("key") !== C.setupKey) {
      return new Response(JSON.stringify({ ok: false, error: "Invalid SETUP_KEY" }, null, 2), {
        status: 403,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    await ensureBootTs(env);
    const d1Ok = await ensureD1(env);
    const webhookUrl = `${url.origin}${C.webhookPath}`;

    await tg(env, "setWebhook", {
      url: webhookUrl,
      secret_token: C.webhookSecret || undefined,
      drop_pending_updates: true,
      allowed_updates: ["message", "edited_message", "callback_query", "inline_query"],
    });
    await tg(env, "setMyCommands", { commands: BOT_COMMANDS });
    const me = await tg(env, "getMe");

    return new Response(
      JSON.stringify(
        {
          ok: true,
          bot: `@${me.username}`,
          webhook: webhookUrl,
          bindings: { kv: Boolean(env.KV), ai: Boolean(env.AI), d1: d1Ok },
        },
        null,
        2
      ),
      { headers: { "content-type": "application/json; charset=utf-8" } }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2),
      { status: 500, headers: { "content-type": "application/json; charset=utf-8" } }
    );
  }
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      if (request.method === "GET") {
        if (url.pathname === "/health") return new Response("OK");
        if (url.pathname === "/setup") return await handleSetup(env, url);
        return new Response("Boykisser Worker is purring :3\nSetup: GET /setup?key=SETUP_KEY");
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
    } catch (err) {
      return new Response(`Worker error: ${err?.message || String(err)}`, { status: 500 });
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(syncCronTasks(env, false));
  },
};