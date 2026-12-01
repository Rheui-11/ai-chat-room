"use strict";
/* AIチャットルーム PWA — vanilla JS, IndexedDB storage, direct API calls.
   No external libraries, no CDN. All data stays on this device. */

/* ================= IndexedDB ================= */
const DB_NAME = "ai-chat-room-pwa";
const DB_VERSION = 1;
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

const EMOTION_TAGS = ["neutral","smile","shy","surprise","angry","sad","love","excited","confused","smirk","tongue"];
const KNOWN_TAG_RE = new RegExp("\\[(?:" + EMOTION_TAGS.join("|") + ")\\]", "g");
const LEADING_TAG_RE = new RegExp("^\\s*\\[(?:" + EMOTION_TAGS.join("|") + ")\\]\\s*");
/* Strip emotion tags from display text (no visual linkage in the PWA). */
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
  const ch = imageById(settings.charImageId);
  const charImg = $("charImg");
  if (ch) { charImg.src = imageUrl(ch); applyCharTransform(ch); }
  else { $("charWrap").hidden = true; charImg.removeAttribute("src"); }
}
function fadeChar() {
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
  document.querySelectorAll(".bubble.streaming").forEach(b => {
    b.innerHTML = renderMarkdown(b.dataset.fullText || b.textContent || "");
    b.classList.remove("streaming");
  });
}
/* Typewriter reveal of an assistant bubble; tapping the bubble shows all. */
function streamInto(bubble, fullText) {
  const anchor = () => scrollToRowTop(bubble.closest(".msg-row"));
  if (!settings.pseudoStreaming) { bubble.innerHTML = renderMarkdown(fullText); anchor(); return; }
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
    }
  }, 16);
  bubble.addEventListener("pointerdown", function tap() {
    if (!bubble.classList.contains("streaming")) return;
    clearInterval(streamTimer); streamTimer = null;
    bubble.classList.remove("streaming");
    bubble.innerHTML = renderMarkdown(fullText);
    anchor();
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
  if (sys) turns.push({ role: "system", content: sys });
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
  try {
    const raw = await requestChatCompletion(service, model, turns);
    const reply = stripEmotionTags(raw);
    const am = { id: uid("m"), role: "assistant", content: reply, createdAt: Date.now() };
    currentConv.messages.push(am);
    const row = bubbleEl(am);
    messagesEl.appendChild(row);
    streamInto(row.querySelector(".bubble"), reply);
    fadeChar();
    setStatus("");
    await persistConversation();
    renderHistory();
  } catch (e) {
    setStatus("");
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
function openDrawer() { $("drawer").hidden = false; $("drawerBackdrop").hidden = false; renderHistory(); }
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
      if (full) { stopStreaming(); currentConv = full; renderMessages(); }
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

/* ================= Init ================= */
(async function init() {
  await loadState();
  renderStage();
  startNewChat();
  updateQuotaLabel();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
})();
