"use strict";
/* Live2D取り込み試作 v2
   目的は1つだけ: iPhoneでZIPを取り込み、展開・テクスチャ縮小・
   IndexedDB保存・再起動後のLive2D表示が成立するかを実証すること。
   チャット機能は持たない。現行PWAとは別のDB名・別の場所で動く。
   モデルデータは端末内IndexedDBだけに保存し、どこにも送信しない。 */

const PROTOTYPE_VERSION = "v2";
const DB_NAME = "ai-chat-room-live2d-prototype";
const DB_VERSION = 1;
const STORE = "files";
const META_KEY = "__meta__";

/* Ice Girl固定。ZIPの中から必要なファイルだけを取り出す。
   表情ファイル(.exp3.json)は使わない(表情はパラメータで組み立てる方式のため)。
   そのため中国語ファイル名の文字化けは問題にならない。 */
const REQUIRED_FILES = [
  "IceGirl.moc3",
  "texture_00.png",
  "texture_01.png",
  "texture_02.png",
  "texture_03.png",
  "DaiJi.motion3.json",
  "MeiYan.motion3.json",
];
const OPTIONAL_FILES = ["IceGirl.physics3.json", "IceGirl.cdi3.json"];
/* スペース版で実証済みの縮小サイズ。8192のままでは読み込み停止+発熱する。 */
const TEXTURE_MAX_EDGE = {
  "texture_00.png": 4096,
  "texture_01.png": 2048,
  "texture_02.png": 2048,
  "texture_03.png": 2048,
};
const CDN_SCRIPTS = [
  "https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js",
  "https://cdn.jsdelivr.net/npm/pixi.js@6.5.10/dist/browser/pixi.min.js",
  "https://cdn.jsdelivr.net/npm/pixi-live2d-display@0.4.0/dist/cubism4.min.js",
];
/* 小物は全てオフ固定(スペース版の実測値。王冠・羽は1で非表示、他は0)。
   表情スイッチも通常顔へ固定する(顔黒Param32などが初期値で残らないように)。 */
const ACCESSORY_FORCED = [
  ["Param40", 1], ["Param41", 1], ["Param53", 0], ["Param51", 0],
  ["ShouBing", 0], ["JiaJu", 0], ["ParamHairFront6", 0],
  ["ParamHairFront7", 0], ["Param35", 0], ["WaiZui", 0],
  ["Param31", 0], ["Param32", 0], ["Param33", 0], ["Param34", 0],
  ["Param36", 0], ["Param37", 0], ["Param42", 0], ["Param44", 0],
  ["Param50", 0], ["Param52", 0], ["JingYa", 0],
];

/* ================= ログ・表示 ================= */
const $ = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);
function log(message) {
  const line = `[${new Date().toLocaleTimeString("ja-JP", { hour12: false })}] ${message}`;
  if (typeof console !== "undefined") console.log(line);
  const el = $("log");
  if (el) {
    el.textContent += (el.textContent ? "\n" : "") + line;
    el.scrollTop = el.scrollHeight;
  }
}
function setStatus(text) {
  const el = $("status");
  if (el) el.textContent = text;
}
function fmtBytes(n) {
  if (!Number.isFinite(n)) return "?";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
function fmtMs(ms) {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}秒`;
}

/* ================= IndexedDB ================= */
let dbPromise = null;
function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: "name" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function idb(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });
}
const idbPut = (record) => idb("readwrite", (os) => os.put(record));
const idbGetAll = () => idb("readonly", (os) => os.getAll());
const idbClear = () => idb("readwrite", (os) => os.clear());

async function loadStoredModel() {
  const records = (await idbGetAll()) || [];
  const meta = records.find((r) => r.name === META_KEY);
  if (!meta || !meta.complete) return null;
  const files = new Map();
  for (const r of records) {
    if (r.name !== META_KEY && r.blob) files.set(r.name, r.blob);
  }
  for (const name of REQUIRED_FILES) {
    if (!files.has(name)) return null;
  }
  return { meta, files };
}

/* ================= ZIP展開(外部ライブラリなし) ================= */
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
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

function parseZipDirectory(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  // End of central directory record を末尾から探す(コメント最大64KB)。
  let eocd = -1;
  const minPos = Math.max(0, buffer.byteLength - 22 - 65536);
  for (let i = buffer.byteLength - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("ZIPファイルとして読み取れませんでした");
  const count = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (count === 0xffff || cdOffset === 0xffffffff) {
    throw new Error("ZIP64形式には対応していません");
  }
  const entries = [];
  let pos = cdOffset;
  const decoder = new TextDecoder("utf-8");
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buffer.byteLength || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error("ZIPの目次が壊れています");
    }
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const crc = view.getUint32(pos + 16, true);
    const compSize = view.getUint32(pos + 20, true);
    const size = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    entries.push({ name, flags, method, crc, compSize, size, localOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("このブラウザはZIP展開(DecompressionStream)に対応していません");
  }
  const body = new Response(bytes).body;
  if (!body || typeof body.pipeThrough !== "function") {
    throw new Error("このブラウザはZIP展開(ReadableStream)に対応していません");
  }
  const stream = body.pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function extractEntry(buffer, entry) {
  const view = new DataView(buffer);
  const pos = entry.localOffset;
  if (pos + 30 > buffer.byteLength || view.getUint32(pos, true) !== 0x04034b50) {
    throw new Error(`ZIP内の位置が壊れています: ${entry.name}`);
  }
  if (entry.flags & 0x1) throw new Error("暗号化ZIPには対応していません");
  const nameLen = view.getUint16(pos + 26, true);
  const extraLen = view.getUint16(pos + 28, true);
  const dataStart = pos + 30 + nameLen + extraLen;
  const comp = new Uint8Array(buffer, dataStart, entry.compSize);
  let data;
  if (entry.method === 0) data = comp.slice();
  else if (entry.method === 8) data = await inflateRaw(comp.slice());
  else throw new Error(`未対応のZIP圧縮方式です(method=${entry.method})`);
  if (data.length !== entry.size) {
    throw new Error(`展開サイズが合いません: ${entry.name}`);
  }
  if (crc32(data) !== entry.crc) {
    throw new Error(`CRCが合いません(ファイル破損の疑い): ${entry.name}`);
  }
  return data;
}

function baseName(path) {
  const clean = path.replace(/\\/g, "/");
  return clean.slice(clean.lastIndexOf("/") + 1);
}

/* ZIPから必要なファイルだけを取り出す。戻り値: Map<ファイル名, Uint8Array> */
async function unzipIceGirl(file, onStep) {
  const buffer = await file.arrayBuffer();
  const entries = parseZipDirectory(buffer);
  const wanted = new Set([...REQUIRED_FILES, ...OPTIONAL_FILES]);
  const picked = new Map();
  for (const entry of entries) {
    const path = entry.name.replace(/\\/g, "/");
    if (path.endsWith("/") || path.includes("__MACOSX/")) continue;
    const name = baseName(path);
    if (name.startsWith("._") || !wanted.has(name)) continue;
    const prev = picked.get(name);
    // 同名が複数あれば浅い階層のものを優先する。
    if (!prev || path.split("/").length < prev.name.split("/").length) {
      picked.set(name, entry);
    }
  }
  const missing = REQUIRED_FILES.filter((n) => !picked.has(n));
  if (missing.length) {
    throw new Error(`Ice GirlのZIPではないようです。足りないファイル: ${missing.join(", ")}`);
  }
  const out = new Map();
  for (const name of [...REQUIRED_FILES, ...OPTIONAL_FILES]) {
    const entry = picked.get(name);
    if (!entry) continue;
    if (onStep) onStep(`展開中: ${name} (${fmtBytes(entry.size)})`);
    out.set(name, await extractEntry(buffer, entry));
  }
  // 中身の最低限の検証。
  const moc = out.get("IceGirl.moc3");
  if (String.fromCharCode(...moc.subarray(0, 4)) !== "MOC3") {
    throw new Error("IceGirl.moc3 の中身が想定と違います");
  }
  for (const name of Object.keys(TEXTURE_MAX_EDGE)) {
    const png = out.get(name);
    if (!(png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47)) {
      throw new Error(`${name} がPNGではありません`);
    }
  }
  for (const name of ["DaiJi.motion3.json", "MeiYan.motion3.json", ...OPTIONAL_FILES]) {
    if (out.has(name)) JSON.parse(new TextDecoder().decode(out.get(name)));
  }
  return out;
}

/* ================= テクスチャ縮小 ================= */
function pngSize(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/* 縮小結果の色チェック。小さくサンプリングして、不透明部分の平均色を見る。
   v1ではiPhone実機でテクスチャが真っ黒に潰れて保存された(保存サイズも
   異常に小さかった)ため、黒潰れを検出したら別の縮小方法へ切り替える。
   texture_01/02はほぼ透明でサンプルが取れないので判定対象外。 */
function sampleAverageColor(canvas) {
  const sample = document.createElement("canvas");
  sample.width = 96;
  sample.height = 96;
  const ctx = sample.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, 96, 96);
  const data = ctx.getImageData(0, 0, 96, 96).data;
  let count = 0;
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] > 200) {
      count++;
      r += data[i]; g += data[i + 1]; b += data[i + 2];
    }
  }
  sample.width = 0;
  sample.height = 0;
  if (!count) return { count: 0, avg: [0, 0, 0], black: false };
  const avg = [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
  return { count, avg, black: count >= 50 && avg[0] + avg[1] + avg[2] < 30 };
}

async function drawToCanvas(source, targetW, targetH) {
  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvasが使えません");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, targetW, targetH);
  return canvas;
}

function canvasToPng(canvas, name) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error(`${name} の縮小に失敗しました`))),
      "image/png",
    );
  });
}

/* 縮小方法を順に試し、色が残っている最初の結果を採用する。
   1) img要素でデコード(現行PWAの画像取り込みで実績のある経路)
   2) createImageBitmap(原寸デコード)
   3) createImageBitmap(resize指定。v1で黒潰れした疑いのある経路) */
async function shrinkTexture(name, bytes, maxEdge) {
  const { width, height } = pngSize(bytes);
  const blob = new Blob([bytes], { type: "image/png" });
  const longEdge = Math.max(width, height);
  if (longEdge <= maxEdge) {
    return { blob, width, height, shrunk: false };
  }
  const scale = maxEdge / longEdge;
  const targetW = Math.round(width * scale);
  const targetH = Math.round(height * scale);

  const methods = [
    ["img", async () => {
      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = () => reject(new Error("画像デコード失敗"));
          img.src = url;
        });
        if (img.decode) { try { await img.decode(); } catch { /* onload済みなら続行 */ } }
        return { source: img, close: () => URL.revokeObjectURL(url) };
      } catch (e) {
        URL.revokeObjectURL(url);
        throw e;
      }
    }],
    ["bitmap", async () => {
      const bmp = await createImageBitmap(blob);
      return { source: bmp, close: () => bmp.close && bmp.close() };
    }],
    ["bitmap-resize", async () => {
      const bmp = await createImageBitmap(blob, {
        resizeWidth: targetW,
        resizeHeight: targetH,
        resizeQuality: "high",
      });
      return { source: bmp, close: () => bmp.close && bmp.close() };
    }],
  ];

  const failures = [];
  for (const [methodName, decode] of methods) {
    let decoded = null;
    let canvas = null;
    try {
      decoded = await decode();
      canvas = await drawToCanvas(decoded.source, targetW, targetH);
      const check = sampleAverageColor(canvas);
      if (check.black) {
        failures.push(`${methodName}: 黒潰れ検出(平均RGB ${check.avg.join(",")})`);
        continue;
      }
      const out = await canvasToPng(canvas, name);
      return {
        blob: out, width: targetW, height: targetH, shrunk: true,
        fromW: width, fromH: height, method: methodName, avg: check.avg,
        sampleCount: check.count,
      };
    } catch (e) {
      failures.push(`${methodName}: ${e.message}`);
    } finally {
      if (canvas) { canvas.width = 0; canvas.height = 0; }
      if (decoded) decoded.close();
    }
  }
  throw new Error(`${name} の縮小で色が残りませんでした(${failures.join(" / ")})`);
}

/* ================= 取り込み ================= */
async function importZip(file) {
  const started = performance.now();
  log(`ZIP選択: ${file.name} (${fmtBytes(file.size)})`);
  const extracted = await unzipIceGirl(file, (msg) => log(msg));
  log(`展開完了: ${extracted.size}ファイル / ${fmtMs(performance.now() - started)}`);

  const records = [];
  let total = 0;
  for (const [name, bytes] of extracted) {
    let blob;
    if (TEXTURE_MAX_EDGE[name]) {
      const t0 = performance.now();
      const r = await shrinkTexture(name, bytes, TEXTURE_MAX_EDGE[name]);
      blob = r.blob;
      log(
        r.shrunk
          ? `縮小: ${name} ${r.fromW}x${r.fromH} → ${r.width}x${r.height} / ${fmtBytes(bytes.length)} → ${fmtBytes(blob.size)} / 方式=${r.method} 平均RGB=${r.avg ? r.avg.join(",") : "-"} / ${fmtMs(performance.now() - t0)}`
          : `そのまま: ${name} ${r.width}x${r.height} / ${fmtBytes(blob.size)}`,
      );
    } else {
      const type = name.endsWith(".json") ? "application/json" : "application/octet-stream";
      blob = new Blob([bytes], { type });
      log(`保存対象: ${name} (${fmtBytes(blob.size)})`);
    }
    records.push({ name, blob });
    total += blob.size;
  }

  // 途中で止まっても半端なモデルで起動しないよう、metaは最後に書く。
  await idbClear();
  for (const record of records) await idbPut(record);
  await idbPut({
    name: META_KEY,
    complete: true,
    importedAt: new Date().toISOString(),
    totalBytes: total,
    files: records.map((r) => r.name),
  });
  if (navigator.storage && navigator.storage.persist) {
    try {
      const granted = await navigator.storage.persist();
      log(`永続ストレージ要求: ${granted ? "許可" : "未許可(消える可能性あり)"}`);
    } catch {
      log("永続ストレージ要求: 判定できませんでした");
    }
  }
  log(`保存完了: 合計 ${fmtBytes(total)} / 全体 ${fmtMs(performance.now() - started)}`);
  return total;
}

/* ================= Live2D表示 ================= */
let pixiApp = null;
let liveModel = null;
let rafId = 0;
let mode = "none"; // none | live2d | 2d
let winkUntil = 0;
let busy = false;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = src;
    el.async = true;
    const timer = setTimeout(() => reject(new Error(`読み込み時間切れ: ${src}`)), 30000);
    el.onload = () => { clearTimeout(timer); resolve(); };
    el.onerror = () => { clearTimeout(timer); reject(new Error(`読み込み失敗: ${src}`)); };
    document.head.appendChild(el);
  });
}

async function ensureRuntime() {
  if (window.PIXI && window.PIXI.live2d && window.Live2DCubismCore) return;
  for (const src of CDN_SCRIPTS) {
    const t0 = performance.now();
    await loadScript(src);
    log(`エンジン読み込み: ${src.split("/").pop()} / ${fmtMs(performance.now() - t0)}`);
  }
  if (!window.PIXI || !window.PIXI.live2d || !window.Live2DCubismCore) {
    throw new Error("Live2Dエンジンの初期化に失敗しました");
  }
}

function buildSettingsJson(files) {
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
  // pixi-live2d-displayのFileLoaderは webkitRelativePath で対応付けする。
  Object.defineProperty(file, "webkitRelativePath", { value: `IceGirl/${name}` });
  return file;
}

function setParam(core, id, value) {
  try { core.setParameterValueById(id, value); } catch { /* 無いパラメータは無視 */ }
}

async function startLive2D(stored) {
  const started = performance.now();
  await ensureRuntime();
  const PIXI = window.PIXI;
  const stage = $("stage");
  const host = $("canvasHost");

  PIXI.live2d.Live2DModel.registerTicker(PIXI.Ticker);
  pixiApp = new PIXI.Application({
    backgroundAlpha: 0,
    antialias: true,
    autoDensity: true,
    resolution: Math.min(window.devicePixelRatio || 1, 2),
    resizeTo: stage,
  });
  host.appendChild(pixiApp.view);
  try {
    pixiApp.ticker.stop();
    pixiApp.ticker.autoStart = false;
  } catch { /* noop */ }

  const files = [];
  for (const [name, blob] of stored.files) files.push(toModelFile(name, blob));
  const settingsBlob = new Blob([JSON.stringify(buildSettingsJson(stored.files))], {
    type: "application/json",
  });
  files.push(toModelFile("IceGirl.model3.json", settingsBlob));

  liveModel = await PIXI.live2d.Live2DModel.from(files, {
    autoInteract: false,
    autoUpdate: false,
  });
  const baseWidth = liveModel.width;
  const baseHeight = liveModel.height;
  liveModel.anchor.set(0.5, 0.5);
  pixiApp.stage.addChild(liveModel);

  const fit = () => {
    if (!pixiApp || !liveModel) return;
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    if (w <= 0 || h <= 0 || baseWidth <= 0) return;
    // スペース版と同じ大きめ表示。試作は下にパネルがある分、顔を少し下げる。
    const scale = (w / baseWidth) * 1.92;
    liveModel.scale.set(scale);
    const dispH = baseHeight * scale;
    const top = h * 0.22 - dispH * 0.115;
    liveModel.x = w * 0.5;
    liveModel.y = top + dispH / 2;
  };
  fit();
  window.addEventListener("resize", fit);
  liveModel.once("destroy", () => window.removeEventListener("resize", fit));

  // まばたき補助+小物オフ固定(スペース版と同じ方式)。
  let lastBlink = performance.now();
  const applyForced = () => {
    const core = liveModel && liveModel.internalModel && liveModel.internalModel.coreModel;
    if (!core) return;
    for (const [id, value] of ACCESSORY_FORCED) setParam(core, id, value);
  };
  try {
    liveModel.internalModel.on("afterMotionUpdate", () => {
      const im = liveModel.internalModel;
      const now = performance.now();
      if (im.eyeBlink && now >= winkUntil) {
        const dt = Math.min((now - lastBlink) / 1000, 0.1);
        lastBlink = now;
        let playing = true;
        try {
          playing = !(im.motionManager && im.motionManager.isFinished());
        } catch { /* noop */ }
        if (playing) {
          try { im.eyeBlink.updateParameters(im.coreModel, dt); } catch { /* noop */ }
        }
      } else {
        lastBlink = now;
      }
      applyForced();
    });
    liveModel.internalModel.on("beforeModelUpdate", () => {
      applyForced();
      const core = liveModel.internalModel.coreModel;
      const now = performance.now();
      // 待機中のごく弱い揺れ。ウインク中はモーションに任せる。
      setParam(core, "ParamAngleX", Math.sin(now * 0.00035) * 2.2);
      setParam(core, "ParamAngleY", Math.cos(now * 0.00027) * 1.4);
      setParam(core, "ParamEyeBallX", Math.sin(now * 0.00045) * 0.14);
      setParam(core, "ParamEyeBallY", Math.cos(now * 0.00033) * 0.05);
      if (now >= winkUntil) {
        setParam(core, "ParamAngleZ", Math.sin(now * 0.00021 + 1.3) * 1.6);
        setParam(core, "ParamMouthOpenY", 0);
      }
    });
  } catch { /* noop */ }

  try {
    const p = liveModel.motion("Idle", 0, 2);
    if (p && p.catch) p.catch(() => undefined);
  } catch { /* noop */ }

  // 30fps上限の自前ループ。画面が隠れたら止める。
  let lastRender = 0;
  const loop = (now) => {
    rafId = requestAnimationFrame(loop);
    if (!liveModel || !pixiApp || document.hidden) { lastRender = 0; return; }
    if (lastRender && now - lastRender < 1000 / 30 - 1.5) return;
    const dt = lastRender ? Math.min(now - lastRender, 100) : 1000 / 30;
    lastRender = now;
    try {
      liveModel.update(dt);
      pixiApp.render();
    } catch { /* noop */ }
  };
  rafId = requestAnimationFrame(loop);
  log(`Live2D表示開始: ${fmtMs(performance.now() - started)}`);
}

function stopLive2D() {
  cancelAnimationFrame(rafId);
  rafId = 0;
  try {
    if (pixiApp) pixiApp.destroy(true, { children: true });
  } catch { /* noop */ }
  pixiApp = null;
  liveModel = null;
  const host = $("canvasHost");
  if (host) host.textContent = "";
}

/* ================= 画面制御 ================= */
function refreshUi() {
  const hasModel = mode !== "none";
  $("toggleMode").disabled = busy || !hasModel;
  $("toggleMode").textContent = mode === "live2d" ? "2Dに切り替え" : "Live2Dに切り替え";
  $("wink").disabled = busy || mode !== "live2d";
  $("deleteModel").disabled = busy || !hasModel;
  $("modeLabel").textContent =
    mode === "live2d" ? "Live2Dモード" : mode === "2d" ? "2Dモード" : "未取り込み";
  $("placeholder").hidden = mode === "live2d";
  if (mode === "2d") {
    $("placeholderText").textContent = "2Dモード(試作では静止画なし)";
    document.querySelector(".placeholder-sub").textContent =
      "Live2Dに切り替えると保存済みモデルを読み直します";
  } else if (mode === "none") {
    $("placeholderText").textContent = "モデルはまだ取り込まれていません";
    document.querySelector(".placeholder-sub").textContent =
      "下のボタンから Ice Girl のZIPを選んでください";
  }
}

async function showLive2D() {
  const stored = await loadStoredModel();
  if (!stored) {
    mode = "none";
    setStatus("保存済みモデルがありません。ZIPを取り込んでください");
    refreshUi();
    return false;
  }
  setStatus("Live2Dを読み込み中…");
  stopLive2D();
  await startLive2D(stored);
  mode = "live2d";
  setStatus(`Live2D表示中(保存済み ${fmtBytes(stored.meta.totalBytes)})`);
  refreshUi();
  return true;
}

async function init() {
  const standalone =
    (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
    window.navigator.standalone === true;
  log(`試作 ${PROTOTYPE_VERSION} 起動 / ${standalone ? "ホーム画面(standalone)" : "ブラウザ表示"} / ${navigator.onLine ? "オンライン" : "オフライン"}`);
  window.addEventListener("online", () => log("オンラインになりました"));
  window.addEventListener("offline", () => log("オフラインになりました"));

  if ("serviceWorker" in navigator) {
    try {
      await navigator.serviceWorker.register("./sw.js", { scope: "./" });
      log("Service Worker登録OK(2回目以降のオフライン表示用)");
    } catch (e) {
      log(`Service Worker登録失敗: ${e.message}`);
    }
  }

  $("zipInput").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (!file || busy) return;
    busy = true;
    refreshUi();
    try {
      stopLive2D();
      mode = "none";
      setStatus("ZIPを取り込み中…(テクスチャ縮小に少し時間がかかります)");
      await importZip(file);
      await showLive2D();
      log("取り込み→表示まで成功。次は「再起動テスト」で保存が残るか確認してください");
    } catch (e) {
      console.error(e);
      setStatus(`取り込み失敗: ${e.message}`);
      log(`エラー: ${e.name}: ${e.message}`);
      mode = (await loadStoredModel()) ? "2d" : "none";
    } finally {
      busy = false;
      refreshUi();
    }
  });

  $("toggleMode").addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    refreshUi();
    try {
      if (mode === "live2d") {
        stopLive2D();
        mode = "2d";
        setStatus("2Dモード(WebGL停止済み)");
        log("2Dへ切替: Live2Dを破棄しました");
      } else {
        await showLive2D();
        log("Live2Dへ切替: 保存済みモデルを読み直しました");
      }
    } catch (e) {
      console.error(e);
      setStatus(`切替失敗: ${e.message}`);
      log(`エラー: ${e.name}: ${e.message}`);
      mode = "2d";
    } finally {
      busy = false;
      refreshUi();
    }
  });

  $("wink").addEventListener("click", () => {
    if (!liveModel) return;
    winkUntil = performance.now() + 4200;
    try {
      const p = liveModel.motion("Wink", 0, 3);
      if (p && p.catch) p.catch(() => undefined);
      log("ウインク再生");
      setTimeout(() => {
        if (liveModel) {
          try {
            const q = liveModel.motion("Idle", 0, 2);
            if (q && q.catch) q.catch(() => undefined);
          } catch { /* noop */ }
        }
      }, 4200);
    } catch (e) {
      log(`ウインク失敗: ${e.message}`);
    }
  });

  $("reloadPage").addEventListener("click", () => window.location.reload());

  $("deleteModel").addEventListener("click", async () => {
    if (busy) return;
    if (!window.confirm("保存済みモデルを削除しますか?(ZIPから入れ直せます)")) return;
    busy = true;
    refreshUi();
    try {
      stopLive2D();
      await idbClear();
      mode = "none";
      setStatus("モデルを削除しました");
      log("保存済みモデルを削除しました");
    } finally {
      busy = false;
      refreshUi();
    }
  });

  try {
    const stored = await loadStoredModel();
    if (stored) {
      log(`保存済みモデルあり: ${fmtBytes(stored.meta.totalBytes)} / 取り込み ${stored.meta.importedAt}`);
      await showLive2D();
      log("再起動後も保存済みモデルから表示できました");
    } else {
      mode = "none";
      setStatus("ZIPを取り込んでください");
      log("保存済みモデルなし");
    }
  } catch (e) {
    console.error(e);
    setStatus(`起動時エラー: ${e.message}`);
    log(`エラー: ${e.name}: ${e.message}`);
    mode = "2d";
  }
  refreshUi();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = { parseZipDirectory, unzipIceGirl, crc32, pngSize, buildSettingsJson };
}
