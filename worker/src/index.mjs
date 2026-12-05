/**
 * Cloudflare Worker — Telegram webhook front door for TR Market Data (Phase 2).
 *
 * Commands + inline menu; /get still uses manifest fast-path and queue + Actions.
 * Durable jobs live in private index repo queue/*.json (not Render SQLite).
 */

const TG = "https://api.telegram.org";

/** Aliases aligned with downloader/symbols.py (Worker cannot import Python). */
export const SYMBOL_ALIASES = {
  US30: "USA30IDXUSD",
  USA30: "USA30IDXUSD",
  DJ30: "USA30IDXUSD",
  DJIA: "USA30IDXUSD",
  "US30.CASH": "USA30IDXUSD",
  DJI: "USA30IDXUSD",
  GOLD: "XAUUSD",
  XAUUSD: "XAUUSD",
  BTCUSD: "BTCUSD",
  EURUSD: "EURUSD",
};

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function parseAdmins(raw) {
  const set = new Set();
  for (const p of String(raw || "").split(/[,;]/)) {
    const n = parseInt(String(p).trim(), 10);
    if (!Number.isNaN(n)) set.add(n);
  }
  return set;
}

export function normalizeSymbol(sym) {
  const s = String(sym || "").trim().toUpperCase().replace(/[/. ]/g, "");
  return SYMBOL_ALIASES[s] || s;
}

export function supportedSymbolsList() {
  const canonical = new Set(Object.values(SYMBOL_ALIASES));
  const lines = [];
  for (const [alias, can] of Object.entries(SYMBOL_ALIASES)) {
    if (alias === can) lines.push(can);
    else lines.push(`${alias} → ${can}`);
  }
  for (const c of canonical) {
    if (!lines.some((l) => l === c || l.endsWith(`→ ${c}`))) lines.push(c);
  }
  return [...new Set(lines)].sort();
}

/** /get SYMBOL YYYY-MM-DD [YYYY-MM-DD] [tick|1s|both] */
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** True calendar day (rejects 2023-06-31, 2024-02-30, etc.). */
export function isValidIsoDay(s) {
  if (!ISO_DAY.test(String(s || ""))) return false;
  const [y, m, d] = String(s).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Days in month (1–12). */
export function daysInMonth(year, month) {
  const y = Number(year);
  const m = Number(month);
  if (!Number.isFinite(y) || m < 1 || m > 12) return 0;
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 0=Sun … 6=Sat (UTC). */
export function weekdayUtc(year, month, day) {
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).getUTCDay();
}

/** US cash index sessions are typically empty on Sat/Sun. */
export function isLikelyEmptySessionDay(iso) {
  if (!isValidIsoDay(iso)) return false;
  const [y, m, d] = iso.split("-").map(Number);
  const wd = weekdayUtc(y, m, d);
  return wd === 0 || wd === 6;
}

export function formatIsoDay(year, month, day) {
  const y = String(year).padStart(4, "0");
  const m = String(month).padStart(2, "0");
  const d = String(day).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function wizardYearOptions() {
  const nowY = new Date().getUTCFullYear();
  const years = [];
  for (let y = nowY; y >= 2015; y -= 1) years.push(y);
  return years;
}

const MONTH_LABELS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

export function parseGet(text) {
  const parts = String(text || "").trim().split(/\s+/);
  if (parts.length < 3) return null;
  const cmd = parts[0].split("@")[0].toLowerCase();
  if (cmd !== "/get") return null;
  const symbol = parts[1];
  // Reject "/get 2024-12-07 2024-12-14 …" (missing symbol — date was parsed as symbol).
  if (ISO_DAY.test(symbol)) {
    return {
      error: "missing_symbol",
      message:
        "Missing SYMBOL. Use:\n/get SYMBOL YYYY-MM-DD [YYYY-MM-DD] [tick|1s|both]\n\n" +
        "Example:\n/get US30 2024-12-07 2024-12-14 tick\n\n" +
        "Or use Get data → guided year / month / day menu.",
    };
  }
  const start = parts[2];
  if (!ISO_DAY.test(start)) return null;
  if (!isValidIsoDay(start)) {
    return {
      error: "bad_date",
      message:
        `Invalid start date: ${start}\n` +
        "That day does not exist on the calendar (e.g. June has only 30 days).\n" +
        "Use Get data menu (year → month → day) or a real date like 2023-06-30.",
    };
  }
  let end = start;
  let kind = "both";
  if (parts[3] && ISO_DAY.test(parts[3])) {
    end = parts[3];
    if (parts[4]) kind = parts[4].toLowerCase();
  } else if (parts[3]) {
    kind = parts[3].toLowerCase();
  }
  if (!isValidIsoDay(end)) {
    return {
      error: "bad_date",
      message:
        `Invalid end date: ${end}\n` +
        "That day does not exist on the calendar.\n" +
        "Example: use 2023-06-30, not 2023-06-31.",
    };
  }
  if (end < start) {
    return {
      error: "bad_range",
      message: `End date ${end} is before start ${start}.`,
    };
  }
  if (!["tick", "ticks", "1s", "bars", "both", "all"].includes(kind)) kind = "both";
  if (kind === "ticks") kind = "tick";
  if (kind === "bars") kind = "1s";
  if (kind === "all") kind = "both";
  return { symbol, start, end, kind };
}

/** Inline wizard keyboards (callback_data ≤ 64 bytes). Prefix w: */
export function kbWizardSymbols() {
  const aliases = ["US30", "XAUUSD", "EURUSD", "BTCUSD"];
  const row = aliases.map((a) => ({ text: a, callback_data: `w:sym:${a}` }));
  return {
    inline_keyboard: [
      row,
      [{ text: "Cancel", callback_data: "w:cancel" }],
    ],
  };
}

export function kbWizardYears(prefix, stateTail = "") {
  // prefix e.g. "w:sy:US30" or "w:ey:US30:2023-04-01"
  const years = wizardYearOptions();
  const rows = [];
  for (let i = 0; i < years.length; i += 4) {
    rows.push(
      years.slice(i, i + 4).map((y) => ({
        text: String(y),
        callback_data: `${prefix}:${y}`.slice(0, 64),
      }))
    );
  }
  rows.push([{ text: "Cancel", callback_data: "w:cancel" }]);
  return { inline_keyboard: rows };
}

export function kbWizardMonths(prefix) {
  const rows = [];
  for (let i = 0; i < 12; i += 4) {
    const row = [];
    for (let j = 0; j < 4; j++) {
      const m = i + j + 1;
      row.push({
        text: MONTH_LABELS[m - 1],
        callback_data: `${prefix}:${String(m).padStart(2, "0")}`.slice(0, 64),
      });
    }
    rows.push(row);
  }
  rows.push([{ text: "Cancel", callback_data: "w:cancel" }]);
  return { inline_keyboard: rows };
}

export function kbWizardDays(prefix, year, month) {
  const dim = daysInMonth(year, month);
  const rows = [];
  let row = [];
  for (let d = 1; d <= dim; d++) {
    const iso = formatIsoDay(year, month, d);
    const empty = isLikelyEmptySessionDay(iso);
    const label = empty ? `${d}·` : String(d); // · marks weekend (often empty for US indices)
    row.push({
      text: label,
      callback_data: `${prefix}:${String(d).padStart(2, "0")}`.slice(0, 64),
    });
    if (row.length === 7) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  rows.push([{ text: "Cancel", callback_data: "w:cancel" }]);
  return { inline_keyboard: rows };
}

export function kbWizardKind(symbol, start, end) {
  const base = `w:k:${symbol}:${start}:${end}`;
  return {
    inline_keyboard: [
      [
        { text: "Tick", callback_data: `${base}:tick`.slice(0, 64) },
        { text: "1s OHLC", callback_data: `${base}:1s`.slice(0, 64) },
        { text: "Both", callback_data: `${base}:both`.slice(0, 64) },
      ],
      [{ text: "Cancel", callback_data: "w:cancel" }],
    ],
  };
}

export function parseWizardCallback(data) {
  const raw = String(data || "");
  if (!raw.startsWith("w:")) return null;
  if (raw === "w:cancel") return { step: "cancel" };
  const parts = raw.split(":");
  // w:sym:US30
  if (parts[1] === "sym" && parts[2]) return { step: "sym", symbol: parts[2] };
  // w:sy:US30:2023
  if (parts[1] === "sy" && parts.length >= 4)
    return { step: "sy", symbol: parts[2], year: parts[3] };
  // w:sm:US30:2023:04
  if (parts[1] === "sm" && parts.length >= 5)
    return { step: "sm", symbol: parts[2], year: parts[3], month: parts[4] };
  // w:sd:US30:2023:04:01
  if (parts[1] === "sd" && parts.length >= 6)
    return {
      step: "sd",
      symbol: parts[2],
      year: parts[3],
      month: parts[4],
      day: parts[5],
    };
  // w:ey:US30:2023-04-01:2023
  if (parts[1] === "ey" && parts.length >= 5)
    return { step: "ey", symbol: parts[2], start: parts[3], year: parts[4] };
  // w:em:US30:2023-04-01:2023:06
  if (parts[1] === "em" && parts.length >= 6)
    return {
      step: "em",
      symbol: parts[2],
      start: parts[3],
      year: parts[4],
      month: parts[5],
    };
  // w:ed:US30:2023-04-01:2023:06:30
  if (parts[1] === "ed" && parts.length >= 7)
    return {
      step: "ed",
      symbol: parts[2],
      start: parts[3],
      year: parts[4],
      month: parts[5],
      day: parts[6],
    };
  // w:k:US30:2023-04-01:2023-06-30:tick
  if (parts[1] === "k" && parts.length >= 6)
    return {
      step: "k",
      symbol: parts[2],
      start: parts[3],
      end: parts[4],
      kind: parts[5],
    };
  return null;
}

export function findArtifacts(manifest, symbol, day) {
  const sym = normalizeSymbol(symbol);
  const pk = `dukascopy|${sym}|${day}`;
  const pkg = (manifest && manifest.packages && manifest.packages[pk]) || null;
  if (!pkg || !pkg.artifacts) return null;
  const out = {};
  for (const [name, art] of Object.entries(pkg.artifacts)) {
    const fid = art && (art.file_id || art.telegram_file_id);
    const st = art && art.status;
    if (fid && (!st || st === "INDEXED" || st === "UPLOADED")) out[name] = fid;
  }
  return Object.keys(out).length ? out : null;
}

export function pickArtifactsForKind(arts, kind) {
  if (!arts) return [];
  const order = [];
  const wantTick = kind === "tick" || kind === "both";
  const want1s = kind === "1s" || kind === "both";
  if (wantTick && arts["ticks.parquet"]) order.push(["ticks.parquet", arts["ticks.parquet"]]);
  if (want1s && arts["bars_1s.parquet"]) order.push(["bars_1s.parquet", arts["bars_1s.parquet"]]);
  if (arts["metadata.json"]) order.push(["metadata.json", arts["metadata.json"]]);
  return order;
}

/** Persistent keyboard under the Telegram message box (no copy-paste). */
export function replyMenuKeyboard() {
  return {
    keyboard: [
      [{ text: "📊 Status" }, { text: "📈 Symbols" }],
      [{ text: "📥 Get data" }, { text: "📋 Jobs" }],
      [{ text: "❓ Help" }, { text: "🏠 Menu" }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

/** Inline buttons (still useful on the welcome message). */
export function mainMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "Status", callback_data: "menu:status" },
        { text: "Symbols", callback_data: "menu:symbols" },
      ],
      [
        { text: "Get data", callback_data: "menu:get" },
        { text: "Jobs", callback_data: "menu:jobs" },
      ],
      [{ text: "Help", callback_data: "menu:help" }],
    ],
  };
}

/** Map reply-keyboard labels (and common variants) to command names. */
export function mapMenuText(text) {
  const t = String(text || "").trim();
  const lower = t.toLowerCase();
  // Strip leading emoji / symbols so "📥 Get data" and "Get data" both match.
  const stripped = lower.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  const table = {
    "📊 status": "/status",
    "📈 symbols": "/symbols",
    "📥 get data": "/get",
    "📋 jobs": "/jobs",
    "❓ help": "/help",
    "🏠 menu": "/start",
    status: "/status",
    symbols: "/symbols",
    "get data": "/get",
    getdata: "/get",
    jobs: "/jobs",
    help: "/help",
    menu: "/start",
    start: "/start",
  };
  if (table[lower]) return table[lower];
  if (table[t]) return table[t];
  if (table[stripped]) return table[stripped];
  if (stripped.replace(/\s+/g, "") === "getdata") return "/get";
  return null;
}

/** Shared prompt: open the guided symbol → date wizard (inline buttons). */
export function getDataWizardMessage() {
  return {
    text:
      "Get data — guided date picker\n\n" +
      "Tap a symbol, then Start year → month → day, then End year → month → day, then Tick / 1s / Both.\n\n" +
      "Only real calendar days are listed (no June 31).\n" +
      "Weekend days marked · are often empty for US indices.\n\n" +
      "You can still type:\n/get US30 2024-06-03 2024-06-07 tick",
    reply_markup: kbWizardSymbols(),
  };
}

export const BOT_COMMANDS = [
  { command: "start", description: "Open menu" },
  { command: "status", description: "Worker + queue status" },
  { command: "symbols", description: "Supported symbols" },
  { command: "get", description: "Get data: /get SYMBOL YYYY-MM-DD ..." },
  { command: "jobs", description: "Queue jobs" },
  { command: "help", description: "Command help" },
];

export async function ensureBotCommands(token) {
  if (!token) return;
  try {
    await fetch(`${TG}/bot${token}/setMyCommands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commands: BOT_COMMANDS }),
    });
  } catch {
    /* non-fatal */
  }
}

export function welcomeText() {
  return (
    "TR Market Data Bot\n\n" +
    "Historical Dukascopy tick and 1-second OHLC data.\n" +
    "Completed files are archived in a private Telegram channel so they survive server restarts.\n" +
    "The download engine runs on GitHub Actions; this Worker is the always-on Telegram front door.\n\n" +
    "Use the buttons under the message box, the / menu next to the input, or type a command."
  );
}

export function helpText() {
  return (
    "Commands:\n" +
    "/start — welcome + menu\n" +
    "/status — Worker + queue/manifest summary\n" +
    "/symbols — supported symbols and aliases\n" +
    "/get SYMBOL YYYY-MM-DD [YYYY-MM-DD] [tick|1s|both]\n" +
    "/jobs — queue requests from the durable index repo\n" +
    "/help — this message\n\n" +
    "Examples:\n" +
    "/get US30 2024-06-12\n" +
    "/get US30 2024-06-01 2024-06-07 both\n\n" +
    "Or use Get data → symbol → year → month → day (start and end).\n" +
    "Only real calendar days are listed (no June 31). Weekend days are marked ·.\n\n" +
    "Archived single days are sent immediately via Telegram file_id.\n" +
    "Date ranges are queued for GitHub Actions; when ready you get ephemeral ZIP part(s). Daily channel files remain the permanent archive."
  );
}

export function formatStatus({ workerOk, queueSummary, manifestSummary, note }) {
  const lines = [
    "Status",
    `Worker webhook: ${workerOk ? "available" : "unknown"}`,
  ];
  if (queueSummary) lines.push(queueSummary);
  if (manifestSummary) lines.push(manifestSummary);
  if (note) lines.push(note);
  return lines.join("\n");
}

export function summarizeQueue(requests) {
  if (!requests || !requests.length) return "Queue: empty or unavailable";
  const counts = {};
  for (const r of requests) {
    const st = r.status || "unknown";
    counts[st] = (counts[st] || 0) + 1;
  }
  const parts = Object.entries(counts)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return `Queue files: ${requests.length} (${parts})`;
}

export function summarizeManifest(manifest) {
  if (!manifest || !manifest.packages) return "Manifest: unavailable or empty";
  const pkgs = Object.keys(manifest.packages);
  let indexed = 0;
  for (const pk of pkgs) {
    const arts = manifest.packages[pk].artifacts || {};
    for (const art of Object.values(arts)) {
      if (art && (art.status === "INDEXED" || art.file_id || art.telegram_file_id)) indexed += 1;
    }
  }
  return `Manifest packages: ${pkgs.length}; artifacts with file_id/INDEXED: ${indexed}`;
}

export function formatJobs(requests, limit = 15) {
  if (!requests || !requests.length) return "No queue requests found.";
  const sorted = [...requests].sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
  const lines = sorted.slice(0, limit).map((r) => {
    const id = String(r.id || "?").slice(0, 8);
    const st = r.status || "?";
    const sym = r.symbol || "?";
    const range = r.start === r.end ? r.start : `${r.start}→${r.end}`;
    return `${id}… ${st} ${sym} ${range || ""}`.trim();
  });
  if (sorted.length > limit) lines.push(`…and ${sorted.length - limit} more`);
  return lines.join("\n");
}

export function parseCommand(text) {
  const raw = String(text || "").trim();
  if (!raw.startsWith("/")) return { type: "unknown", raw };
  const parts = raw.split(/\s+/);
  const cmd = parts[0].split("@")[0].toLowerCase();
  return { type: cmd, parts, raw };
}

async function tg(token, method, body) {
  const res = await fetch(`${TG}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json().catch(() => ({ ok: false }));
}

async function ghGetJson(repo, path, token, branch = "main") {
  const url = `https://api.github.com/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "tr-market-worker",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (res.status === 404) return { ok: false, missing: true };
  if (!res.ok) return { ok: false, status: res.status, text: await res.text() };
  const data = await res.json();
  const raw = atob(String(data.content || "").replace(/\n/g, ""));
  try {
    return { ok: true, json: JSON.parse(raw || "{}"), sha: data.sha };
  } catch {
    return { ok: false, status: 500, text: "invalid json" };
  }
}

async function ghListDir(repo, path, token, branch = "main") {
  const url = `https://api.github.com/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "tr-market-worker",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (res.status === 404) return { ok: true, files: [] };
  if (!res.ok) return { ok: false, status: res.status, files: [] };
  const data = await res.json();
  if (!Array.isArray(data)) return { ok: true, files: [] };
  return {
    ok: true,
    files: data.filter((d) => d && d.type === "file"),
  };
}

async function ghPutJson(repo, path, obj, sha, token, message, branch = "main") {
  const content = btoa(unescape(encodeURIComponent(JSON.stringify(obj, null, 2))));
  const body = { message, content, branch };
  if (sha) body.sha = sha;
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "tr-market-worker",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { ok: res.status === 200 || res.status === 201, status: res.status, text: await res.text() };
}

async function dispatchEngine(repo, workflowId, token, requestId) {
  const res = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/${workflowId}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "tr-market-worker",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: "main", inputs: { request_id: requestId || "" } }),
    }
  );
  return { ok: res.status === 204 || res.ok, status: res.status };
}

async function loadQueueRequests(env) {
  const repo = env.ARCHIVE_MANIFEST_REPO;
  const token = env.ARCHIVE_MANIFEST_TOKEN;
  const branch = env.ARCHIVE_MANIFEST_BRANCH || "main";
  if (!repo || !token) return { ok: false, requests: [], reason: "manifest credentials not configured" };
  const listed = await ghListDir(repo, "queue", token, branch);
  if (!listed.ok) return { ok: false, requests: [], reason: `queue list failed (${listed.status})` };
  const requests = [];
  for (const f of listed.files.slice(0, 40)) {
    const name = f.name || "";
    if (!name.endsWith(".json")) continue;
    const got = await ghGetJson(repo, `queue/${name}`, token, branch);
    if (got.ok && got.json) requests.push(got.json);
  }
  return { ok: true, requests };
}

async function loadManifest(env) {
  const repo = env.ARCHIVE_MANIFEST_REPO;
  const token = env.ARCHIVE_MANIFEST_TOKEN;
  const branch = env.ARCHIVE_MANIFEST_BRANCH || "main";
  const path = env.ARCHIVE_MANIFEST_PATH || "archive_manifest.json";
  if (!repo || !token) return { ok: false, json: null };
  return ghGetJson(repo, path, token, branch);
}

async function replyStatus(token, chatId, messageId, env, edit) {
  const q = await loadQueueRequests(env);
  const m = await loadManifest(env);
  const text = formatStatus({
    workerOk: true,
    queueSummary: q.ok ? summarizeQueue(q.requests) : `Queue: unavailable (${q.reason || "error"})`,
    manifestSummary: m.ok ? summarizeManifest(m.json) : "Manifest: unavailable",
    note:
      "Engine activity is shown only via queue file statuses in the index repo; " +
      "this does not claim a live Actions runner heartbeat.",
  });
  if (edit && messageId) {
    await tg(token, "editMessageText", { chat_id: chatId, message_id: messageId, text });
  } else {
    await tg(token, "sendMessage", { chat_id: chatId, text });
  }
}

async function replyJobs(token, chatId, messageId, env, edit) {
  const q = await loadQueueRequests(env);
  const text = q.ok ? formatJobs(q.requests) : `Jobs unavailable: ${q.reason || "error"}`;
  if (edit && messageId) {
    await tg(token, "editMessageText", { chat_id: chatId, message_id: messageId, text });
  } else {
    await tg(token, "sendMessage", { chat_id: chatId, text });
  }
}

async function handleGet(token, chatId, userId, text, env) {
  const parsed = parseGet(text);
  // Bare "/get" or incomplete args → open guided menu (not a dead usage line only).
  if (!parsed) {
    const wiz = getDataWizardMessage();
    await tg(token, "sendMessage", {
      chat_id: chatId,
      text: wiz.text,
      reply_markup: wiz.reply_markup,
    });
    return { ok: true, error: "wizard" };
  }
  if (parsed.error) {
    const wiz = getDataWizardMessage();
    await tg(token, "sendMessage", {
      chat_id: chatId,
      text: (parsed.message || "Invalid /get") + "\n\nOr use the buttons below:",
      reply_markup: wiz.reply_markup,
    });
    return { ok: true, error: parsed.error };
  }

  const repo = env.ARCHIVE_MANIFEST_REPO;
  const mtoken = env.ARCHIVE_MANIFEST_TOKEN;
  const branch = env.ARCHIVE_MANIFEST_BRANCH || "main";
  const mpath = env.ARCHIVE_MANIFEST_PATH || "archive_manifest.json";
  if (!repo || !mtoken) {
    await tg(token, "sendMessage", { chat_id: chatId, text: "Server misconfigured (manifest)." });
    return { ok: true, error: "misconfigured_manifest" };
  }

  if (parsed.start === parsed.end) {
    const man = await ghGetJson(repo, mpath, mtoken, branch);
    if (man.ok && man.json) {
      const arts = findArtifacts(man.json, parsed.symbol, parsed.start);
      const order = pickArtifactsForKind(arts, parsed.kind);
      if (order.length) {
        for (const [name, fileId] of order) {
          await tg(token, "sendDocument", {
            chat_id: chatId,
            document: fileId,
            caption: `${normalizeSymbol(parsed.symbol)} ${parsed.start} · ${name}`,
          });
        }
        return { ok: true, delivered: order.map((x) => x[0]) };
      }
    }
  }

  const id = crypto.randomUUID().replace(/-/g, "");
  const reqBody = {
    id,
    created_at: new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00"),
    requester_chat_id: chatId,
    requester_user_id: userId,
    symbol: normalizeSymbol(parsed.symbol),
    start: parsed.start,
    end: parsed.end,
    kind: parsed.kind === "tick" || parsed.kind === "1s" ? parsed.kind : "both",
    status: "queued",
    attempts: 0,
  };
  const put = await ghPutJson(
    repo,
    `queue/${id}.json`,
    reqBody,
    null,
    mtoken,
    `queue: add ${id} ${reqBody.symbol} ${reqBody.start}..${reqBody.end}`,
    branch
  );
  if (!put.ok) {
    await tg(token, "sendMessage", {
      chat_id: chatId,
      text: `Failed to enqueue (${put.status}). Try again later.`,
    });
    return { ok: true, error: "enqueue_failed", detail: put.status };
  }

  const dispatchRepo = env.ENGINE_DISPATCH_REPO || "zarifahmadafzali-ctrl/tr-market-data";
  const dtoken = env.ENGINE_DISPATCH_TOKEN || mtoken;
  const wf = env.ENGINE_WORKFLOW_ID || "engine.yml";
  const dis = await dispatchEngine(dispatchRepo, wf, dtoken, id);
  await tg(token, "sendMessage", {
    chat_id: chatId,
    text:
      `Queued ${reqBody.symbol} ${reqBody.start}..${reqBody.end}.\n` +
      `request_id=${id}\n` +
      `engine_dispatch=${dis.ok ? "ok" : "failed:" + dis.status}\n` +
      `When the job finishes, ZIP part(s) of your requested data are sent to this chat (not only the private archive channel).`,
  });
  return { ok: true, queued: id, dispatch: dis.ok };
}

async function editWizard(token, chatId, messageId, text, reply_markup) {
  await tg(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    reply_markup,
  });
}

async function handleWizard(token, chatId, messageId, data, env, userId) {
  const w = parseWizardCallback(data);
  if (!w) {
    await editWizard(token, chatId, messageId, "Unknown wizard step. Use Get data again.", mainMenuKeyboard());
    return;
  }
  if (w.step === "cancel") {
    await editWizard(
      token,
      chatId,
      messageId,
      "Cancelled. Use Get data or /get when ready.",
      mainMenuKeyboard()
    );
    return;
  }
  if (w.step === "sym") {
    await editWizard(
      token,
      chatId,
      messageId,
      `Symbol: ${w.symbol}\n\nSelect START year:`,
      kbWizardYears(`w:sy:${w.symbol}`)
    );
    return;
  }
  if (w.step === "sy") {
    await editWizard(
      token,
      chatId,
      messageId,
      `Symbol: ${w.symbol}\nStart year: ${w.year}\n\nSelect START month:`,
      kbWizardMonths(`w:sm:${w.symbol}:${w.year}`)
    );
    return;
  }
  if (w.step === "sm") {
    const y = Number(w.year);
    const m = Number(w.month);
    await editWizard(
      token,
      chatId,
      messageId,
      `Symbol: ${w.symbol}\nStart: ${w.year}-${w.month}\n\nSelect START day:\n(days marked · are weekend — often empty for US indices)`,
      kbWizardDays(`w:sd:${w.symbol}:${w.year}:${w.month}`, y, m)
    );
    return;
  }
  if (w.step === "sd") {
    const start = formatIsoDay(w.year, w.month, w.day);
    if (!isValidIsoDay(start)) {
      await editWizard(token, chatId, messageId, `Invalid start day ${start}. Pick again.`, kbWizardSymbols());
      return;
    }
    let note = "";
    if (isLikelyEmptySessionDay(start)) {
      note = "\n\nNote: start day is a weekend — often EXPECTED_EMPTY for US cash indices.";
    }
    await editWizard(
      token,
      chatId,
      messageId,
      `Symbol: ${w.symbol}\nStart: ${start}${note}\n\nSelect END year:`,
      kbWizardYears(`w:ey:${w.symbol}:${start}`)
    );
    return;
  }
  if (w.step === "ey") {
    await editWizard(
      token,
      chatId,
      messageId,
      `Symbol: ${w.symbol}\nStart: ${w.start}\nEnd year: ${w.year}\n\nSelect END month:`,
      kbWizardMonths(`w:em:${w.symbol}:${w.start}:${w.year}`)
    );
    return;
  }
  if (w.step === "em") {
    const y = Number(w.year);
    const m = Number(w.month);
    await editWizard(
      token,
      chatId,
      messageId,
      `Symbol: ${w.symbol}\nStart: ${w.start}\nEnd: ${w.year}-${w.month}\n\nSelect END day:\n(Only real calendar days are listed — no June 31.)`,
      kbWizardDays(`w:ed:${w.symbol}:${w.start}:${w.year}:${w.month}`, y, m)
    );
    return;
  }
  if (w.step === "ed") {
    const end = formatIsoDay(w.year, w.month, w.day);
    if (!isValidIsoDay(end)) {
      await editWizard(token, chatId, messageId, `Invalid end day ${end}.`, mainMenuKeyboard());
      return;
    }
    if (end < w.start) {
      await editWizard(
        token,
        chatId,
        messageId,
        `End ${end} is before start ${w.start}. Choose Get data again.`,
        mainMenuKeyboard()
      );
      return;
    }
    let note = "";
    if (isLikelyEmptySessionDay(end)) {
      note = "\nEnd day is a weekend (often empty).";
    }
    await editWizard(
      token,
      chatId,
      messageId,
      `Symbol: ${w.symbol}\nRange: ${w.start} → ${end}${note}\n\nSelect data type:`,
      kbWizardKind(w.symbol, w.start, end)
    );
    return;
  }
  if (w.step === "k") {
    let kind = (w.kind || "both").toLowerCase();
    if (!["tick", "1s", "both"].includes(kind)) kind = "both";
    if (!isValidIsoDay(w.start) || !isValidIsoDay(w.end) || w.end < w.start) {
      await editWizard(token, chatId, messageId, "Invalid range. Start Get data again.", mainMenuKeyboard());
      return;
    }
    await editWizard(
      token,
      chatId,
      messageId,
      `Submitting:\n/get ${w.symbol} ${w.start} ${w.end} ${kind}`,
      mainMenuKeyboard()
    );
    const cmd = `/get ${w.symbol} ${w.start} ${w.end} ${kind}`;
    await handleGet(token, chatId, userId, cmd, env);
    return;
  }
}

async function handleCallback(token, chatId, messageId, data, env, userId) {
  if (data === "menu:status") {
    await replyStatus(token, chatId, messageId, env, true);
    return;
  }
  if (data === "menu:symbols") {
    const text = "Supported symbols / aliases:\n" + supportedSymbolsList().join("\n");
    await tg(token, "editMessageText", { chat_id: chatId, message_id: messageId, text });
    return;
  }
  if (data === "menu:jobs") {
    await replyJobs(token, chatId, messageId, env, true);
    return;
  }
  if (data === "menu:help") {
    await tg(token, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: helpText(),
    });
    return;
  }
  if (data === "menu:get") {
    const wiz = getDataWizardMessage();
    // Prefer edit; if the original message cannot be edited, send a new message.
    const edited = await tg(token, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: wiz.text,
      reply_markup: wiz.reply_markup,
    });
    if (!edited || edited.ok === false) {
      await tg(token, "sendMessage", {
        chat_id: chatId,
        text: wiz.text,
        reply_markup: wiz.reply_markup,
      });
    }
    return;
  }
  if (String(data || "").startsWith("w:")) {
    await handleWizard(token, chatId, messageId, data, env, userId);
    return;
  }
  await tg(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: "Unknown menu action. Try /help",
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({ status: "ok", service: "tr-market-data-worker" });
    }
    if (request.method !== "POST" || url.pathname !== "/telegram") {
      return json({ error: "not found" }, 404);
    }

    const secret = env.TELEGRAM_WEBHOOK_SECRET;
    if (secret) {
      const hdr = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      if (hdr !== secret) return json({ error: "unauthorized" }, 401);
    }

    const token = env.TELEGRAM_BOT_TOKEN;
    if (!token) return json({ error: "misconfigured: TELEGRAM_BOT_TOKEN" }, 500);

    let update;
    try {
      update = await request.json();
    } catch {
      return json({ error: "bad json" }, 400);
    }

    // Inline keyboard callbacks
    if (update.callback_query) {
      const cq = update.callback_query;
      const userId = cq.from && cq.from.id;
      const chatId = cq.message && cq.message.chat && cq.message.chat.id;
      const messageId = cq.message && cq.message.message_id;
      const data = String(cq.data || "");
      const admins = parseAdmins(env.TELEGRAM_ADMIN_IDS);
      if (admins.size && userId != null && !admins.has(userId)) {
        await tg(token, "answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "Unauthorized",
          show_alert: true,
        });
        return json({ ok: true, unauthorized: true });
      }
      await tg(token, "answerCallbackQuery", { callback_query_id: cq.id });
      if (chatId != null) await handleCallback(token, chatId, messageId, data, env, userId);
      return json({ ok: true, callback: data });
    }

    const msg = update.message || update.edited_message;
    if (!msg || !msg.text) return json({ ok: true, ignored: true });

    const chatId = msg.chat && msg.chat.id;
    const userId = msg.from && msg.from.id;
    const text = String(msg.text || "").trim();
    const admins = parseAdmins(env.TELEGRAM_ADMIN_IDS);
    if (admins.size && userId != null && !admins.has(userId)) {
      await tg(token, "sendMessage", { chat_id: chatId, text: "Unauthorized." });
      return json({ ok: true, unauthorized: true });
    }

    // Reply-keyboard taps send plain text labels — map to commands
    const mapped = mapMenuText(text);
    const effectiveText = mapped && !text.startsWith("/") ? mapped : text;
    let { type: cmd } = parseCommand(effectiveText);
    if (mapped === "/get" && cmd === "unknown") {
      cmd = "/get";
    }
    // "Get data" alone is not a full /get — show usage with keyboard
    if (mapped === "/get" && !String(text).trim().toLowerCase().startsWith("/get")) {
      const wiz = getDataWizardMessage();
      await tg(token, "sendMessage", {
        chat_id: chatId,
        text: wiz.text,
        reply_markup: wiz.reply_markup,
      });
      return json({ ok: true, command: "get_prompt" });
    }

    if (cmd === "/start") {
      await ensureBotCommands(token);
      await tg(token, "sendMessage", {
        chat_id: chatId,
        text: welcomeText(),
        reply_markup: replyMenuKeyboard(),
      });
      // Second message: inline shortcuts (optional, same actions)
      await tg(token, "sendMessage", {
        chat_id: chatId,
        text: "Quick actions:",
        reply_markup: mainMenuKeyboard(),
      });
      return json({ ok: true, command: "start" });
    }

    if (cmd === "/help") {
      await tg(token, "sendMessage", {
        chat_id: chatId,
        text: helpText(),
        reply_markup: replyMenuKeyboard(),
      });
      return json({ ok: true, command: "help" });
    }

    if (cmd === "/status") {
      await replyStatus(token, chatId, null, env, false);
      return json({ ok: true, command: "status" });
    }

    if (cmd === "/symbols") {
      await tg(token, "sendMessage", {
        chat_id: chatId,
        text: "Supported symbols / aliases:\n" + supportedSymbolsList().join("\n"),
      });
      return json({ ok: true, command: "symbols" });
    }

    if (cmd === "/jobs") {
      await replyJobs(token, chatId, null, env, false);
      return json({ ok: true, command: "jobs" });
    }

    if (cmd === "/get") {
      const result = await handleGet(token, chatId, userId, text, env);
      return json(result);
    }

    await tg(token, "sendMessage", { chat_id: chatId, text: "Unknown command. Try /help" });
    return json({ ok: true, command: "unknown" });
  },
};
