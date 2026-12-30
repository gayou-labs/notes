// 資料層：同一套介面，兩種後端
//  - 本機模式：資料存在這台裝置的瀏覽器（IndexedDB），用來試用
//  - 雲端模式：Firebase（Firestore），多裝置即時同步，離線也能用
import { firebaseConfig } from "./config.js";

// 預覽版（/notes/preview/）用獨立的測試資料，不會動到正式資料
export const IMAGE_CACHE = "notes-discuss-images"; // 討論附圖的快取
export const CHANNEL = import.meta.env.VITE_CHANNEL === "preview" ? "preview" : "main";
const NS = CHANNEL === "preview" ? "preview-" : "";

export const CLIENT_ID = Math.random().toString(36).slice(2, 10);
export const uid16 = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => (b % 36).toString(36)).join("");

/* ---------- 同步狀態（給畫面顯示） ---------- */
const statusListeners = new Set();
let inflight = 0;
let lastError = null;
export function onSyncStatus(cb) {
  statusListeners.add(cb);
  cb(syncStatus());
  return () => statusListeners.delete(cb);
}
export const pendingWrites = () => inflight;
function syncStatus() {
  return { inflight, online: navigator.onLine, error: lastError };
}
function emitStatus() {
  const s = syncStatus();
  statusListeners.forEach((cb) => cb(s));
}
window.addEventListener("online", emitStatus);
window.addEventListener("offline", emitStatus);
function track(p) {
  inflight++;
  emitStatus();
  return p
    .then((v) => {
      lastError = null;
      return v;
    })
    .catch((e) => {
      lastError = e?.message || String(e);
      console.error(e);
      throw e;
    })
    .finally(() => {
      inflight--;
      emitStatus();
    });
}

/* ---------- 本機模式：簡單的 IndexedDB 鍵值庫 ---------- */
// 測試用：本機模式加上 ?sim=A / ?sim=B，可以在同一個瀏覽器模擬兩台裝置（含離線）
const SIM = import.meta.env.VITE_LOCAL === "1" ? new URLSearchParams(location.search).get("sim") : null;
const LOCAL_DB = NS + "notes-local" + (SIM ? "-" + SIM : "");
function openDb(name) {
  return new Promise((res, rej) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function idb() {
  if (!idb.p) idb.p = openDb(LOCAL_DB);
  return idb.p;
}
async function dbAll(dbp) {
  const db = await dbp;
  return new Promise((res, rej) => {
    const out = {};
    const tx = db.transaction("kv").objectStore("kv").openCursor();
    tx.onsuccess = () => {
      const c = tx.result;
      if (c) {
        out[c.key] = c.value;
        c.continue();
      } else res(out);
    };
    tx.onerror = () => rej(tx.error);
  });
}
async function dbSet(dbp, key, val) {
  const db = await dbp;
  return new Promise((res, rej) => {
    const tx = db.transaction("kv", "readwrite");
    if (val === undefined) tx.objectStore("kv").delete(key);
    else tx.objectStore("kv").put(val, key);
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
}
async function dbGet(dbp, key) {
  const db = await dbp;
  return new Promise((res, rej) => {
    const r = db.transaction("kv").objectStore("kv").get(key);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const idbAll = () => dbAll(idb());

function createLocalBackend() {
  const data = { pages: {}, content: {}, files: {}, kv: {}, versions: {} };
  const subs = { pages: new Set(), content: new Map(), kv: new Map() };
  let ready;

  // ---- 模擬「雲端」：同一個瀏覽器裡共用的資料庫＋廣播 ----
  const server = SIM ? openDb("notes-sim-server") : null;
  const bc = SIM ? new BroadcastChannel("notes-sim") : null;
  let online = true;
  const queue = [];
  const sim = SIM ? (window.__sim = { device: SIM, online: () => online, setOnline: (v) => setOnline(v) }) : null;
  void sim;

  const load = async () => {
    const all = await idbAll();
    for (const [k, v] of Object.entries(all)) {
      const [col, ...rest] = k.split(":");
      if (data[col]) data[col][rest.join(":")] = v;
    }
    if (SIM && online) await pullAll(false, ["pages", "kv"]);
  };
  const persist = (col, id, val) => dbSet(idb(), `${col}:${id}`, val);
  const emitPages = () => {
    const list = Object.values(data.pages);
    subs.pages.forEach((cb) => cb(list));
  };
  const emitDoc = (map, col, id, meta) => (map.get(id) || new Set()).forEach((cb) => cb(data[col][id] ?? null, meta));
  const emitAny = (col, id, meta) => {
    if (col === "pages") emitPages();
    else if (col === "content") emitDoc(subs.content, "content", id, meta);
    else if (col === "kv") emitDoc(subs.kv, "kv", id, meta);
  };

  // 寫入：先改本機，再送到「雲端」（離線時排隊，連上後依序送出＝和 Firestore 一樣後寫的贏）
  const send = async (col, id, val) => {
    if (!SIM) return;
    if (!online) return queue.push([col, id, val]);
    await dbSet(server, `${col}:${id}`, val);
    bc.postMessage({ col, id });
  };
  const write = (col, id, val, meta) => {
    if (val === undefined) delete data[col][id];
    else data[col][id] = val;
    emitAny(col, id, meta);
    return track(Promise.all([persist(col, id, val), send(col, id, val)]));
  };
  // 從「雲端」拿最新的資料，有變的通知畫面
  const pullOne = async (col, id) => {
    const val = await dbGet(server, `${col}:${id}`);
    if (JSON.stringify(val) === JSON.stringify(data[col][id])) return false;
    if (val === undefined) delete data[col][id];
    else data[col][id] = val;
    await persist(col, id, val);
    return true;
  };
  // 跟 Firestore 一樣：頁面清單、設定一直在同步；頁面內容只有「正在看」的才會更新
  const watching = (col, id) => col !== "content" || !!subs.content.get(id)?.size;
  async function pullAll(emit = true, cols = null) {
    const all = await dbAll(server);
    const keys = new Set(Object.keys(all));
    for (const col of Object.keys(data)) for (const id of Object.keys(data[col])) keys.add(`${col}:${id}`);
    for (const k of keys) {
      const [col, ...rest] = k.split(":");
      const id = rest.join(":");
      if (!data[col] || (cols && !cols.includes(col)) || !watching(col, id)) continue;
      if ((await pullOne(col, id)) && emit) emitAny(col, id, { pending: false, fromCache: false });
    }
    // 原本離線時讀不到的頁面：雲端確認過了
    if (emit) for (const [id, set] of subs.content) if (!(id in data.content)) set.forEach((cb) => cb(null, { pending: false, fromCache: false }));
  }
  async function setOnline(v) {
    online = v;
    emitStatus();
    if (!v) return;
    while (queue.length) {
      const [col, id, val] = queue.shift();
      await dbSet(server, `${col}:${id}`, val);
      bc.postMessage({ col, id });
    }
    await pullAll(true);
  }
  if (bc)
    bc.onmessage = async (e) => {
      if (!online) return;
      const { col, id } = e.data;
      if (data[col] && watching(col, id) && (await pullOne(col, id))) emitAny(col, id, { pending: false, fromCache: false });
    };

  return {
    mode: "local",
    async init(onUser) {
      ready = load();
      await ready;
      onUser({ uid: "local", name: "本機", email: "" });
    },
    async signIn() {},
    async signOut({ clear = false } = {}) {
      if (clear) await clearDeviceStorage();
    },
    subscribePages(cb) {
      subs.pages.add(cb);
      ready.then(() => cb(Object.values(data.pages)));
      return () => subs.pages.delete(cb);
    },
    putPage(meta) {
      return write("pages", meta.id, { ...(data.pages[meta.id] || {}), ...meta });
    },
    async removePage(id) {
      await Promise.all([write("pages", id, undefined), write("content", id, undefined)]);
    },
    subscribeContent(id, cb) {
      if (!subs.content.has(id)) subs.content.set(id, new Set());
      subs.content.get(id).add(cb);
      ready.then(async () => {
        const local = data.content[id];
        if (!SIM) return cb(local ?? null, { pending: false, fromCache: false });
        if (local !== undefined) cb(local, { pending: false, fromCache: true });
        if (!online) {
          if (local === undefined) cb(null, { pending: false, fromCache: true });
          return;
        }
        const changed = await pullOne("content", id);
        if (changed || local === undefined) cb(data.content[id] ?? null, { pending: false, fromCache: false });
      });
      return () => subs.content.get(id)?.delete(cb);
    },
    putContent(id, val) {
      return write("content", id, val, { pending: true, fromCache: false });
    },
    async getContent(id) {
      await ready;
      if (SIM && online) await pullOne("content", id);
      else if (SIM && !(id in data.content)) throw new Error("離線中，這台裝置沒有這一頁的資料");
      return data.content[id] ?? null;
    },
    async getContentFromServer(id) {
      await ready;
      if (SIM && !online) throw new Error("離線中，讀不到雲端的資料");
      if (SIM) await pullOne("content", id);
      return data.content[id] ?? null;
    },
    async getAllContent() {
      await ready;
      return { ...data.content };
    },
    putFile(id, val) {
      return write("files", id, val);
    },
    removeFile(id) {
      return write("files", id, undefined);
    },
    async getFile(id) {
      await ready;
      if (SIM && online && !(id in data.files)) await pullOne("files", id);
      return data.files[id] ?? null;
    },
    async getAllFiles() {
      await ready;
      return { ...data.files };
    },
    subscribeKV(key, cb) {
      if (!subs.kv.has(key)) subs.kv.set(key, new Set());
      subs.kv.get(key).add(cb);
      ready.then(() => cb(data.kv[key] ?? null));
      return () => subs.kv.get(key)?.delete(cb);
    },
    putKV(key, val) {
      return write("kv", key, val);
    },
    removeKV(key) {
      return write("kv", key, undefined);
    },
    async getKV(key) {
      await ready;
      if (SIM && online) await pullOne("kv", key);
      return data.kv[key] ?? null;
    },
    async getAllKV() {
      await ready;
      return { ...data.kv };
    },
    // 每頁的版本紀錄
    putVersion(pageId, v) {
      const id = `${pageId}__${v.at}`;
      return write("versions", id, { ...v, id, pageId });
    },
    async listVersions(pageId) {
      await ready;
      if (SIM && online) await pullAll(false, ["versions"]);
      return Object.values(data.versions)
        .filter((v) => v.pageId === pageId)
        .sort((a, b) => b.at - a.at);
    },
    removeVersion(id) {
      return write("versions", id, undefined);
    },
  };
}

/* ---------- 雲端模式：Firebase ---------- */
async function createFirebaseBackend() {
  const { initializeApp } = await import("firebase/app");
  const A = await import("firebase/auth");
  const F = await import("firebase/firestore");

  const app = initializeApp(firebaseConfig);
  const auth = A.getAuth(app);
  let db;
  try {
    db = F.initializeFirestore(app, {
      ignoreUndefinedProperties: true,
      localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }),
    });
  } catch (e) {
    console.warn("離線快取無法啟用，改用一般模式", e);
    db = F.getFirestore(app);
  }
  let uid = null;
  const col = (name, ns = NS) => F.collection(db, "users", uid, ns + name);
  const ref = (name, id, ns = NS) => F.doc(db, "users", uid, ns + name, id);
  // Firestore 的文件 ID 不能有斜線
  const safe = (id) => String(id).replace(/\//g, "_");

  const docsToMap = async (name) => {
    const snap = await F.getDocs(col(name));
    const out = {};
    snap.forEach((d) => (out[d.id] = d.data()));
    return out;
  };

  return {
    mode: "cloud",
    init(onUser) {
      A.onAuthStateChanged(auth, (u) => {
        uid = u ? u.uid : null;
        onUser(u ? { uid: u.uid, name: u.displayName, email: u.email, photo: u.photoURL } : null);
      });
    },
    async signIn() {
      const provider = new A.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      await A.signInWithPopup(auth, provider);
    },
    // clear：一起清掉這台裝置上的筆記快取、GitHub 鑰匙等（公司或公用電腦用）
    async signOut({ clear = false } = {}) {
      await A.signOut(auth);
      if (!clear) return;
      try {
        await F.terminate(db);
        await F.clearIndexedDbPersistence(db);
      } catch (e) {
        console.warn("清除離線快取時出錯，改用刪除資料庫的方式", e);
      }
      await clearDeviceStorage();
    },
    subscribePages(cb) {
      return F.onSnapshot(
        col("pages"),
        (snap) => cb(snap.docs.map((d) => d.data())),
        (e) => {
          lastError = e.message;
          emitStatus();
        },
      );
    },
    putPage(meta) {
      return track(F.setDoc(ref("pages", meta.id), meta, { merge: true }));
    },
    async removePage(id) {
      await track(Promise.all([F.deleteDoc(ref("pages", id)), F.deleteDoc(ref("content", id))]));
    },
    // fromCache：資料是不是只來自這台裝置的快取（離線、還沒跟雲端確認過）
    // 只在內容改變、或第一次跟雲端確認時通知，自己存檔被雲端確認這種「只有狀態改變」不通知
    subscribeContent(id, cb) {
      let lastKey = null;
      let lastFromCache = true;
      return F.onSnapshot(
        ref("content", id),
        { includeMetadataChanges: true },
        (snap) => {
          const data = snap.exists() ? snap.data() : null;
          const fromCache = snap.metadata.fromCache;
          const key = data ? `${data.ver || ""}|${data.savedAt || ""}|${data.clientId || ""}|${(data.body || "").length}` : "null";
          if (lastKey !== null && key === lastKey && !(lastFromCache && !fromCache)) return;
          lastKey = key;
          lastFromCache = fromCache;
          cb(data, { pending: snap.metadata.hasPendingWrites, fromCache });
        },
        (e) => {
          lastError = e.message;
          emitStatus();
        },
      );
    },
    putContent(id, val) {
      return track(F.setDoc(ref("content", id), val));
    },
    async getContent(id) {
      const s = await F.getDoc(ref("content", id));
      return s.exists() ? s.data() : null;
    },
    // 一定要從雲端讀（離線時會失敗），匯入 AI 建議這種「改之前要先看最新內容」的動作用
    async getContentFromServer(id) {
      const s = await F.getDocFromServer(ref("content", id));
      return s.exists() ? s.data() : null;
    },
    getAllContent: () => docsToMap("content"),
    // 每頁的版本紀錄
    putVersion(pageId, v) {
      const id = `${safe(pageId)}__${v.at}`;
      return track(F.setDoc(ref("versions", id), { ...v, id, pageId }));
    },
    async listVersions(pageId) {
      const snap = await F.getDocs(F.query(col("versions"), F.where("pageId", "==", pageId)));
      return snap.docs.map((d) => d.data()).sort((a, b) => b.at - a.at);
    },
    removeVersion(id) {
      return track(F.deleteDoc(ref("versions", safe(id))));
    },
    putFile(id, val) {
      return track(F.setDoc(ref("files", safe(id)), val));
    },
    removeFile(id) {
      return track(F.deleteDoc(ref("files", safe(id))));
    },
    async getFile(id) {
      const s = await F.getDoc(ref("files", safe(id)));
      return s.exists() ? s.data() : null;
    },
    getAllFiles: () => docsToMap("files"),
    subscribeKV(key, cb) {
      return F.onSnapshot(ref("kv", safe(key)), (snap) =>
        cb(snap.exists() ? snap.data().value : null, { pending: snap.metadata.hasPendingWrites }),
      );
    },
    putKV(key, val) {
      return track(F.setDoc(ref("kv", safe(key)), { value: val, savedAt: Date.now() }));
    },
    removeKV(key) {
      return track(F.deleteDoc(ref("kv", safe(key))));
    },
    async getKV(key) {
      const s = await F.getDoc(ref("kv", safe(key)));
      return s.exists() ? s.data().value : null;
    },
    async getAllKV() {
      const m = await docsToMap("kv");
      return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.value]));
    },
    // 預覽版專用：把正式版的資料複製一份過來測試（只讀正式資料，不會改它）
    async copyFromMain(onProgress) {
      if (!NS) return;
      let n = 0;
      for (const name of ["pages", "content", "files", "kv"]) {
        const snap = await F.getDocs(col(name, ""));
        for (const d of snap.docs) {
          await F.setDoc(ref(name, d.id), d.data());
          onProgress?.(++n);
        }
      }
      return n;
    },
  };
}

export const cloudConfigured = !!(firebaseConfig && firebaseConfig.apiKey) && import.meta.env.VITE_LOCAL !== "1"; // VITE_LOCAL=1：測試用本機模式
export const store = cloudConfigured ? await createFirebaseBackend() : createLocalBackend();
if (import.meta.env.VITE_LOCAL === "1") window.__store = store; // 只有測試用的本機版本才有

/* ---------- 備份：匯出 / 匯入 ---------- */
export async function exportAll(pages) {
  const [content, files, kv] = await Promise.all([store.getAllContent(), store.getAllFiles(), store.getAllKV()]);
  return { app: "notes", version: 1, exportedAt: new Date().toISOString(), pages, content, files, kv };
}
export async function importAll(obj) {
  if (!obj || obj.app !== "notes") throw new Error("這不是筆記工具的備份檔");
  for (const p of obj.pages || []) await store.putPage(p);
  for (const [id, v] of Object.entries(obj.content || {})) await store.putContent(id, v);
  for (const [id, v] of Object.entries(obj.files || {})) await store.putFile(id, v);
  for (const [k, v] of Object.entries(obj.kv || {})) await store.putKV(k, v);
}

/* ---------- 圖片：壓縮後存進資料庫（不需要付費的檔案儲存） ---------- */
const MAX_BYTES = 700 * 1024; // Firestore 單筆上限 1 MiB，base64 會變大約 1.33 倍
export async function compressImage(file) {
  if (file.type === "image/gif" || file.type === "image/svg+xml") {
    if (file.size > MAX_BYTES) throw new Error("GIF/SVG 圖片太大（上限約 700KB）");
    return { data: await blobToDataURL(file), mime: file.type };
  }
  const img = await createImageBitmap(file);
  let maxSide = 1800;
  let quality = 0.85;
  for (let i = 0; i < 8; i++) {
    const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * scale);
    c.height = Math.round(img.height * scale);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, "image/webp", quality));
    if (blob && blob.size <= MAX_BYTES) return { data: await blobToDataURL(blob), mime: "image/webp", w: c.width, h: c.height };
    if (quality > 0.6) quality -= 0.1;
    else maxSide = Math.round(maxSide * 0.8);
  }
  throw new Error("圖片壓縮後仍然太大");
}
export function blobToDataURL(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}
const fileCache = new Map();
export async function resolveFile(url) {
  if (!url?.startsWith("nf://")) return url;
  const id = url.slice(5);
  if (!fileCache.has(id)) {
    fileCache.set(
      id,
      store.getFile(id).then((f) => {
        if (!f) throw new Error("找不到圖片");
        return f.data;
      }),
    );
  }
  try {
    return await fileCache.get(id);
  } catch (e) {
    fileCache.delete(id);
    return "";
  }
}
export async function uploadImage(file) {
  const id = "img-" + uid16();
  const val = await compressImage(file);
  fileCache.set(id, Promise.resolve(val.data));
  store.putFile(id, { ...val, name: file.name, savedAt: Date.now() }).catch(() => {});
  return "nf://" + id;
}

/* ---------- 單筆資料的大小上限（Firestore 每筆約 1MB；中文一個字佔 3 個位元組） ---------- */
export const byteSize = (str) => new Blob([str || ""]).size;
const warned = new Set();
export function warnIfLarge(id, body, what = "這一頁") {
  const n = byteSize(body);
  if (n > 1_040_000) {
    if (!warned.has(id + ":over")) alert(`${what}的內容已經超過上限（約 1MB），這次的修改存不進雲端。請把一部分內容搬到新的子頁面。`);
    warned.add(id + ":over");
    return "over";
  }
  if (n > 850_000 && !warned.has(id)) {
    warned.add(id);
    alert(`${what}的內容快到上限了（目前約 ${Math.round(n / 1024)}KB，上限約 1MB）。建議把一部分內容拆成子頁面。`);
  }
  return n > 850_000 ? "near" : "ok";
}

/* ---------- 清掉這台裝置上的所有筆記資料（登出時可選） ---------- */
export async function clearDeviceStorage() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith("notes-") || k.startsWith("prod-schedule")) localStorage.removeItem(k);
  } catch {}
  try {
    sessionStorage.clear();
  } catch {}
  await globalThis.caches?.delete(IMAGE_CACHE).catch(() => {});
  // 筆記的離線快取（Firebase）和本機試用資料
  const del = (name) =>
    new Promise((res) => {
      const r = indexedDB.deleteDatabase(name);
      r.onsuccess = r.onerror = r.onblocked = () => res();
    });
  try {
    const list = indexedDB.databases ? await indexedDB.databases() : [];
    for (const d of list) if (d.name && (d.name.startsWith("firestore/") || d.name.includes("notes-local") || d.name.startsWith("firebase"))) await del(d.name);
  } catch {}
  await del(LOCAL_DB);
}

/* ---------- 雲端模式下，把之前本機試用的資料搬上去 ---------- */
export async function readLocalData() {
  try {
    const all = await idbAll();
    const out = { app: "notes", pages: [], content: {}, files: {}, kv: {} };
    for (const [k, v] of Object.entries(all)) {
      const [col, ...rest] = k.split(":");
      const id = rest.join(":");
      if (col === "pages") out.pages.push(v);
      else if (out[col]) out[col][id] = v;
    }
    return out;
  } catch {
    return null;
  }
}
export async function clearLocalData() {
  const db = await idb();
  await new Promise((res) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").clear();
    tx.oncomplete = res;
  });
}
