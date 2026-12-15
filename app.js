"use strict";
/* AIチャットルーム PWA v4.1 — vanilla JS, IndexedDB storage, direct API calls.
   Live2D mode loads its engine from CDN; the model itself is imported by
   the user from a ZIP and stored only in IndexedDB on this device. */

/* Standalone height fix: with black-translucent, iOS shrinks the layout
   viewport by the status-bar height and a white band appears at the
   bottom. Pin the app height to the physical screen height instead. */
(function fixStandaloneHeight() {
  const standalone = window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
  if (!standalone) return;
  document.documentElement.classList.add("standalone");
  const apply = () => {
    const vv = window.visualViewport;
    let h;
    if (vv && vv.height < window.innerHeight - 80) {
      h = vv.height; // keyboard open: fit above it (it covers the band)
    } else {
      const longEdge = Math.max(window.screen.width, window.screen.height);
      const shortEdge = Math.min(window.screen.width, window.screen.height);
      const portrait = window.innerHeight >= window.innerWidth;
      h = Math.max(window.innerHeight, portrait ? longEdge : shortEdge);
    }
    document.documentElement.style.setProperty("--app-h", Math.round(h) + "px");
  };
  apply();
  window.addEventListener("resize", apply);
  window.addEventListener("orientationchange", () => setTimeout(apply, 100));
  if (window.visualViewport) window.visualViewport.addEventListener("resize", apply);
})();
/* Page zoom lock (the 2D adjust pinch uses pointer events and keeps
   working; this only stops Safari's own pinch/double-tap zoom). */
document.addEventListener("gesturestart", e => e.preventDefault());
document.addEventListener("gesturechange", e => e.preventDefault());

/* ================= IndexedDB ================= */
const DB_NAME = "ai-chat-room-pwa";
const DB_VERSION = 2;
let dbPromise = null;
function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
      if (!db.objectStoreNames.contains("conversations")) db.createObjectStore("conversations", { keyPath: "id" });
      if (!db.objectStoreNames.contains("presets")) db.createObjectStore("presets", { keyPath: "id" });
      if (!db.objectStoreNames.contains("images")) db.createObjectStore("images", { keyPath: "id" });
      if (!db.objectStoreNames.contains("live2d")) db.createObjectStore("live2d", { keyPath: "name" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
function idb(store, mode, fn) {
  return openDb().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const os = tx.objectStore(store);
    const req = fn(os);
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    if (req) { req.onsuccess = () => {}; req.onerror = () => reject(req.error); }
  }));
}
const kvGet = k => idb("kv", "readonly", os => os.get(k));
const kvSet = (k, v) => idb("kv", "readwrite", os => os.put(v, k));
const storeGet = (s, k) => idb(s, "readonly", os => os.get(k));
const storePut = (s, v) => idb(s, "readwrite", os => os.put(v));
const storeDel = (s, k) => idb(s, "readwrite", os => os.delete(k));
const storeAll = s => idb(s, "readonly", os => os.getAll());

function uid(prefix) {
  const rand = (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : Math.random().toString(36).slice(2)).slice(0, 12);
  return prefix + "-" + Date.now().toString(36) + "-" + rand;
}

/* ================= Constants (mirroring the original app) ================= */
const SERVICES = {
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", defaultModel: "openrouter/free", label: "OpenRouter" },
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", defaultModel: "gemini-2.0-flash", label: "Gemini" },
};
const FETCH_TIMEOUT_MS = 30000;
const LIBRARY_LIMIT = 24;
const IMG_MAX_EDGE = { background: 1600, character: 1440 };
const IMG_TARGET_MAX_BYTES = 3400000;

/* Emotion tags (same eleven as the Space version). Legacy tags are
   stripped from the text and mapped onto the current set. */
const EMOTION_TAGS = ["neutral","happy","shy","love","excited","surprised","confused","angry","sad","smug","gloomy"];
const LEGACY_TAG_MAP = {
  smile: "happy", surprise: "surprised", smirk: "smug", tongue: "smug",
  playful: "smug", exasperated: "neutral", eyeroll: "neutral",
  greedy: "neutral", money: "neutral",
};
const ALL_TAGS = EMOTION_TAGS.concat(Object.keys(LEGACY_TAG_MAP));
const KNOWN_TAG_RE = new RegExp("\\[(?:" + ALL_TAGS.join("|") + ")\\]", "g");
const LEADING_TAG_RE = new RegExp("^\\s*\\[(" + ALL_TAGS.join("|") + ")\\]\\s*");
const EMOTION_INSTRUCTION =
  "返信の冒頭に、感情を表すタグを1つだけ付けてください。タグは次の11種から選び、" +
  "[happy] のように半角の角括弧で書いてください: " +
  "neutral（通常）/ happy（嬉しい）/ shy（照れ）/ love（愛情）/ excited（興奮・元気）/ " +
  "surprised（驚き）/ confused（困惑）/ angry（怒り）/ sad（悲しい）/ smug（得意・からかい）/ gloomy（陰鬱）。" +
  "タグは冒頭の1つだけにし、本文の中には書かないでください。";
function parseEmotionTag(raw) {
  const m = LEADING_TAG_RE.exec(String(raw || ""));
  if (!m) return "neutral";
  return LEGACY_TAG_MAP[m[1]] || m[1];
}
function stripEmotionTags(raw) {
  let text = String(raw || "");
  text = text.replace(LEADING_TAG_RE, "");
  text = text.replace(KNOWN_TAG_RE, "");
  text = text.replace(/[ \t]{2,}/g, " ").trim();
  return text || "……";
}

function isFreeModel(id) { return id === "openrouter/free" || (typeof id === "string" && id.endsWith(":free")); }

/* ================= State ================= */
const DEFAULT_SETTINGS = {
  activeService: "openrouter",
  characterName: "",
  systemPrompt: "",
  openingLine: "",
  autoSave: true,
  historyLimit: 20,
  backgroundId: null,
  charImageId: null,
  pseudoStreaming: true,
  showQuota: true,
  temperature: 1.0,
  maxTokens: null,
  displayMode: "2d", // "2d" | "live2d"
};
const DEFAULT_PROFILES = {
  openrouter: { apiKey: "", model: SERVICES.openrouter.defaultModel },
  gemini: { apiKey: "", model: SERVICES.gemini.defaultModel },
};
let settings = { ...DEFAULT_SETTINGS };
let profiles = JSON.parse(JSON.stringify(DEFAULT_PROFILES));
let images = [];            // image records (blob kept in IDB; object URLs cached)
const imageUrls = new Map(); // id -> object URL
let currentConv = null;      // {id|null, title, model, messages:[{id,role,content,createdAt}]}
let sending = false;
let streamTimer = null;

async function loadState() {
  const s = await kvGet("settings");
  if (s) settings = { ...DEFAULT_SETTINGS, ...s };
  const p = await kvGet("profiles");
  if (p) {
    for (const svc of Object.keys(DEFAULT_PROFILES)) {
      profiles[svc] = { ...DEFAULT_PROFILES[svc], ...(p[svc] || {}) };
    }
  }
  images = (await storeAll("images")) || [];
  images.sort((a, b) => a.createdAt - b.createdAt);
}
const saveSettings = () => kvSet("settings", settings);
const saveProfiles = () => kvSet("profiles", profiles);

function imageById(id) { return images.find(i => i.id === id) || null; }
function imageUrl(img) {
  if (!img) return null;
  if (!imageUrls.has(img.id)) imageUrls.set(img.id, URL.createObjectURL(img.blob));
  return imageUrls.get(img.id);
}

/* ================= Safe Markdown renderer =================
   Escape everything first, then apply a small Markdown subset on the
   escaped text. Raw HTML from the model can never become markup. */
function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function mdInline(escaped) {
  let t = escaped;
  t = t.replace(/`([^`\n]+)`/g, (m, c) => "<code>" + c + "</code>");
  t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  t = t.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return t;
}
function renderMarkdown(src) {
  const esc = escapeHtml(src);
  const lines = esc.split("\n");
  let html = "", inCode = false, codeBuf = [], listType = null, para = [];
  const flushPara = () => { if (para.length) { html += "<p>" + para.map(mdInline).join("<br>") + "</p>"; para = []; } };
  const flushList = () => { if (listType) { html += "</" + listType + ">"; listType = null; } };
  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      if (inCode) { html += "<pre><code>" + codeBuf.join("\n") + "</code></pre>"; codeBuf = []; inCode = false; }
      else { flushPara(); flushList(); inCode = true; }
      continue;
    }
    if (inCode) { codeBuf.push(line); continue; }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) { flushPara(); flushList(); const lv = Math.min(h[1].length + 1, 4); html += "<h" + lv + ">" + mdInline(h[2]) + "</h" + lv + ">"; continue; }
    if (/^&gt;\s?/.test(line)) { flushPara(); flushList(); html += "<blockquote>" + mdInline(line.replace(/^&gt;\s?/, "")) + "</blockquote>"; continue; }
    const ul = /^[-*・]\s+(.*)$/.exec(line);
    const ol = /^\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      flushPara();
      const want = ul ? "ul" : "ol";
      if (listType !== want) { flushList(); html += "<" + want + ">"; listType = want; }
      html += "<li>" + mdInline((ul || ol)[1]) + "</li>";
      continue;
    }
    if (line.trim() === "") { flushPara(); flushList(); continue; }
    para.push(line);
  }
  if (inCode) html += "<pre><code>" + codeBuf.join("\n") + "</code></pre>";
  flushPara(); flushList();
  return html || "<p></p>";
}

/* ================= Image import (mirrors imageImport.ts) ================= */
function canvasToBlob(canvas, type, quality) {
  return new Promise(res => canvas.toBlob(res, type, quality));
}
async function decodeImage(file) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    return { draw: (ctx, w, h) => ctx.drawImage(bmp, 0, 0, w, h), width: bmp.width, height: bmp.height, close: () => bmp.close() };
  } catch (e) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
      return { draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h), width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
    } catch (err) { URL.revokeObjectURL(url); throw err; }
  }
}
async function compressImageFile(file, kind) {
  if (!file.type || !file.type.startsWith("image/")) throw new Error("画像ファイルを選んでください。");
  let decoded = null;
  try { decoded = await decodeImage(file); } catch (e) { decoded = null; }
  if (!decoded || decoded.width <= 0 || decoded.height <= 0) throw new Error("その画像は読み込めませんでした。別の画像で試してください。");
  try {
    const maxEdge = IMG_MAX_EDGE[kind];
    let scale = Math.min(1, maxEdge / Math.max(decoded.width, decoded.height));
    for (let attempt = 0; attempt < 3; attempt++) {
      const w = Math.max(1, Math.round(decoded.width * scale));
      const h = Math.max(1, Math.round(decoded.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("画像の変換に失敗しました。");
      if (kind === "background") { ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, h); }
      decoded.draw(ctx, w, h);
      let blob = await canvasToBlob(canvas, "image/webp", 0.85);
      if (!blob || blob.type !== "image/webp") {
        blob = kind === "background" ? await canvasToBlob(canvas, "image/jpeg", 0.87) : await canvasToBlob(canvas, "image/png");
      }
      if (!blob) throw new Error("画像の変換に失敗しました。");
      if (blob.size <= IMG_TARGET_MAX_BYTES || attempt === 2) return { blob, width: w, height: h };
      scale *= 0.7;
    }
    throw new Error("画像の変換に失敗しました。");
  } finally { decoded.close(); }
}

/* ================= DOM helpers ================= */
const $ = id => document.getElementById(id);
const messagesEl = $("messages"), inputEl = $("input"), statusEl = $("statusLine");

function setStatus(text) {
  if (text) { statusEl.textContent = text; statusEl.hidden = false; }
  else { statusEl.textContent = ""; statusEl.hidden = true; }
}
function scrollToBottom() { requestAnimationFrame(() => { messagesEl.scrollTop = messagesEl.scrollHeight; }); }
/* Anchor the view at the top of a message row (used for AI replies, so the
   reader starts at the beginning of the reply instead of being dropped at
   the very bottom and having to scroll back up). */
function scrollToRowTop(row) {
  requestAnimationFrame(() => {
    if (!row || !row.isConnected) return;
    const delta = row.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top;
    messagesEl.scrollTop += delta - 10;
  });
}

/* ================= Stage rendering ================= */
function applyCharTransform(img) {
  const wrap = $("charWrap");
  if (!img) { wrap.hidden = true; return; }
  const s = img.scale || 1, ox = img.offsetX || 0, oy = img.offsetY || 0;
  wrap.style.transform = "translate(" + ox + "px," + oy + "px) scale(" + s + ")";
  wrap.hidden = false;
}
function renderStage() {
  const bg = imageById(settings.backgroundId);
  const bgImg = $("bgImg");
  if (bg) { bgImg.src = imageUrl(bg); bgImg.hidden = false; } else { bgImg.hidden = true; bgImg.removeAttribute("src"); }
  const live2d = settings.displayMode === "live2d";
  $("live2dHost").hidden = !live2d;
  const ch = imageById(settings.charImageId);
  const charImg = $("charImg");
  if (!live2d && ch) { charImg.src = imageUrl(ch); applyCharTransform(ch); }
  else { $("charWrap").hidden = true; if (!ch) charImg.removeAttribute("src"); }
  $("displayModeLabel").textContent = live2d ? "Live2D" : "2D";
}
function fadeChar() {
  if (settings.displayMode === "live2d") return;
  const wrap = $("charWrap");
  if (wrap.hidden) return;
  wrap.classList.remove("fade"); void wrap.offsetWidth; wrap.classList.add("fade");
}

/* ================= Conversations ================= */
function newConversationObject() {
  const msgs = [];
  const opening = (settings.openingLine || "").trim();
  if (opening) msgs.push({ id: uid("m"), role: "assistant", content: opening, createdAt: Date.now() });
  return { id: null, title: "新しいチャット", model: profiles[settings.activeService].model, messages: msgs, updatedAt: Date.now() };
}
function makeTitle(first) {
  const flat = String(first).replace(/\s+/g, " ").trim();
  return flat.length > 30 ? flat.slice(0, 30) + "…" : (flat || "新しいチャット");
}
async function persistConversation() {
  if (!currentConv) return;
  if (!currentConv.id && !settings.autoSave) return; // ephemeral until auto-save is on
  if (!currentConv.id) currentConv.id = uid("conv");
  currentConv.updatedAt = Date.now();
  await storePut("conversations", JSON.parse(JSON.stringify(currentConv)));
}
async function listConversations() {
  const all = (await storeAll("conversations")) || [];
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}
function startNewChat() {
  stopStreaming();
  l2dResetExpression();
  currentConv = newConversationObject();
  renderMessages();
  renderHistory();
}

/* ================= Message rendering + pseudo streaming ================= */
function bubbleEl(msg) {
  const row = document.createElement("div");
  row.className = "msg-row " + msg.role;
  const b = document.createElement("div");
  b.className = "bubble";
  b.dataset.msgId = msg.id;
  b.innerHTML = renderMarkdown(msg.content);
  row.appendChild(b);
  attachLongPress(b, msg);
  return row;
}
function renderMessages() {
  stopStreaming();
  messagesEl.innerHTML = "";
  if (!currentConv) return;
  for (const m of currentConv.messages) messagesEl.appendChild(bubbleEl(m));
  scrollToBottom();
}
function stopStreaming() {
  if (streamTimer) { clearInterval(streamTimer); streamTimer = null; }
  l2dReplyDone();
  document.querySelectorAll(".bubble.streaming").forEach(b => {
    b.innerHTML = renderMarkdown(b.dataset.fullText || b.textContent || "");
    b.classList.remove("streaming");
  });
}
/* Typewriter reveal of an assistant bubble; tapping the bubble shows all. */
function streamInto(bubble, fullText, onDone) {
  const anchor = () => scrollToRowTop(bubble.closest(".msg-row"));
  if (!settings.pseudoStreaming) { bubble.innerHTML = renderMarkdown(fullText); anchor(); if (onDone) onDone(); return; }
  bubble.classList.add("streaming");
  bubble.dataset.fullText = fullText;
  let shown = 0;
  const step = Math.max(1, Math.round(fullText.length / 120));
  bubble.textContent = "";
  streamTimer = setInterval(() => {
    shown = Math.min(fullText.length, shown + step);
    bubble.textContent = fullText.slice(0, shown);
    anchor();
    if (shown >= fullText.length) {
      clearInterval(streamTimer); streamTimer = null;
      bubble.classList.remove("streaming");
      bubble.innerHTML = renderMarkdown(fullText);
      anchor();
      if (onDone) onDone();
    }
  }, 16);
  bubble.addEventListener("pointerdown", function tap() {
    if (!bubble.classList.contains("streaming")) return;
    clearInterval(streamTimer); streamTimer = null;
    bubble.classList.remove("streaming");
    bubble.innerHTML = renderMarkdown(fullText);
    anchor();
    if (onDone) onDone();
  });
}

/* ================= API calls (browser -> provider, direct) ================= */
function providerErrorMessage(body, status) {
  const root = Array.isArray(body) ? body[0] : body;
  const msg = root && root.error && typeof root.error.message === "string" ? root.error.message : null;
  return msg || ("HTTP " + status);
}
async function providerFetch(service, path, init) {
  const profile = profiles[service];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(SERVICES[service].baseUrl + path, {
      ...(init || {}),
      headers: { "Authorization": "Bearer " + profile.apiKey, "Content-Type": "application/json", ...((init && init.headers) || {}) },
      signal: ctrl.signal,
    });
  } finally { clearTimeout(timer); }
}
function assertModelAllowed(service, model) {
  if (service === "openrouter" && !isFreeModel(model)) {
    throw new Error("無料モデルだけが使えます（openrouter/free、または末尾が :free のモデル）。有料モデルは送信前に止めています。");
  }
}
async function requestChatCompletion(service, model, turns) {
  const payload = { model, messages: turns, temperature: settings.temperature };
  if (settings.maxTokens !== null && settings.maxTokens !== undefined) payload.max_tokens = settings.maxTokens;
  if (service === "openrouter") payload.provider = { data_collection: "deny" };
  let res;
  try {
    res = await providerFetch(service, "/chat/completions", { method: "POST", body: JSON.stringify(payload) });
  } catch (e) {
    throw new Error(SERVICES[service].label + "へ接続できませんでした。ネットワークを確認して、もう一度試してください。");
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = providerErrorMessage(body, res.status);
    if (res.status === 401 || (service === "gemini" && res.status === 400 && /api key/i.test(detail))) {
      throw new Error("キーが無効です（" + res.status + "）。設定からキーを入れ直してください。詳細: " + detail);
    }
    if (res.status === 429) {
      throw new Error(service === "gemini"
        ? "利用上限に達しました（429）。Geminiの無料枠の上限に達した可能性があります。時間をおくか、設定からOpenRouterに切り替えてください。詳細: " + detail
        : "利用上限に達しました（429）。無料枠は1日50回までです。時間をおいて試してください。詳細: " + detail);
    }
    if (res.status === 404) throw new Error("そのモデルは今使えません（404）。設定で別のモデルを選んでください。詳細: " + detail);
    throw new Error("送信に失敗しました。詳細: " + detail);
  }
  const first = body && Array.isArray(body.choices) ? body.choices[0] : null;
  const reply = first && first.message && typeof first.message.content === "string" ? first.message.content : null;
  if (!reply) throw new Error("返信が空でした。モデルを変えるか、もう一度送ってみてください。");
  return reply;
}

/* Build the outgoing turns: system prompt + last N round trips + new message. */
function buildTurns(newUserText) {
  const turns = [];
  const sys = (settings.systemPrompt || "").trim();
  turns.push({ role: "system", content: sys ? sys + "\n\n" + EMOTION_INSTRUCTION : EMOTION_INSTRUCTION });
  const limit = Math.max(0, settings.historyLimit | 0);
  const hist = currentConv.messages.filter(m => m.role === "user" || m.role === "assistant");
  const trimmed = limit > 0 ? hist.slice(-(limit * 2)) : [];
  for (const m of trimmed) turns.push({ role: m.role, content: m.content });
  turns.push({ role: "user", content: newUserText });
  return turns;
}

async function doSend(userText, opts) {
  opts = opts || {};
  const service = settings.activeService;
  const profile = profiles[service];
  if (!profile.apiKey) { alert("先に" + SERVICES[service].label + "のAPIキーを設定で保存してください。"); openSettingsScreen(); return; }
  const model = profile.model || SERVICES[service].defaultModel;
  try { assertModelAllowed(service, model); } catch (e) { alert(e.message); return; }
  if (sending) return;
  const turns = buildTurns(userText); // before appending, so history has no duplicate
  sending = true; $("sendBtn").disabled = true;
  if (!opts.skipUserAppend) {
    const um = { id: uid("m"), role: "user", content: userText, createdAt: Date.now() };
    currentConv.messages.push(um);
    if (currentConv.messages.filter(m => m.role === "user").length === 1) currentConv.title = makeTitle(userText);
    messagesEl.appendChild(bubbleEl(um));
    scrollToBottom();
  }
  setStatus("送信中…");
  l2dThinking();
  try {
    const raw = await requestChatCompletion(service, model, turns);
    const emotion = parseEmotionTag(raw);
    const reply = stripEmotionTags(raw);
    const am = { id: uid("m"), role: "assistant", content: reply, createdAt: Date.now() };
    currentConv.messages.push(am);
    const row = bubbleEl(am);
    messagesEl.appendChild(row);
    l2dReply(emotion, reply);
    streamInto(row.querySelector(".bubble"), reply, () => l2dReplyDone());
    fadeChar();
    setStatus("");
    await persistConversation();
    renderHistory();
  } catch (e) {
    setStatus("");
    l2dError();
    alert(e.message || "送信に失敗しました。");
  } finally {
    sending = false; $("sendBtn").disabled = false;
  }
}

/* ================= Long-press message menu ================= */
let sheetMsg = null;
function attachLongPress(bubble, msg) {
  let timer = null, startX = 0, startY = 0;
  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  bubble.addEventListener("pointerdown", e => {
    startX = e.clientX; startY = e.clientY;
    timer = setTimeout(() => { timer = null; openSheet(msg); }, 500);
  });
  bubble.addEventListener("pointermove", e => {
    if (Math.abs(e.clientX - startX) > 10 || Math.abs(e.clientY - startY) > 10) cancel();
  });
  bubble.addEventListener("pointerup", cancel);
  bubble.addEventListener("pointercancel", cancel);
  bubble.addEventListener("contextmenu", e => { e.preventDefault(); openSheet(msg); });
}
function openSheet(msg) {
  sheetMsg = msg;
  $("sheetEdit").style.display = msg.role === "user" ? "" : "none";
  $("sheetRegen").style.display = msg.role === "assistant" ? "" : "none";
  $("sheetBackdrop").hidden = false;
  $("actionSheet").hidden = false;
}
function closeSheet() { $("sheetBackdrop").hidden = true; $("actionSheet").hidden = true; sheetMsg = null; }
$("sheetBackdrop").addEventListener("click", closeSheet);
$("actionSheet").addEventListener("click", async e => {
  const act = e.target && e.target.dataset ? e.target.dataset.act : null;
  const msg = sheetMsg;
  closeSheet();
  if (!act || act === "cancel" || !msg || !currentConv) return;
  const idx = currentConv.messages.findIndex(m => m.id === msg.id);
  if (idx < 0) return;
  if (act === "delete") {
    currentConv.messages.splice(idx, 1);
    renderMessages(); await persistConversation(); renderHistory();
  } else if (act === "edit") {
    // Load the text back into the input and drop it (and everything after).
    inputEl.value = msg.content;
    currentConv.messages.splice(idx);
    renderMessages(); await persistConversation(); renderHistory();
    inputEl.focus();
  } else if (act === "regen") {
    // Remove this assistant reply and re-ask the preceding user message.
    let userIdx = -1;
    for (let i = idx - 1; i >= 0; i--) if (currentConv.messages[i].role === "user") { userIdx = i; break; }
    if (userIdx < 0) return;
    const userText = currentConv.messages[userIdx].content;
    currentConv.messages.splice(idx);
    // Drop the user message too; buildTurns reads history before re-append.
    currentConv.messages.splice(userIdx, 1);
    renderMessages();
    doSend(userText);
  }
});

/* ================= Small modal ================= */
let modalResolve = null;
function showModal(title, inputValue) {
  return new Promise(resolve => {
    modalResolve = resolve;
    $("modalTitle").textContent = title;
    const inp = $("modalInput");
    if (inputValue === null) { inp.hidden = true; }
    else { inp.hidden = false; inp.value = inputValue; }
    $("modalBackdrop").hidden = false;
    $("modal").hidden = false;
    if (inputValue !== null) setTimeout(() => inp.focus(), 50);
  });
}
function closeModal(val) {
  $("modalBackdrop").hidden = true; $("modal").hidden = true;
  if (modalResolve) { modalResolve(val); modalResolve = null; }
}
$("modalOk").addEventListener("click", () => closeModal($("modalInput").hidden ? true : $("modalInput").value));
$("modalCancel").addEventListener("click", () => closeModal(null));
$("modalBackdrop").addEventListener("click", () => closeModal(null));

/* ================= Drawer & history ================= */
function openDrawer() { $("drawer").hidden = false; $("drawerBackdrop").hidden = false; l2dResetExpression(); renderHistory(); }
function closeDrawer() { $("drawer").hidden = true; $("drawerBackdrop").hidden = true; }
$("menuBtn").addEventListener("click", openDrawer);
$("drawerBackdrop").addEventListener("click", closeDrawer);
$("newChatBtn").addEventListener("click", () => { closeDrawer(); startNewChat(); });

async function renderHistory() {
  const list = $("historyList");
  const convs = await listConversations();
  list.innerHTML = "";
  if (!convs.length) {
    const p = document.createElement("p");
    p.className = "muted small"; p.textContent = "保存された会話はまだありません。";
    list.appendChild(p); return;
  }
  for (const c of convs) {
    const item = document.createElement("div");
    item.className = "hist-item" + (currentConv && currentConv.id === c.id ? " active" : "");
    const title = document.createElement("span");
    title.className = "hist-title"; title.textContent = c.title || "新しいチャット";
    title.addEventListener("click", async () => {
      const full = await storeGet("conversations", c.id);
      if (full) { stopStreaming(); l2dResetExpression(); currentConv = full; renderMessages(); }
      closeDrawer();
    });
    const rename = document.createElement("button");
    rename.textContent = "✎"; rename.setAttribute("aria-label", "名前を変更");
    rename.addEventListener("click", async () => {
      const name = await showModal("会話の名前を変更", c.title || "");
      if (name !== null && name.trim()) {
        c.title = name.trim();
        await storePut("conversations", c);
        if (currentConv && currentConv.id === c.id) currentConv.title = c.title;
        renderHistory();
      }
    });
    const del = document.createElement("button");
    del.textContent = "✕"; del.setAttribute("aria-label", "この会話を削除");
    del.addEventListener("click", async () => {
      const ok = await showModal("この会話を削除しますか？", null);
      if (ok) {
        await storeDel("conversations", c.id);
        if (currentConv && currentConv.id === c.id) startNewChat();
        renderHistory();
      }
    });
    item.append(title, rename, del);
    list.appendChild(item);
  }
}

/* ================= Libraries ================= */
let libraryKind = "background";
function openLibrary(kind) {
  libraryKind = kind;
  closeDrawer();
  $("libraryTitle").textContent = kind === "background" ? "背景ライブラリ" : "キャラライブラリ";
  $("adjustBox").hidden = kind !== "character";
  renderLibrary();
  $("libraryScreen").hidden = false;
}
function closeLibrary() { $("libraryScreen").hidden = true; }
$("openBgLib").addEventListener("click", () => openLibrary("background"));
$("openCharLib").addEventListener("click", () => openLibrary("character"));
document.querySelector("[data-close-library]").addEventListener("click", closeLibrary);

function renderLibrary() {
  const grid = $("libraryGrid");
  grid.innerHTML = "";
  const items = images.filter(i => i.kind === libraryKind);
  $("libraryEmpty").hidden = items.length > 0;
  const selectedId = libraryKind === "background" ? settings.backgroundId : settings.charImageId;
  // "none" cell
  const none = document.createElement("div");
  none.className = "lib-cell" + (!selectedId ? " selected" : "");
  const noneInner = document.createElement("div");
  noneInner.className = "lib-none"; noneInner.textContent = "なし";
  none.appendChild(noneInner);
  none.addEventListener("click", async () => {
    if (libraryKind === "background") settings.backgroundId = null; else settings.charImageId = null;
    await saveSettings(); renderStage(); renderLibrary();
  });
  grid.appendChild(none);
  for (const img of items) {
    const cell = document.createElement("div");
    cell.className = "lib-cell" + (img.id === selectedId ? " selected" : "");
    const im = document.createElement("img");
    im.src = imageUrl(img); im.alt = "";
    const del = document.createElement("button");
    del.className = "del"; del.textContent = "✕"; del.setAttribute("aria-label", "削除");
    del.addEventListener("click", async e => {
      e.stopPropagation();
      const ok = await showModal("この画像を削除しますか？", null);
      if (!ok) return;
      await storeDel("images", img.id);
      images = images.filter(i => i.id !== img.id);
      if (imageUrls.has(img.id)) { URL.revokeObjectURL(imageUrls.get(img.id)); imageUrls.delete(img.id); }
      if (settings.backgroundId === img.id) settings.backgroundId = null;
      if (settings.charImageId === img.id) settings.charImageId = null;
      await saveSettings(); renderStage(); renderLibrary();
    });
    cell.addEventListener("click", async () => {
      if (libraryKind === "background") settings.backgroundId = img.id; else settings.charImageId = img.id;
      await saveSettings(); renderStage(); renderLibrary();
    });
    cell.append(im, del);
    grid.appendChild(cell);
  }
}
$("libraryFile").addEventListener("change", async e => {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const count = images.filter(i => i.kind === libraryKind).length;
  if (count >= LIBRARY_LIMIT) { alert("ライブラリは" + LIBRARY_LIMIT + "枚までです。"); return; }
  try {
    const { blob, width, height } = await compressImageFile(file, libraryKind);
    const rec = { id: uid("img"), kind: libraryKind, blob, width, height, scale: 1, offsetX: 0, offsetY: 0, createdAt: Date.now() };
    await storePut("images", rec);
    images.push(rec);
    if (libraryKind === "background") settings.backgroundId = rec.id; else settings.charImageId = rec.id;
    await saveSettings(); renderStage(); renderLibrary();
  } catch (err) { alert(err.message || "画像を追加できませんでした。"); }
});

/* ================= Character adjust (pinch / drag, kept simple) ================= */
let adjustTarget = null, adj = { scale: 1, ox: 0, oy: 0 };
$("startAdjust").addEventListener("click", () => {
  const img = imageById(settings.charImageId);
  if (!img) { alert("先にキャラ画像を選んでください。"); return; }
  adjustTarget = img;
  adj = { scale: img.scale || 1, ox: img.offsetX || 0, oy: img.offsetY || 0 };
  $("adjustImg").src = imageUrl(img);
  applyAdjust();
  $("adjustScreen").hidden = false;
});
$("resetAdjust").addEventListener("click", async () => {
  const img = imageById(settings.charImageId);
  if (!img) return;
  img.scale = 1; img.offsetX = 0; img.offsetY = 0;
  await storePut("images", img);
  renderStage();
  alert("調整をリセットしました。");
});
function applyAdjust() {
  $("adjustWrap").style.transform = "translate(" + adj.ox + "px," + adj.oy + "px) scale(" + adj.scale + ")";
}
(function setupAdjustGestures() {
  const stage = $("adjustStage");
  const pointers = new Map();
  let lastDist = 0, lastCx = 0, lastCy = 0, lastX = 0, lastY = 0;
  stage.addEventListener("pointerdown", e => {
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    lastX = e.clientX; lastY = e.clientY;
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      lastDist = Math.hypot(a.x - b.x, a.y - b.y);
      lastCx = (a.x + b.x) / 2; lastCy = (a.y + b.y) / 2;
    }
  });
  stage.addEventListener("pointermove", e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      adj.ox += e.clientX - lastX; adj.oy += e.clientY - lastY;
      lastX = e.clientX; lastY = e.clientY;
      applyAdjust();
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      if (lastDist > 0) adj.scale = Math.min(5, Math.max(0.3, adj.scale * (dist / lastDist)));
      adj.ox += cx - lastCx; adj.oy += cy - lastCy;
      lastDist = dist; lastCx = cx; lastCy = cy;
      applyAdjust();
    }
  });
  const end = e => { pointers.delete(e.pointerId); lastDist = 0; };
  stage.addEventListener("pointerup", end);
  stage.addEventListener("pointercancel", end);
})();
$("adjustCancel").addEventListener("click", () => { $("adjustScreen").hidden = true; adjustTarget = null; });
$("adjustSave").addEventListener("click", async () => {
  if (adjustTarget) {
    adjustTarget.scale = adj.scale; adjustTarget.offsetX = adj.ox; adjustTarget.offsetY = adj.oy;
    await storePut("images", adjustTarget);
  }
  $("adjustScreen").hidden = true; adjustTarget = null;
  renderStage();
});

/* ================= Settings screen ================= */
function openSettingsScreen() {
  closeDrawer();
  fillSettingsForm();
  $("settingsScreen").hidden = false;
}
function closeSettingsScreen() { $("settingsScreen").hidden = true; }
$("openSettings").addEventListener("click", openSettingsScreen);
document.querySelector("[data-close-settings]").addEventListener("click", closeSettingsScreen);

function fillSettingsForm() {
  $("setCharName").value = settings.characterName;
  $("setSystemPrompt").value = settings.systemPrompt;
  $("setOpeningLine").value = settings.openingLine;
  $("setAutoSave").checked = settings.autoSave;
  $("setHistoryLimit").value = settings.historyLimit;
  $("setPseudoStreaming").checked = settings.pseudoStreaming;
  $("setShowQuota").checked = settings.showQuota;
  $("setTemperature").value = settings.temperature;
  $("tempVal").textContent = Number(settings.temperature).toFixed(1);
  $("setMaxTokens").value = settings.maxTokens === null ? "" : String(settings.maxTokens);
  document.querySelectorAll("#serviceSeg button").forEach(b => {
    b.classList.toggle("active", b.dataset.service === settings.activeService);
  });
  renderServicePanels();
  renderPresetList();
  refreshLive2dModelStatus();
}
$("serviceSeg").addEventListener("click", async e => {
  const svc = e.target && e.target.dataset ? e.target.dataset.service : null;
  if (!svc || !SERVICES[svc]) return;
  settings.activeService = svc;
  await saveSettings();
  fillSettingsForm();
  updateQuotaLabel();
});
$("setTemperature").addEventListener("input", e => { $("tempVal").textContent = Number(e.target.value).toFixed(1); });

function freeDailyCounters(data) {
  const nested = data && typeof data.free_model_daily_requests === "object" && data.free_model_daily_requests !== null ? data.free_model_daily_requests : null;
  const num = v => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const limit = num(nested && nested.limit) ?? num(data && data.free_tier_daily_limit);
  const used = num(nested && nested.used) ?? num(data && data.free_model_daily_requests_used);
  const remaining = num(nested && nested.remaining) ?? (limit !== null && used !== null ? limit - used : null);
  return { limit, used, remaining };
}

function renderServicePanels() {
  const wrap = $("servicePanels");
  wrap.innerHTML = "";
  for (const svc of Object.keys(SERVICES)) {
    const def = SERVICES[svc], prof = profiles[svc];
    const panel = document.createElement("div");
    panel.className = "svc-panel";
    const title = document.createElement("strong");
    title.textContent = def.label + (settings.activeService === svc ? "（使用中）" : "");
    const status = document.createElement("div");
    status.className = "key-status";
    status.textContent = prof.apiKey ? "キー保存済み（末尾4文字: " + prof.apiKey.slice(-4) + "）" : "キーは未保存です";
    const keyInput = document.createElement("input");
    keyInput.type = "password"; keyInput.placeholder = "APIキーを入力"; keyInput.autocomplete = "off";
    keyInput.style.cssText = "width:100%;border:1px solid #ccc;border-radius:10px;padding:9px 11px;font-size:16px;";
    const row1 = document.createElement("div"); row1.className = "row";
    const saveKey = document.createElement("button"); saveKey.className = "primary-btn small-btn"; saveKey.textContent = "キーを保存";
    const delKey = document.createElement("button"); delKey.className = "ghost-btn small-btn"; delKey.textContent = "キーを削除";
    const testBtn = document.createElement("button"); testBtn.className = "ghost-btn small-btn"; testBtn.textContent = "接続テスト";
    row1.append(saveKey, delKey, testBtn);
    const result = document.createElement("div"); result.className = "test-result muted";

    const modelLabel = document.createElement("label");
    modelLabel.className = "field"; modelLabel.style.marginTop = "12px";
    modelLabel.append(document.createTextNode("モデル"));
    const modelInput = document.createElement("input");
    modelInput.type = "text"; modelInput.value = prof.model; modelInput.maxLength = 200;
    modelLabel.appendChild(modelInput);
    const row2 = document.createElement("div"); row2.className = "row";
    const saveModel = document.createElement("button"); saveModel.className = "primary-btn small-btn"; saveModel.textContent = "モデルを保存";
    const listBtn = document.createElement("button"); listBtn.className = "ghost-btn small-btn"; listBtn.textContent = "モデル一覧を取得";
    row2.append(saveModel, listBtn);
    const modelSelect = document.createElement("select");
    modelSelect.style.cssText = "width:100%;margin-top:8px;border:1px solid #ccc;border-radius:10px;padding:9px 11px;font-size:15px;display:none;";
    const quota = document.createElement("div");
    quota.className = "test-result muted";

    saveKey.addEventListener("click", async () => {
      const v = keyInput.value.trim();
      if (!v) { result.textContent = "APIキーを入力してください。"; return; }
      profiles[svc].apiKey = v;
      keyInput.value = "";
      await saveProfiles();
      result.textContent = "キーを保存しました（この端末の中だけに保存されます）。";
      fillSettingsForm(); updateQuotaLabel();
    });
    delKey.addEventListener("click", async () => {
      const ok = await showModal(def.label + "のキーを削除しますか？", null);
      if (!ok) return;
      profiles[svc].apiKey = "";
      await saveProfiles();
      fillSettingsForm(); updateQuotaLabel();
    });
    saveModel.addEventListener("click", async () => {
      const v = modelInput.value.trim();
      if (!v) { result.textContent = "モデルIDを入力してください。"; return; }
      if (svc === "openrouter" && !isFreeModel(v)) { result.textContent = "無料モデルだけが使えます（openrouter/free、または末尾が :free のモデル）。"; return; }
      profiles[svc].model = v;
      await saveProfiles();
      result.textContent = "モデルを保存しました。";
    });
    listBtn.addEventListener("click", async () => {
      result.textContent = "モデル一覧を取得中…";
      try {
        const models = await fetchModelList(svc);
        modelSelect.innerHTML = "";
        for (const m of models) {
          const opt = document.createElement("option");
          opt.value = m.id; opt.textContent = m.name === m.id ? m.id : m.name + "（" + m.id + "）";
          modelSelect.appendChild(opt);
        }
        if (models.some(m => m.id === profiles[svc].model)) modelSelect.value = profiles[svc].model;
        modelSelect.style.display = models.length ? "" : "none";
        result.textContent = models.length ? "一覧から選ぶとモデル欄に入ります。" : "モデルが取得できませんでした。手入力してください。";
      } catch (err) { result.textContent = err.message; }
    });
    modelSelect.addEventListener("change", () => { modelInput.value = modelSelect.value; });
    testBtn.addEventListener("click", async () => {
      result.textContent = "接続テスト中…";
      try {
        result.textContent = await testConnection(svc);
      } catch (err) { result.textContent = err.message; }
      if (svc === "openrouter") refreshQuotaInto(quota);
    });

    panel.append(title, status, keyInput, row1, result, modelLabel, row2, modelSelect, quota);
    wrap.appendChild(panel);
    if (svc === "openrouter") refreshQuotaInto(quota);
  }
}

async function fetchModelList(svc) {
  if (svc === "gemini") {
    if (!profiles.gemini.apiKey) throw new Error("先にGeminiのAPIキーを保存してください。モデルIDは手入力でも指定できます。");
    const res = await providerFetch("gemini", "/models", { method: "GET" }).catch(() => null);
    if (!res) throw new Error("モデル一覧を取得できませんでした。モデルIDを手入力してください。");
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error("モデル一覧の取得に失敗しました（HTTP " + res.status + "）。モデルIDの手入力でも指定できます。");
    const list = body && Array.isArray(body.data) ? body.data : [];
    const models = [];
    for (const item of list) {
      if (!item || typeof item.id !== "string") continue;
      const id = item.id.replace(/^models\//, "");
      models.push({ id, name: typeof item.name === "string" ? item.name : id });
    }
    models.sort((a, b) => (/flash/i.test(a.id) ? 0 : 1) - (/flash/i.test(b.id) ? 0 : 1));
    return models;
  }
  let res;
  try { res = await fetch(SERVICES.openrouter.baseUrl + "/models"); }
  catch (e) { throw new Error("モデル一覧を取得できませんでした。ネットワークを確認してください。"); }
  if (!res.ok) throw new Error("モデル一覧の取得に失敗しました（HTTP " + res.status + "）。");
  const body = await res.json().catch(() => null);
  const list = body && Array.isArray(body.data) ? body.data : [];
  const models = [];
  for (const item of list) {
    if (!item || typeof item.id !== "string" || !isFreeModel(item.id)) continue;
    models.push({ id: item.id, name: typeof item.name === "string" ? item.name : item.id });
  }
  models.sort((a, b) => (a.id === "openrouter/free" ? -1 : b.id === "openrouter/free" ? 1 : 0));
  if (!models.some(m => m.id === "openrouter/free")) models.unshift({ id: "openrouter/free", name: "OpenRouter Free（自動選択）" });
  return models;
}

async function testConnection(svc) {
  const prof = profiles[svc];
  if (!prof.apiKey) return "APIキーがまだ保存されていません。";
  if (svc === "gemini") {
    const res = await providerFetch("gemini", "/models", { method: "GET" }).catch(() => null);
    if (!res) return "Geminiへ接続できませんでした。ネットワークを確認してください。";
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = providerErrorMessage(body, res.status);
      if (res.status === 429) return "利用上限に達しました（429）。無料枠の上限に達した可能性があります。詳細: " + detail;
      return "キーが無効か、接続に失敗しました（" + res.status + "）。詳細: " + detail;
    }
    const count = body && Array.isArray(body.data) ? body.data.length : null;
    return "接続できました。このキーでGeminiが使えます" + (count !== null ? "（利用可能なモデル " + count + " 件）" : "") + "。";
  }
  const res = await providerFetch("openrouter", "/key", { method: "GET" }).catch(() => null);
  if (!res) return "OpenRouterへ接続できませんでした。ネットワークを確認してください。";
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = providerErrorMessage(body, res.status);
    return res.status === 401 ? "キーが無効です（401）。詳細: " + detail : "接続テストに失敗しました。詳細: " + detail;
  }
  return "接続できました。このキーでOpenRouterが使えます。";
}

async function fetchOpenRouterRemaining() {
  if (!profiles.openrouter.apiKey) return null;
  const res = await providerFetch("openrouter", "/key", { method: "GET" }).catch(() => null);
  if (!res || !res.ok) return null;
  const body = await res.json().catch(() => null);
  const data = body && typeof body.data === "object" ? body.data : null;
  const { remaining } = freeDailyCounters(data);
  return remaining === null ? null : Math.max(0, Math.round(remaining));
}
async function refreshQuotaInto(el) {
  if (!settings.showQuota) { el.textContent = ""; return; }
  const rem = await fetchOpenRouterRemaining();
  el.textContent = rem === null ? "" : "本日の無料モデル残り回数: 約 " + rem + " 回";
}
async function updateQuotaLabel() {
  const label = $("quotaLabel");
  if (!settings.showQuota || settings.activeService !== "openrouter") { label.hidden = true; return; }
  const rem = await fetchOpenRouterRemaining();
  if (rem === null) { label.hidden = true; return; }
  label.textContent = "残り約 " + rem + " 回";
  label.hidden = false;
}

/* Presets */
async function renderPresetList() {
  const list = $("presetList");
  const presets = ((await storeAll("presets")) || []).sort((a, b) => a.createdAt - b.createdAt);
  list.innerHTML = "";
  for (const p of presets) {
    const item = document.createElement("div");
    item.className = "preset-item";
    const name = document.createElement("span");
    name.className = "pname"; name.textContent = p.name;
    const apply = document.createElement("button");
    apply.className = "primary-btn small-btn"; apply.textContent = "適用";
    apply.addEventListener("click", async () => {
      settings.activeService = p.service;
      settings.characterName = p.characterName;
      settings.systemPrompt = p.systemPrompt;
      settings.openingLine = p.openingLine;
      profiles[p.service].model = p.model;
      settings.backgroundId = p.backgroundId && imageById(p.backgroundId) ? p.backgroundId : null;
      settings.charImageId = p.charImageId && imageById(p.charImageId) ? p.charImageId : null;
      await saveSettings(); await saveProfiles();
      l2dResetExpression();
      if (p.displayMode && p.displayMode !== settings.displayMode) {
        await applyDisplayMode(p.displayMode, { silent: true });
      }
      renderStage(); fillSettingsForm(); updateQuotaLabel();
      $("settingsMsg").textContent = "プリセット「" + p.name + "」を適用しました。";
    });
    const del = document.createElement("button");
    del.className = "ghost-btn small-btn"; del.textContent = "削除";
    del.addEventListener("click", async () => {
      const ok = await showModal("プリセット「" + p.name + "」を削除しますか？", null);
      if (!ok) return;
      await storeDel("presets", p.id);
      renderPresetList();
    });
    item.append(name, apply, del);
    list.appendChild(item);
  }
}
$("savePreset").addEventListener("click", async () => {
  const name = $("presetName").value.trim();
  if (!name) { $("settingsMsg").textContent = "プリセット名を入力してください。"; return; }
  const svc = settings.activeService;
  await storePut("presets", {
    id: uid("preset"), name,
    service: svc,
    characterName: settings.characterName,
    systemPrompt: settings.systemPrompt,
    openingLine: settings.openingLine,
    model: profiles[svc].model,
    backgroundId: settings.backgroundId,
    charImageId: settings.charImageId,
    displayMode: settings.displayMode,
    createdAt: Date.now(),
  });
  $("presetName").value = "";
  $("settingsMsg").textContent = "プリセットを保存しました。";
  renderPresetList();
});
$("saveCharSettings").addEventListener("click", async () => {
  settings.characterName = $("setCharName").value.trim().slice(0, 60);
  settings.systemPrompt = $("setSystemPrompt").value.slice(0, 8000);
  settings.openingLine = $("setOpeningLine").value.slice(0, 1000);
  await saveSettings();
  renderStage();
  $("settingsMsg").textContent = "キャラクター設定を保存しました。";
});
$("saveChatPrefs").addEventListener("click", async () => {
  settings.autoSave = $("setAutoSave").checked;
  const hl = parseInt($("setHistoryLimit").value, 10);
  settings.historyLimit = Number.isFinite(hl) ? Math.min(100, Math.max(0, hl)) : 20;
  settings.pseudoStreaming = $("setPseudoStreaming").checked;
  settings.showQuota = $("setShowQuota").checked;
  settings.temperature = Number($("setTemperature").value);
  const mt = $("setMaxTokens").value;
  settings.maxTokens = mt === "" ? null : parseInt(mt, 10);
  await saveSettings();
  $("settingsMsg").textContent = "チャット設定を保存しました。";
  updateQuotaLabel();
});

/* ================= Input ================= */
$("inputBar").addEventListener("submit", e => {
  e.preventDefault();
  const text = inputEl.value.trim();
  if (!text || sending) return;
  inputEl.value = "";
  inputEl.style.height = "auto";
  doSend(text);
});
inputEl.addEventListener("input", () => {
  inputEl.style.height = "auto";
  inputEl.style.height = Math.min(110, inputEl.scrollHeight) + "px";
});

/* ================= Live2D (Ice Girl, imported by the user) =================
   The model ZIP is extracted on-device, textures are shrunk, and the
   result is stored in the "live2d" IndexedDB store. Nothing is uploaded.
   Behaviour mirrors the finished Space version: idle / thinking /
   replying states, eleven emotion expressions held after the reply,
   lip-sync while the reply streams, face tap for wink or reset, and a
   white-eyes error face. Accessories stay off. */
const L2D_REQUIRED = [
  "IceGirl.moc3", "texture_00.png", "texture_01.png", "texture_02.png",
  "texture_03.png", "DaiJi.motion3.json", "MeiYan.motion3.json",
];
const L2D_OPTIONAL = ["IceGirl.physics3.json", "IceGirl.cdi3.json"];
const L2D_TEXTURE_MAX = {
  "texture_00.png": 4096, "texture_01.png": 2048,
  "texture_02.png": 2048, "texture_03.png": 2048,
};
const L2D_CDN = [
  "https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js",
  "https://cdn.jsdelivr.net/npm/pixi.js@6.5.10/dist/browser/pixi.min.js",
  "https://cdn.jsdelivr.net/npm/pixi-live2d-display@0.4.0/dist/cubism4.min.js",
];
const L2D_META_KEY = "__meta__";
const PROTOTYPE_DB = "ai-chat-room-live2d-prototype";
/* Accessories forced off (measured values: crown/wings hide at 1). */
const L2D_ACCESSORY_OFF = [
  ["Param40", 1], ["Param41", 1], ["Param53", 0], ["Param51", 0],
  ["ShouBing", 0], ["JiaJu", 0], ["ParamHairFront6", 0],
  ["ParamHairFront7", 0], ["Param35", 0], ["Param59", 0], ["Param60", 0],
];
/* Expression switches/params and their neutral values. */
const L2D_EXPR_DEFAULTS = {
  Param31: 0, Param32: 0, Param33: 0, Param34: 0, Param36: 0,
  Param37: 0, Param42: 0, Param44: 0, Param50: 0, Param52: 0,
  JingYa: 0, WaiZui: 0,
  ParamEyeLOpen: 1, ParamEyeROpen: 1,
  ParamEyeLSmile: 0, ParamEyeRSmile: 0, Param: 0,
  ParamBrowLAngle: 0, ParamBrowRAngle: 0,
  ParamBrowLForm: 0, ParamBrowRForm: 0,
  ParamMouthForm: 0, Param12: 0,
};
/* Eleven emotion expressions, combined from switches + face params.
   Param31 blush / 32 dark face / 33 anger mark / 34 question /
   36 star eyes / 37 heart eyes / 42 white eyes / 44 tears /
   50 awkward / 52 tongue / JingYa surprise mouth / WaiZui crooked mouth. */
const L2D_EXPRESSIONS = {
  neutral: {},
  happy: { ParamEyeLSmile: 0.8, ParamEyeRSmile: 0.8, Param: 0.6,
           ParamBrowLForm: 0.3, ParamBrowRForm: 0.3, ParamMouthForm: 0.9, Param12: 0.3 },
  shy: { Param31: 1, ParamEyeLOpen: 0.55, ParamEyeROpen: 0.55,
         ParamBrowLForm: 0.5, ParamBrowRForm: 0.5, ParamMouthForm: 0.35 },
  love: { Param37: 1, Param31: 0.8, ParamEyeLSmile: 0.5, ParamEyeRSmile: 0.5,
          ParamBrowLForm: 0.4, ParamBrowRForm: 0.4, ParamMouthForm: 0.8 },
  excited: { Param36: 1, ParamEyeLOpen: 1.1, ParamEyeROpen: 1.1,
             ParamBrowLForm: 0.6, ParamBrowRForm: 0.6, ParamMouthForm: 1, Param12: 0.5 },
  surprised: { JingYa: 1, ParamEyeLOpen: 1.25, ParamEyeROpen: 1.25,
               ParamBrowLForm: 0.8, ParamBrowRForm: 0.8, ParamMouthForm: 0 },
  confused: { Param34: 1, Param50: 0.7, ParamBrowLAngle: -0.4, ParamBrowRAngle: 0.4,
              ParamBrowLForm: -0.3, ParamBrowRForm: -0.3, WaiZui: 0.6, ParamMouthForm: -0.2 },
  angry: { Param33: 1, Param32: 0.35, ParamBrowLAngle: 0.8, ParamBrowRAngle: -0.8,
           ParamBrowLForm: -0.7, ParamBrowRForm: -0.7,
           ParamEyeLOpen: 0.75, ParamEyeROpen: 0.75, ParamMouthForm: -0.8 },
  sad: { Param44: 0.8, ParamBrowLForm: -0.8, ParamBrowRForm: -0.8,
         ParamBrowLAngle: -0.5, ParamBrowRAngle: 0.5,
         ParamEyeLOpen: 0.6, ParamEyeROpen: 0.6, ParamMouthForm: -0.7 },
  smug: { Param52: 1, Param31: 0.35, ParamBrowLForm: 0.5, ParamBrowRForm: -0.1,
          ParamEyeLOpen: 0.8, ParamEyeROpen: 0.8, ParamMouthForm: 0.5 },
  gloomy: { Param32: 0.8, ParamBrowLForm: -0.5, ParamBrowRForm: -0.5,
            ParamEyeLOpen: 0.45, ParamEyeROpen: 0.45, ParamMouthForm: -0.5 },
};
const L2D_ERROR_EXPR = { Param42: 1, Param44: 1,
  ParamBrowLForm: -0.4, ParamBrowRForm: -0.4, ParamMouthForm: -0.4 };

const l2d = {
  app: null, model: null, raf: 0,
  state: "idle",           // idle | thinking | replying | error
  emotion: "neutral",
  held: false,             // an expression (or error face) is being held
  lipUntil: 0, winkUntil: 0, nodUntil: 0,
  busy: false,
  current: { ...L2D_EXPR_DEFAULTS },
};

function fmtBytes(n) {
  if (!Number.isFinite(n)) return "?";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(2) + " MB";
}

/* ---- stored model ---- */
async function loadStoredModel() {
  const records = (await storeAll("live2d")) || [];
  const meta = records.find(r => r.name === L2D_META_KEY);
  if (!meta || !meta.complete) return null;
  const files = new Map();
  for (const r of records) if (r.name !== L2D_META_KEY && r.blob) files.set(r.name, r.blob);
  for (const name of L2D_REQUIRED) if (!files.has(name)) return null;
  return { meta, files };
}
async function saveStoredModel(records, total) {
  // Meta goes last so an interrupted import never looks complete.
  await idb("live2d", "readwrite", os => os.clear());
  for (const r of records) await storePut("live2d", r);
  await storePut("live2d", {
    name: L2D_META_KEY, complete: true,
    importedAt: new Date().toISOString(), totalBytes: total,
    files: records.map(r => r.name),
  });
  if (navigator.storage && navigator.storage.persist) {
    try { await navigator.storage.persist(); } catch (e) { /* best effort */ }
  }
}
/* One-time migration: copy the model saved by the prototype page
   (same origin, separate database) so the ZIP need not be re-imported. */
async function migratePrototypeModel() {
  try {
    if (await loadStoredModel()) return false;
    if (indexedDB.databases) {
      const dbs = await indexedDB.databases();
      if (!dbs.some(d => d.name === PROTOTYPE_DB)) return false;
    }
    const records = await new Promise(resolve => {
      const req = indexedDB.open(PROTOTYPE_DB, 1);
      req.onupgradeneeded = () => { /* do not create stores here */ };
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("files")) { db.close(); resolve(null); return; }
        const getAll = db.transaction("files", "readonly").objectStore("files").getAll();
        getAll.onsuccess = () => { const v = getAll.result; db.close(); resolve(v); };
        getAll.onerror = () => { db.close(); resolve(null); };
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
    if (!records) return false;
    const meta = records.find(r => r.name === L2D_META_KEY);
    const files = records.filter(r => r.name !== L2D_META_KEY && r.blob);
    if (!meta || !meta.complete) return false;
    const names = new Set(files.map(r => r.name));
    if (!L2D_REQUIRED.every(n => names.has(n))) return false;
    await saveStoredModel(files, meta.totalBytes || files.reduce((a, r) => a + r.blob.size, 0));
    return true;
  } catch (e) { return false; }
}

/* ---- ZIP extraction (no external library; proven in the prototype) ---- */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}
function parseZipDirectory(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  let eocd = -1;
  const minPos = Math.max(0, buffer.byteLength - 22 - 65536);
  for (let i = buffer.byteLength - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("ZIPファイルとして読み取れませんでした。");
  const count = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error("ZIP64形式には対応していません。");
  const entries = [];
  let pos = cdOffset;
  const decoder = new TextDecoder("utf-8");
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buffer.byteLength || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error("ZIPの目次が壊れています。");
    }
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    entries.push({
      name: decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen)),
      flags: view.getUint16(pos + 8, true),
      method: view.getUint16(pos + 10, true),
      crc: view.getUint32(pos + 16, true),
      compSize: view.getUint32(pos + 20, true),
      size: view.getUint32(pos + 24, true),
      localOffset: view.getUint32(pos + 42, true),
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
async function inflateRaw(bytes) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("このブラウザはZIP展開に対応していません。");
  }
  const stream = new Response(bytes).body.pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function extractZipEntry(buffer, entry) {
  const view = new DataView(buffer);
  const pos = entry.localOffset;
  if (pos + 30 > buffer.byteLength || view.getUint32(pos, true) !== 0x04034b50) {
    throw new Error("ZIP内の位置が壊れています: " + entry.name);
  }
  if (entry.flags & 0x1) throw new Error("暗号化ZIPには対応していません。");
  const nameLen = view.getUint16(pos + 26, true);
  const extraLen = view.getUint16(pos + 28, true);
  const dataStart = pos + 30 + nameLen + extraLen;
  const comp = new Uint8Array(buffer, dataStart, entry.compSize);
  let data;
  if (entry.method === 0) data = comp.slice();
  else if (entry.method === 8) data = await inflateRaw(comp.slice());
  else throw new Error("未対応のZIP圧縮方式です（method=" + entry.method + "）。");
  if (data.length !== entry.size) throw new Error("展開サイズが合いません: " + entry.name);
  if (crc32(data) !== entry.crc) throw new Error("CRCが合いません（ファイル破損の疑い）: " + entry.name);
  return data;
}
async function unzipIceGirl(file, onStep) {
  const buffer = await file.arrayBuffer();
  const entries = parseZipDirectory(buffer);
  const wanted = new Set(L2D_REQUIRED.concat(L2D_OPTIONAL));
  const picked = new Map();
  for (const entry of entries) {
    const path = entry.name.replace(/\\/g, "/");
    if (path.endsWith("/") || path.includes("__MACOSX/")) continue;
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (name.startsWith("._") || !wanted.has(name)) continue;
    const prev = picked.get(name);
    if (!prev || path.split("/").length < prev.name.replace(/\\/g, "/").split("/").length) {
      picked.set(name, entry);
    }
  }
  const missing = L2D_REQUIRED.filter(n => !picked.has(n));
  if (missing.length) {
    throw new Error("Ice GirlのZIPではないようです。足りないファイル: " + missing.join(", "));
  }
  const out = new Map();
  for (const name of L2D_REQUIRED.concat(L2D_OPTIONAL)) {
    const entry = picked.get(name);
    if (!entry) continue;
    if (onStep) onStep("展開中: " + name);
    out.set(name, await extractZipEntry(buffer, entry));
  }
  const moc = out.get("IceGirl.moc3");
  if (String.fromCharCode.apply(null, moc.subarray(0, 4)) !== "MOC3") {
    throw new Error("IceGirl.moc3 の中身が想定と違います。");
  }
  for (const name of Object.keys(L2D_TEXTURE_MAX)) {
    const png = out.get(name);
    if (!(png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47)) {
      throw new Error(name + " がPNGではありません。");
    }
  }
  for (const name of ["DaiJi.motion3.json", "MeiYan.motion3.json"].concat(L2D_OPTIONAL)) {
    if (out.has(name)) JSON.parse(new TextDecoder().decode(out.get(name)));
  }
  return out;
}

/* ---- texture shrinking (img decode first; black-crush check) ---- */
function pngSize(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}
function sampleIsBlack(canvas) {
  const sample = document.createElement("canvas");
  sample.width = 96; sample.height = 96;
  const ctx = sample.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, 96, 96);
  const data = ctx.getImageData(0, 0, 96, 96).data;
  let count = 0, sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] > 200) { count++; sum += data[i] + data[i + 1] + data[i + 2]; }
  }
  sample.width = 0; sample.height = 0;
  return count >= 50 && sum / count < 30;
}
async function shrinkTexture(name, bytes, maxEdge) {
  const size = pngSize(bytes);
  const blob = new Blob([bytes], { type: "image/png" });
  const longEdge = Math.max(size.width, size.height);
  if (longEdge <= maxEdge) return blob;
  const scale = maxEdge / longEdge;
  const targetW = Math.round(size.width * scale);
  const targetH = Math.round(size.height * scale);
  const methods = [
    async () => {
      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
        if (img.decode) { try { await img.decode(); } catch (e) { /* loaded already */ } }
        return { source: img, close: () => URL.revokeObjectURL(url) };
      } catch (e) { URL.revokeObjectURL(url); throw e; }
    },
    async () => {
      const bmp = await createImageBitmap(blob);
      return { source: bmp, close: () => bmp.close && bmp.close() };
    },
    async () => {
      const bmp = await createImageBitmap(blob, {
        resizeWidth: targetW, resizeHeight: targetH, resizeQuality: "high",
      });
      return { source: bmp, close: () => bmp.close && bmp.close() };
    },
  ];
  for (const decode of methods) {
    let decoded = null, canvas = null;
    try {
      decoded = await decode();
      canvas = document.createElement("canvas");
      canvas.width = targetW; canvas.height = targetH;
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(decoded.source, 0, 0, targetW, targetH);
      if (sampleIsBlack(canvas)) continue;
      const out = await canvasToBlob(canvas, "image/png");
      if (out) return out;
    } catch (e) { /* try the next method */ }
    finally {
      if (canvas) { canvas.width = 0; canvas.height = 0; }
      if (decoded) decoded.close();
    }
  }
  throw new Error(name + " の縮小で色が残りませんでした。");
}
async function importLive2dZip(file, onStep) {
  const extracted = await unzipIceGirl(file, onStep);
  const records = [];
  let total = 0;
  for (const entry of extracted) {
    const name = entry[0], bytes = entry[1];
    let blob;
    if (L2D_TEXTURE_MAX[name]) {
      if (onStep) onStep("テクスチャを縮小中: " + name);
      blob = await shrinkTexture(name, bytes, L2D_TEXTURE_MAX[name]);
    } else {
      blob = new Blob([bytes], {
        type: name.endsWith(".json") ? "application/json" : "application/octet-stream",
      });
    }
    records.push({ name, blob });
    total += blob.size;
  }
  await saveStoredModel(records, total);
  return total;
}

/* ---- engine + model ---- */
function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = src; el.async = true;
    const timer = setTimeout(() => reject(new Error("エンジンの読み込みが時間切れになりました。")), 30000);
    el.onload = () => { clearTimeout(timer); resolve(); };
    el.onerror = () => { clearTimeout(timer); reject(new Error("エンジンを読み込めませんでした。ネットワークを確認してください。")); };
    document.head.appendChild(el);
  });
}
async function ensureLive2dRuntime() {
  if (window.PIXI && window.PIXI.live2d && window.Live2DCubismCore) return;
  for (const src of L2D_CDN) await loadScriptOnce(src);
  if (!window.PIXI || !window.PIXI.live2d || !window.Live2DCubismCore) {
    throw new Error("Live2Dエンジンの初期化に失敗しました。");
  }
}
function buildModelSettings(files) {
  const refs = {
    Moc: "IceGirl.moc3",
    Textures: ["texture_00.png", "texture_01.png", "texture_02.png", "texture_03.png"],
    Motions: {
      Idle: [{ File: "DaiJi.motion3.json" }],
      Wink: [{ File: "MeiYan.motion3.json" }],
    },
  };
  if (files.has("IceGirl.physics3.json")) refs.Physics = "IceGirl.physics3.json";
  if (files.has("IceGirl.cdi3.json")) refs.DisplayInfo = "IceGirl.cdi3.json";
  return {
    Version: 3,
    FileReferences: refs,
    Groups: [
      { Target: "Parameter", Name: "LipSync", Ids: ["ParamMouthOpenY"] },
      { Target: "Parameter", Name: "EyeBlink", Ids: ["ParamEyeLOpen", "ParamEyeROpen"] },
    ],
  };
}
function toModelFile(name, blob) {
  const file = new File([blob], name, { type: blob.type || "application/octet-stream" });
  Object.defineProperty(file, "webkitRelativePath", { value: "IceGirl/" + name });
  return file;
}
function setParam(core, id, value) {
  try { core.setParameterValueById(id, value); } catch (e) { /* unknown id */ }
}
function getParam(core, id) {
  try { return core.getParameterValueById(id); } catch (e) { return 0; }
}

async function startLive2D(stored) {
  await ensureLive2dRuntime();
  const PIXI = window.PIXI;
  const stage = $("stage");
  const host = $("live2dHost");
  PIXI.live2d.Live2DModel.registerTicker(PIXI.Ticker);
  l2d.app = new PIXI.Application({
    backgroundAlpha: 0,
    antialias: true,
    autoDensity: true,
    resolution: Math.min(window.devicePixelRatio || 1, 2),
    resizeTo: stage,
  });
  host.appendChild(l2d.app.view);
  try { l2d.app.ticker.stop(); l2d.app.ticker.autoStart = false; } catch (e) { /* noop */ }

  const files = [];
  stored.files.forEach((blob, name) => files.push(toModelFile(name, blob)));
  files.push(toModelFile("IceGirl.model3.json",
    new Blob([JSON.stringify(buildModelSettings(stored.files))], { type: "application/json" })));
  l2d.model = await PIXI.live2d.Live2DModel.from(files, { autoInteract: false, autoUpdate: false });
  const baseWidth = l2d.model.width;
  const baseHeight = l2d.model.height;
  l2d.model.anchor.set(0.5, 0.5);
  l2d.app.stage.addChild(l2d.model);

  const fit = () => {
    if (!l2d.app || !l2d.model) return;
    const w = stage.clientWidth, h = stage.clientHeight;
    if (w <= 0 || h <= 0 || baseWidth <= 0) return;
    // Large, face high on screen (same framing as the Space version).
    const scale = (w / baseWidth) * 1.92;
    l2d.model.scale.set(scale);
    const dispH = baseHeight * scale;
    const top = h * 0.20 - dispH * 0.115;
    l2d.model.x = w * 0.5;
    l2d.model.y = top + dispH / 2;
  };
  fit();
  window.addEventListener("resize", fit);
  l2d.model.once("destroy", () => window.removeEventListener("resize", fit));

  let lastBlink = performance.now();
  const im = l2d.model.internalModel;
  im.on("afterMotionUpdate", () => {
    const now = performance.now();
    const blinkAllowed = now >= l2d.winkUntil && l2d.state !== "error";
    if (im.eyeBlink && blinkAllowed) {
      const dt = Math.min((now - lastBlink) / 1000, 0.1);
      lastBlink = now;
      let playing = true;
      try { playing = !(im.motionManager && im.motionManager.isFinished()); } catch (e) { /* noop */ }
      if (playing) {
        try { im.eyeBlink.updateParameters(im.coreModel, dt); } catch (e) { /* noop */ }
      }
    } else {
      lastBlink = now;
    }
  });
  im.on("beforeModelUpdate", () => applyLive2dParams(im.coreModel));

  playMotion("Idle", 2);
  let lastRender = 0;
  const loop = now => {
    l2d.raf = requestAnimationFrame(loop);
    if (!l2d.model || !l2d.app || document.hidden) { lastRender = 0; return; }
    if (lastRender && now - lastRender < 1000 / 30 - 1.5) return;
    const dt = lastRender ? Math.min(now - lastRender, 100) : 1000 / 30;
    lastRender = now;
    try { l2d.model.update(dt); l2d.app.render(); } catch (e) { /* noop */ }
  };
  l2d.raf = requestAnimationFrame(loop);
}
function stopLive2D() {
  cancelAnimationFrame(l2d.raf);
  l2d.raf = 0;
  try { if (l2d.app) l2d.app.destroy(true, { children: true }); } catch (e) { /* noop */ }
  l2d.app = null;
  l2d.model = null;
  $("live2dHost").textContent = "";
}
function playMotion(group, priority) {
  if (!l2d.model) return;
  try {
    const p = l2d.model.motion(group, 0, priority);
    if (p && p.catch) p.catch(() => undefined);
  } catch (e) { /* noop */ }
}

/* Per-frame parameter shaping: accessories off, expression easing,
   thinking pose, idle sway, lip-sync, nod. */
function applyLive2dParams(core) {
  const now = performance.now();
  for (const pair of L2D_ACCESSORY_OFF) setParam(core, pair[0], pair[1]);

  const target = { ...L2D_EXPR_DEFAULTS };
  if (l2d.state === "error") Object.assign(target, L2D_ERROR_EXPR);
  else if (l2d.held || l2d.state === "replying") {
    Object.assign(target, L2D_EXPRESSIONS[l2d.emotion] || {});
  }
  const lipActive = now < l2d.lipUntil && l2d.state === "replying";
  if (lipActive) {
    // Mouth returns to its normal shape while lip-syncing.
    target.ParamMouthForm = 0; target.WaiZui = 0; target.Param52 = 0; target.Param12 = 0;
  }
  const winking = now < l2d.winkUntil;
  for (const id of Object.keys(L2D_EXPR_DEFAULTS)) {
    l2d.current[id] += (target[id] - l2d.current[id]) * 0.18;
    if (id === "ParamEyeLOpen" || id === "ParamEyeROpen") {
      if (winking) continue; // the wink motion owns the eyes
      // Blink may close the eyes further; expression only caps openness.
      setParam(core, id, Math.min(getParam(core, id), l2d.current[id]));
    } else {
      setParam(core, id, l2d.current[id]);
    }
  }

  if (l2d.state === "thinking") {
    setParam(core, "ParamAngleX", Math.sin(now * 0.0006) * 3);
    setParam(core, "ParamAngleY", 7 + Math.cos(now * 0.0005) * 1.5);
    setParam(core, "ParamAngleZ", 6);
    setParam(core, "ParamEyeBallX", Math.sin(now * 0.0006) * 0.25);
    setParam(core, "ParamEyeBallY", 0.5);
    setParam(core, "ParamMouthOpenY", 0);
    return;
  }
  // Idle / replying / error: gentle sway.
  setParam(core, "ParamAngleX", Math.sin(now * 0.00035) * 2.2);
  let angleY = Math.cos(now * 0.00027) * 1.4;
  if (now < l2d.nodUntil) {
    const t = 1 - (l2d.nodUntil - now) / 650;
    angleY += -Math.sin(Math.min(1, t) * Math.PI) * 9;
  }
  setParam(core, "ParamAngleY", angleY);
  setParam(core, "ParamEyeBallX", Math.sin(now * 0.00045) * 0.14);
  setParam(core, "ParamEyeBallY", Math.cos(now * 0.00033) * 0.05);
  if (!winking) setParam(core, "ParamAngleZ", Math.sin(now * 0.00021 + 1.3) * 1.6);
  if (lipActive) {
    const v = 0.35 + 0.4 * Math.abs(Math.sin(now * 0.012)) +
              0.2 * Math.abs(Math.sin(now * 0.031 + 1.7));
    setParam(core, "ParamMouthOpenY", Math.min(0.95, v));
  } else if (!winking) {
    setParam(core, "ParamMouthOpenY", 0);
  }
}

/* ---- state transitions called from the chat flow ---- */
function l2dThinking() {
  if (settings.displayMode !== "live2d" || !l2d.model) return;
  l2d.state = "thinking";
  l2d.held = false;
  l2d.winkUntil = 0;
  playMotion("Idle", 2);
}
function l2dReply(emotion, text) {
  if (settings.displayMode !== "live2d" || !l2d.model) return;
  l2d.state = "replying";
  l2d.emotion = emotion || "neutral";
  l2d.held = true;
  const step = Math.max(1, Math.round(text.length / 120));
  const streamMs = settings.pseudoStreaming
    ? Math.min(4000, Math.ceil(text.length / step) * 16)
    : 1200;
  l2d.lipUntil = performance.now() + streamMs;
}
function l2dReplyDone() {
  if (l2d.state === "replying") {
    l2d.state = "idle"; // expression stays held
    l2d.lipUntil = 0;
  }
}
function l2dError() {
  if (settings.displayMode !== "live2d" || !l2d.model) return;
  l2d.state = "error";
  l2d.held = true;
  l2d.lipUntil = 0;
}
function l2dResetExpression() {
  if (l2d.state === "thinking" || l2d.state === "replying") return;
  l2d.state = "idle";
  l2d.emotion = "neutral";
  l2d.held = false;
  l2d.lipUntil = 0;
}

/* Face tap: wink on a normal face, nod + reset on a held expression. */
$("stage").addEventListener("pointerdown", e => {
  if (settings.displayMode !== "live2d" || !l2d.model || l2d.busy) return;
  if (!$("drawer").hidden || !$("settingsScreen").hidden || !$("libraryScreen").hidden) return;
  const w = window.innerWidth, h = window.innerHeight;
  const inFace = e.clientY < h * 0.40 && e.clientX > w * 0.20 && e.clientX < w * 0.80;
  if (!inFace) return;
  if (l2d.state === "thinking" || l2d.state === "replying") return;
  const now = performance.now();
  if (l2d.held || l2d.state === "error") {
    l2dResetExpression();
    l2d.nodUntil = now + 650;
  } else if (now >= l2d.winkUntil) {
    l2d.winkUntil = now + 4200;
    playMotion("Wink", 3);
    setTimeout(() => { if (l2d.model && l2d.state === "idle") playMotion("Idle", 2); }, 4200);
  }
});

/* ---- display mode switching ---- */
async function applyDisplayMode(mode, opts) {
  opts = opts || {};
  if (l2d.busy) return false;
  if (mode === "2d") {
    stopLive2D();
    settings.displayMode = "2d";
    l2dResetExpression();
    await saveSettings();
    renderStage();
    return true;
  }
  l2d.busy = true;
  try {
    let stored = await loadStoredModel();
    if (!stored) {
      await migratePrototypeModel();
      stored = await loadStoredModel();
    }
    if (!stored) {
      if (!opts.silent) {
        alert("Live2Dモデルがまだ取り込まれていません。設定の「Live2Dモデル」からIce GirlのZIPを取り込んでください。");
        openSettingsScreen();
      }
      settings.displayMode = "2d";
      await saveSettings();
      renderStage();
      return false;
    }
    settings.displayMode = "live2d";
    renderStage();
    stopLive2D();
    l2dResetExpression();
    await startLive2D(stored);
    await saveSettings();
    renderStage();
    return true;
  } catch (e) {
    stopLive2D();
    settings.displayMode = "2d";
    await saveSettings();
    renderStage();
    if (!opts.silent) alert("Live2Dを表示できませんでした。2Dモードに戻ります。\n" + (e.message || ""));
    return false;
  } finally {
    l2d.busy = false;
  }
}
$("toggleDisplayMode").addEventListener("click", async () => {
  const next = settings.displayMode === "live2d" ? "2d" : "live2d";
  closeDrawer();
  await applyDisplayMode(next);
});

/* ---- settings: model import / delete / status ---- */
async function refreshLive2dModelStatus() {
  const el = $("live2dModelStatus");
  if (!el) return;
  const stored = await loadStoredModel();
  el.textContent = stored
    ? "取り込み済み（" + fmtBytes(stored.meta.totalBytes) + "）。この端末の中だけに保存されています。"
    : "未取り込み。Ice GirlのZIPを選ぶと、この端末の中だけに保存されます。";
  $("deleteLive2dModel").disabled = !stored;
}
$("live2dZipInput").addEventListener("change", async e => {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file || l2d.busy) return;
  const el = $("live2dModelStatus");
  l2d.busy = true;
  try {
    const total = await importLive2dZip(file, msg => { el.textContent = msg + "…"; });
    el.textContent = "取り込み完了（" + fmtBytes(total) + "）。Live2Dモードで表示します。";
    l2d.busy = false;
    closeSettingsScreen();
    await applyDisplayMode("live2d");
  } catch (err) {
    el.textContent = "取り込み失敗: " + (err.message || err);
  } finally {
    l2d.busy = false;
    refreshLive2dModelStatus();
  }
});
$("deleteLive2dModel").addEventListener("click", async () => {
  const ok = await showModal("保存済みLive2Dモデルを削除しますか？（ZIPから入れ直せます）", null);
  if (!ok) return;
  stopLive2D();
  await idb("live2d", "readwrite", os => os.clear());
  settings.displayMode = "2d";
  await saveSettings();
  renderStage();
  refreshLive2dModelStatus();
  $("settingsMsg").textContent = "Live2Dモデルを削除しました。";
});

/* ================= Init ================= */
(async function init() {
  await loadState();
  renderStage();
  startNewChat();
  updateQuotaLabel();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  // Carry over the prototype's model if present, then restore the mode.
  await migratePrototypeModel();
  if (settings.displayMode === "live2d") {
    await applyDisplayMode("live2d", { silent: true });
  }
  refreshLive2dModelStatus();
})();
