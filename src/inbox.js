// AI 收件匣：Claude、GPT、Codex 把「新增／修改頁面」的建議寫進 notes-ai 的 inbox/，
// 筆記工具讀進來給你看，你按「匯入」才會真的改到筆記。AI 從頭到尾碰不到你的資料庫。
import { useSyncExternalStore } from "react";
import { store, uid16 } from "./store.js";
import { gh, BASE, isConfigured } from "./aisync.js";
import { actions, getPage, getPages, titleOf, linkedIds } from "./registry.js";

const INBOX = BASE + "inbox/";
const LOG_KEY = "ai-inbox-log";

/* ---------- 共用的小狀態（側邊欄數字、收件匣畫面都讀這裡） ---------- */
let state = { items: [], loading: false, error: "", checkedAt: 0, autoNote: null };
const subs = new Set();
const set = (patch) => {
  state = { ...state, ...patch };
  subs.forEach((f) => f());
};
const subscribe = (f) => (subs.add(f), () => subs.delete(f));
export const useInbox = () => useSyncExternalStore(subscribe, () => state);

/* ---------- 解析建議檔 ---------- */
const KEY = {
  action: "action", 動作: "action",
  type: "type", 類型: "type",
  title: "title", 標題: "title",
  parent: "parent", 放在: "parent",
  target: "target", page: "target", 頁面: "target",
  from: "from", 來自: "from",
  note: "note", 說明: "note",
  based_on: "basedOn", basedon: "basedOn", 版本: "basedOn",
};
const ACTION = { new: "new", 新增: "new", append: "append", 補充: "append", replace: "replace", 改寫: "replace", edit: "edit", 修改: "edit" };
const TYPE = { doc: "doc", 文件: "doc", mindmap: "mindmap", 心智圖: "mindmap" };

export function parseItem(text) {
  text = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const meta = {};
  let body = text;
  const m = text.match(/^\s*---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (m) {
    body = text.slice(m[0].length);
    for (const line of m[1].split("\n")) {
      const kv = line.match(/^\s*([^:：#]+?)\s*[:：]\s*(.*?)\s*(?:\s#.*)?$/);
      if (!kv) continue;
      const k = KEY[kv[1].trim().toLowerCase()] || KEY[kv[1].trim()];
      if (k) meta[k] = kv[2].replace(/^["'「](.*)["'」]$/, "$1").trim();
    }
  }
  const action = ACTION[(meta.action || "new").toLowerCase()] || null;
  const type = TYPE[(meta.type || "doc").toLowerCase()] || "doc";
  body = body.replace(/^\n+/, "").replace(/\s+$/, "") + "\n";
  let title = meta.title || "";
  // 沒寫標題：用內容第一行的「# 標題」
  const h1 = body.match(/^#\s+(.+)\n/);
  if (action === "new" && h1 && (!title || h1[1].trim() === title)) {
    title = title || h1[1].trim();
    body = body.slice(h1[0].length).replace(/^\n+/, "");
  }
  const hunks = action === "edit" ? parseHunks(body) : [];
  return {
    action,
    type,
    hunks,
    title: title || "AI 建議",
    parent: meta.parent || "",
    target: meta.target || "",
    from: meta.from || "AI",
    note: meta.note || "",
    basedOn: parseTime(meta.basedOn),
    body,
    badAction: !action ? meta.action : "",
  };
}

/* ---------- 只改某幾段：「原文 → 改成」「插在這段後面」 ---------- */
// <<<< 原文            <<<< 插在這段後面
// （照抄的原文）        （照抄的原文）
// ==== 改成            ==== 新增
// （新內容，空白＝刪掉） （要插入的內容）
// >>>>                 >>>>
export function parseHunks(body) {
  const hunks = [];
  const lines = body.split("\n");
  let cur = null;
  let part = "";
  for (const line of lines) {
    const open = line.match(/^\s*<{3,}\s*(.*)$/);
    const mid = line.match(/^\s*={3,}\s*(.*)$/);
    const close = /^\s*>{3,}\s*$/.test(line);
    if (!cur && open) {
      const kind = /後面|after|插入|insert/i.test(open[1]) ? "after" : /前面|before/i.test(open[1]) ? "before" : "replace";
      cur = { kind, find: [], put: [] };
      part = "find";
    } else if (cur && part === "find" && mid) part = "put";
    else if (cur && close) {
      hunks.push({ kind: cur.kind, find: cur.find.join("\n").trim(), put: cur.put.join("\n").trim() });
      cur = null;
    } else if (cur) cur[part].push(line);
  }
  return hunks.filter((h) => h.find);
}
export function hunksToText(hunks) {
  const head = { replace: "<<<< 原文", after: "<<<< 插在這段後面", before: "<<<< 插在這段前面" };
  return hunks.map((h) => `${head[h.kind]}\n${h.find}\n==== ${h.kind === "replace" ? "改成" : "新增"}\n${h.put}\n>>>>`).join("\n\n") + "\n";
}

const inlineText = (content) => {
  if (!content) return "";
  if (content.type === "tableContent") return (content.rows || []).map((r) => r.cells.map((c) => inlineText(Array.isArray(c) ? c : c?.content)).join(" ")).join(" ");
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (c.type === "text" ? c.text : c.type === "link" ? inlineText(c.content) : c.type === "pageLink" ? "[[" + (getPage(c.props?.pageId) ? titleOf(getPage(c.props.pageId)) : "") + "]]" : ""))
    .join("");
};
const norm = (t) => t.replace(/\s+/g, "").replace(/[，,。.、：:；;！!？?「」『』“”‘’"'`*_~（）()\[\]【】]/g, "").toLowerCase();
const blankText = (t) => !norm(t) || /^（?(尚未填寫|空白頁面)）?$/.test(t.trim());
const isSkippable = (b) => b.type === "paragraph" && !norm(inlineText(b.content)) && !(b.children || []).length;

// 在所有同一層的區塊裡，找一串和原文一樣的區塊（中間的空白段落不算）
function findRun(blocks, want) {
  const arrays = [];
  const walk = (arr) => {
    arrays.push(arr);
    arr.forEach((b) => b.children?.length && walk(b.children));
  };
  walk(blocks);
  const hits = [];
  for (const arr of arrays) {
    const idx = arr.map((b, i) => i).filter((i) => !isSkippable(arr[i]));
    for (let k = 0; k + want.length <= idx.length; k++) {
      let ok = true;
      for (let j = 0; j < want.length && ok; j++) ok = norm(inlineText(arr[idx[k + j]].content)) === want[j];
      if (ok) hits.push({ arr, start: idx[k], end: idx[k + want.length - 1] });
    }
  }
  return hits;
}
// 原文只是某一段裡的一句話：直接換掉那句話
function findInline(blocks, findText) {
  const hits = [];
  const walk = (arr) =>
    arr.forEach((b) => {
      if (Array.isArray(b.content)) b.content.forEach((c, ci) => c.type === "text" && c.text.includes(findText) && hits.push({ block: b, ci }));
      b.children?.length && walk(b.children);
    });
  walk(blocks);
  return hits;
}

// 試著套用每一處修改；dry 時只檢查找不找得到
export async function applyHunks(blocks, hunks) {
  blocks = JSON.parse(JSON.stringify(blocks || []));
  const results = [];
  for (const h of hunks) {
    const findBlocks = (await mdToBlocks(h.find)).filter((b) => !blankText(inlineText(b.content)) || (b.children || []).length);
    const want = findBlocks.map((b) => norm(inlineText(b.content)));
    const putBlocks = h.put ? (await mdToBlocks(h.put)).filter((b) => !isSkippable(b)) : [];
    if (!want.length) {
      results.push({ ok: false, why: "原文是空的" });
      continue;
    }
    const hits = findRun(blocks, want);
    if (hits.length) {
      const { arr, start, end } = hits[0];
      if (h.kind === "replace") arr.splice(start, end - start + 1, ...putBlocks);
      else if (h.kind === "after") arr.splice(end + 1, 0, ...putBlocks);
      else arr.splice(start, 0, ...putBlocks);
      results.push({ ok: true, many: hits.length > 1 });
      continue;
    }
    // 只引用了一句話
    const findText = h.find.trim();
    const inl = want.length === 1 && h.kind === "replace" && !findText.includes("\n") ? findInline(blocks, findText.replace(/^[-*>#\s]+/, "")) : [];
    if (inl.length) {
      const { block, ci } = inl[0];
      const newText = putBlocks.length <= 1 ? inlineText(putBlocks[0]?.content) : null;
      if (newText !== null) {
        const c = block.content[ci];
        block.content[ci] = { ...c, text: c.text.replace(findText.replace(/^[-*>#\s]+/, ""), newText) };
        results.push({ ok: true, many: inl.length > 1, inline: true });
        continue;
      }
    }
    results.push({ ok: false, why: "找不到這段原文（可能已經改過）" });
  }
  return { blocks, results };
}

function parseTime(v) {
  if (!v) return 0;
  v = String(v).replace(/[`'"]/g, "").trim();
  if (/^\d{12,}$/.test(v)) return +v;
  const t = Date.parse(v);
  return isNaN(t) ? 0 : t;
}

// 一次貼上好幾筆：每筆用 --- 開頭的檔頭隔開
export function splitPasted(text) {
  text = String(text || "").replace(/\r\n?/g, "\n").trim();
  // 去掉 AI 回覆外面包的 ``` 程式碼框
  text = text.replace(/^```[\w-]*\n([\s\S]*?)\n```$/gm, "$1").trim();
  if (!text) return [];
  const parts = text.split(/\n(?=---\n\s*(?:action|動作)\s*[:：])/i);
  return parts.map((t) => t.trim()).filter(Boolean);
}

/* ---------- 找頁面 ---------- */
const live = () => getPages().filter((p) => !p.trashed);
function syncedSet() {
  const all = live();
  const byId = Object.fromEntries(all.map((p) => [p.id, p]));
  const ok = (p) => {
    for (let q = p, i = 0; q && i < 50; q = byId[q.parentId], i++) if (q.aiSync) return !p.aiExclude;
    return false;
  };
  return all.filter(ok);
}
// 先找 ID，再找「有同步給 AI」的頁面標題，最後找全部頁面；同名多個就交給你選
export function resolvePage(ref) {
  ref = String(ref || "").trim().replace(/^`|`$/g, "").replace(/^\[\[|\]\]$/g, "");
  if (!ref) return null;
  const byId = getPage(ref);
  if (byId && !byId.trashed) return byId;
  for (const list of [syncedSet(), live()]) {
    const hits = list.filter((p) => titleOf(p) === ref);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return null;
  }
  return null;
}

/* ---------- Markdown → 筆記內容 ---------- */
let editorP = null;
async function headless() {
  if (!editorP)
    editorP = Promise.all([import("@blocknote/core"), import("./schema.js")]).then(([{ BlockNoteEditor }, { schema }]) =>
      BlockNoteEditor.create({ schema }),
    );
  return editorP;
}
export async function mdToBlocks(md) {
  const editor = await headless();
  const blocks = await editor.tryParseMarkdownToBlocks(md);
  return linkify(blocks);
}
// [[頁面標題]] → 頁面連結
function linkify(blocks) {
  const fix = (content) => {
    if (!Array.isArray(content)) return content;
    const out = [];
    for (const c of content) {
      if (c?.type !== "text" || !c.text.includes("[[")) {
        out.push(c);
        continue;
      }
      let rest = c.text;
      let m;
      while ((m = rest.match(/\[\[([^\]\n]+)\]\]/))) {
        const p = resolvePage(m[1]);
        const before = rest.slice(0, m.index);
        if (p) {
          if (before) out.push({ ...c, text: before });
          out.push({ type: "pageLink", props: { pageId: p.id } });
        } else out.push({ ...c, text: before + m[0] });
        rest = rest.slice(m.index + m[0].length);
      }
      if (rest) out.push({ ...c, text: rest });
    }
    return out;
  };
  const walk = (b) => {
    if (Array.isArray(b.content)) b.content = fix(b.content);
    else if (b.content?.type === "tableContent") b.content.rows?.forEach((r) => (r.cells = r.cells.map((cell) => (Array.isArray(cell) ? fix(cell) : cell?.content ? { ...cell, content: fix(cell.content) } : cell))));
    (b.children || []).forEach(walk);
  };
  blocks.forEach(walk);
  return blocks;
}

// 縮排清單 → 心智圖分支
export function outlineToNodes(md) {
  const roots = [];
  const stack = []; // { indent, node }
  for (const raw of md.split("\n")) {
    if (!raw.trim()) continue;
    const m = raw.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/) || raw.match(/^(\s*)(?:#{1,6}\s+)?(.*)$/);
    const indent = m[1].replace(/\t/g, "  ").length;
    const text = m[2].replace(/\*\*(.+?)\*\*/g, "$1").trim();
    if (!text) continue;
    const node = { id: uid16(), text, children: [] };
    while (stack.length && stack.at(-1).indent >= indent) stack.pop();
    (stack.length ? stack.at(-1).node.children : roots).push(node);
    stack.push({ indent, node });
  }
  return roots;
}

/* ---------- 讀 GitHub 上的收件匣 ---------- */
const b64ToText = (b64) => {
  const bin = atob(b64.replace(/\n/g, ""));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
};
const isInboxFile = (path) => path.startsWith(INBOX) && path.endsWith(".md") && !/\/README\.md$/i.test(path);
const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");

/* ---------- 存在筆記裡、等你處理的建議（貼上的、復原後放回來的），換裝置也看得到 ---------- */
const PENDING_KEY = "ai-inbox-pending";
async function loadPending() {
  try {
    return JSON.parse((await store.getKV(PENDING_KEY)) || "[]");
  } catch {
    return [];
  }
}
const pendingToItem = (x) => ({ ...parseItem(x.raw), ...x, key: x.key, local: true, name: x.restored ? "復原後放回" : "貼上的建議" });
async function savePending(list) {
  await store.putKV(PENDING_KEY, JSON.stringify(list));
}
async function addPending(entries) {
  const list = await loadPending();
  list.unshift(...entries);
  await savePending(list);
  set({ items: [...entries.map(pendingToItem), ...state.items] });
}
async function removePending(key) {
  const list = await loadPending();
  await savePending(list.filter((x) => x.key !== key));
}

let fetching = null;
export function refreshInbox() {
  if (!fetching)
    fetching = doRefresh()
      .catch((e) => set({ error: e.message || String(e) }))
      .finally(() => {
        fetching = null;
        set({ loading: false, checkedAt: Date.now() });
      });
  return fetching;
}
// 這次開著 App 期間已經處理掉的建議（讀 GitHub 要幾秒，避免讀到一半時處理掉的又跑回來）
const handled = new Set();
async function doRefresh() {
  set({ loading: true, error: "" });
  let remote = state.items.filter((it) => !it.local);
  if (isConfigured()) {
    try {
      remote = await fetchRemote();
    } catch (e) {
      set({ error: e.message || String(e) });
    }
  }
  // 等 GitHub 讀完才讀「等你處理」的清單，讀取期間剛放回來的建議才不會被蓋掉
  const pending = (await loadPending()).map(pendingToItem);
  const keys = new Set(pending.map((x) => x.key));
  const justAdded = state.items.filter((it) => it.local && !keys.has(it.key));
  set({ items: [...justAdded, ...pending, ...remote].filter((it) => !handled.has(it.key)) });
  if (isConfigured()) await runAuto().catch(() => {});
}

/* ---------- 「讓 AI 自動更新」的頁面：符合條件的建議直接套用 ---------- */
// 這一頁（或它上層）有打開自動更新 → 回傳打開的那一頁
// 只有「同步給 AI」範圍內的頁面才算（AI 看不到的頁面不會被自動改）
export function autoScope(page) {
  if (!page || page.trashed) return null;
  let scope = null;
  for (let q = page, i = 0; q && i < 50; q = getPage(q.parentId), i++) {
    if (q.aiExclude) return null;
    if (!scope && q.aiAuto) scope = q;
    if (q.aiSync) return scope;
  }
  return null;
}
export function isSynced(page) {
  for (let q = page, i = 0; q && i < 50; q = getPage(q.parentId), i++) {
    if (q.aiExclude) return false;
    if (q.aiSync) return true;
  }
  return false;
}
const openPageId = () => (location.hash.match(/^#\/p\/([^/?]+)/) || [])[1] || "";

async function autoCheck(it) {
  if (it.local || !it.action || it.badAction) return null;
  if (it.action === "new") {
    const parent = resolvePage(it.parent);
    return parent && autoScope(parent) ? { parentId: parent.id } : null;
  }
  if (it.action === "replace") return null; // 整頁改寫一律要你確認
  const target = resolvePage(it.target);
  if (!target || !autoScope(target) || target.type === "board") return null;
  if (target.id === openPageId()) return null; // 你正開著這一頁：先不動，等你離開再套用
  if (it.action === "edit") {
    if (target.type !== "doc") return null;
    const res = await previewHunks(it, target);
    if (!res.every((r) => r.ok)) return null; // 有找不到的原文 → 交給你判斷
  }
  return { targetId: target.id };
}

let autoRunning = false;
async function runAuto() {
  if (autoRunning) return;
  autoRunning = true;
  const done = [];
  try {
    for (const it of state.items.filter((x) => !x.local)) {
      const opts = await autoCheck(it).catch(() => null);
      if (!opts) continue;
      // 先從 GitHub 拿掉（搶先標記「已處理」），兩台裝置同時開著也不會重複套用
      try {
        await removeRemote(it, "自動匯入");
      } catch {
        continue;
      }
      try {
        const page = await importItem(it, { ...opts, auto: true, skipRemote: true });
        done.push(page ? titleOf(getPage(page.id) || page) : it.title);
      } catch (e) {
        // 套用失敗：改成等你手動處理
        await addPending([{ key: "local:" + uid16(), raw: it.raw, createdAt: Date.now(), autoFailed: String(e.message || e) }]);
        drop(it.key);
      }
    }
  } finally {
    autoRunning = false;
  }
  if (done.length) set({ autoNote: { titles: [...new Set(done)], at: Date.now() } });
}
export const clearAutoNote = () => set({ autoNote: null });
// 離開某一頁時：剛剛因為你開著而先不動的建議，現在套用（不用再讀 GitHub）
export function retryAuto() {
  if (isConfigured() && state.items.some((x) => !x.local)) runAuto().catch(() => {});
}
async function fetchRemote() {
  const info = await gh("");
  const main = info.default_branch;
  const found = []; // { branch, path, sha }
  const ref = await gh(`/git/ref/heads/${encodeURIComponent(main)}`);
  const commit = await gh(`/git/commits/${ref.object.sha}`);
  const tree = await gh(`/git/trees/${commit.tree.sha}?recursive=1`);
  tree.tree.filter((t) => t.type === "blob" && isInboxFile(t.path)).forEach((t) => found.push({ branch: main, path: t.path, sha: t.sha }));
  // AI 開的分支（例如 Codex 的 PR）裡新增的收件匣檔案
  const branches = await gh(`/branches?per_page=50`);
  for (const b of branches) {
    if (b.name === main) continue;
    try {
      const cmp = await gh(`/compare/${encodeURIComponent(main)}...${encodeURIComponent(b.name)}`);
      (cmp.files || [])
        .filter((f) => f.status !== "removed" && isInboxFile(f.filename))
        .forEach((f) => found.push({ branch: b.name, path: f.filename, sha: f.sha }));
    } catch {}
  }
  const old = new Map(state.items.map((it) => [it.key, it]));
  const items = [];
  for (const f of found) {
    const key = `${f.branch}:${f.path}:${f.sha}`;
    if (old.has(key)) {
      items.push(old.get(key));
      continue;
    }
    const blob = await gh(`/git/blobs/${f.sha}`);
    const text = b64ToText(blob.content);
    // 這筆建議是什麼時候提出的（用來判斷之後你有沒有又改過那一頁）
    let createdAt = 0;
    try {
      const cs = await gh(`/commits?path=${encodeURIComponent(f.path)}&sha=${encodeURIComponent(f.branch)}&per_page=1`);
      createdAt = Date.parse(cs[0]?.commit?.committer?.date || "") || 0;
    } catch {}
    items.push({ key, ...f, main: f.branch === main, mainBranch: main, name: f.path.slice(INBOX.length), ...parseItem(text), raw: text, createdAt });
  }
  return items;
}

// 自己貼上的建議（從 ChatGPT 對話複製回來的）
export async function addPasted(text) {
  const parts = splitPasted(text);
  const at = Date.now();
  await addPending(parts.map((raw) => ({ key: "local:" + uid16(), raw, createdAt: at })));
  return parts.length;
}

// 處理完：從 GitHub 收件匣拿掉（主分支刪檔；AI 分支裡只剩收件匣檔案就整個分支刪掉，PR 會自動關閉）
async function removeRemote(it, verb) {
  return removeRemoteReal(it, verb);
}
async function removeRemoteReal(it, verb) {
  if (it.local) return removePending(it.key);
  await gh(`/contents/${encPath(it.path)}`, {
    method: "DELETE",
    body: { message: `[收件匣] ${verb}：${it.action === "new" ? it.title : it.target || it.name}`, sha: it.sha, branch: it.branch },
  });
  if (!it.main) {
    try {
      const cmp = await gh(`/compare/${encodeURIComponent(it.mainBranch)}...${encodeURIComponent(it.branch)}`);
      if (!(cmp.files || []).length) await gh(`/git/refs/heads/${encodeURIComponent(it.branch)}`, { method: "DELETE" });
    } catch {}
  }
}
const drop = (key) => {
  handled.add(key);
  set({ items: state.items.filter((x) => x.key !== key) });
};

export async function skipItem(it) {
  await removeRemote(it, "略過");
  drop(it.key);
}

/* ---------- 匯入 ---------- */
async function readBody(id) {
  const d = await store.getContent(id).catch(() => null);
  return d?.body || "";
}
function putBody(id, body) {
  return store.putContent(id, { body, clientId: "ai-inbox", savedAt: Date.now() });
}

// 預覽：每一處找不找得到
export async function previewHunks(it, page) {
  let old = [];
  try {
    old = JSON.parse((await readBody(page.id)) || "[]");
  } catch {}
  return (await applyHunks(old, it.hunks)).results;
}

export async function getLog() {
  try {
    return JSON.parse((await store.getKV(LOG_KEY)) || "[]");
  } catch {
    return [];
  }
}
async function addLog(entry, backup) {
  const log = await getLog();
  if (backup !== undefined) await store.putKV("ai-undo-" + entry.id, backup);
  log.unshift(entry);
  const keep = log.slice(0, 20);
  for (const old of log.slice(20)) if (old.hasBackup) store.removeKV("ai-undo-" + old.id).catch?.(() => {});
  await store.putKV(LOG_KEY, JSON.stringify(keep));
  window.dispatchEvent(new Event("ai-inbox-log"));
}

// opts: { targetId, parentId }（你在畫面上選的頁面）
export async function importItem(it, { targetId, parentId, asNew = false, _orig = null, auto = false, skipRemote = false } = {}) {
  const logBase = { id: uid16(), at: Date.now(), from: it.from, action: it.action, type: it.type, note: it.note, raw: it.raw, targetId, parentId, auto };
  const removeRemote = skipRemote ? async () => {} : removeRemoteReal;
  if (asNew) {
    // 不直接改那一頁：把建議存成它底下的新頁面，自己對照著改
    const tp = getPage(targetId);
    if (!tp) throw new Error("請先選頁面");
    const copy = { ...it, action: "new", type: tp.type === "mindmap" ? "mindmap" : "doc", title: `${titleOf(tp)}（${it.from} 的${it.action === "replace" ? "改寫" : "補充"}建議）` };
    return importItem(copy, { parentId: tp.id, _orig: it });
  }
  if (it.action === "new") {
    const parent = parentId ? getPage(parentId) : null;
    const page = await actions.createPage({ parentId: parent?.id || null, type: it.type, title: it.title, open: false });
    if (it.type === "mindmap") {
      const map = { root: { id: "root", text: "", children: outlineToNodes(it.body) } };
      await putBody(page.id, JSON.stringify(map));
    } else {
      const blocks = await mdToBlocks(it.body);
      await putBody(page.id, JSON.stringify(blocks));
      const links = linkedIds(blocks);
      if (links.length) actions.updatePage(page.id, { links });
    }
    if (!parent) actions.updatePage(page.id, { aiSync: true }); // AI 建的頁面，之後 AI 也看得到
    await addLog({ ...logBase, ...(_orig ? { raw: _orig.raw, asNew: true } : {}), pageId: page.id, title: it.title });
    await removeRemote(_orig || it, "已匯入").catch(() => {});
    drop((_orig || it).key);
    return page;
  }
  const page = getPage(targetId);
  if (!page || page.trashed) throw new Error("請先選要修改哪一頁");
  if (page.type === "board") throw new Error("白板不能用這種方式修改");
  const before = await readBody(page.id);
  if (it.action === "edit") {
    if (page.type !== "doc") throw new Error("只有文件可以只改某幾段；心智圖請用補充或改寫");
    let old = [];
    try {
      old = JSON.parse(before || "[]");
    } catch {}
    const { blocks, results } = await applyHunks(old, it.hunks);
    const okN = results.filter((r) => r.ok).length;
    if (!okN) throw new Error("每一處的原文都找不到，沒有東西可以套用");
    await putBody(page.id, JSON.stringify(blocks));
    const links = linkedIds(blocks);
    if (links.join() !== (page.links || []).join()) actions.updatePage(page.id, { links });
    actions.updatePage(page.id, {});
    await addLog({ ...logBase, pageId: page.id, title: titleOf(page), hasBackup: true, count: okN }, before);
    await removeRemote(it, "已匯入").catch(() => {});
    drop(it.key);
    // 找不到原文的那幾處：放回收件匣，等你處理
    const left = it.hunks.filter((h, i) => !results[i].ok);
    if (left.length) {
      const head = it.raw.match(/^\s*---\n[\s\S]*?\n---[ \t]*\n/);
      await addPending([{ key: "local:" + uid16(), raw: (head ? head[0] : "---\naction: edit\n---\n") + hunksToText(left), restored: true, leftover: true, createdAt: Date.now(), targetId: page.id }]);
    }
    return page;
  }
  if (page.type === "mindmap") {
    const { parseMap } = await import("./MindMap.jsx");
    const map = parseMap({ body: before }) || { root: { id: "root", text: "", children: [] } };
    const nodes = outlineToNodes(it.body);
    map.root.children = it.action === "replace" ? nodes : [...(map.root.children || []), ...nodes];
    await putBody(page.id, JSON.stringify(map));
  } else {
    let old = [];
    try {
      old = JSON.parse(before || "[]");
    } catch {}
    const add = await mdToBlocks(it.body);
    const blocks = it.action === "replace" ? add : [...(Array.isArray(old) ? old : []), ...add];
    await putBody(page.id, JSON.stringify(blocks));
    const links = linkedIds(blocks);
    if (links.join() !== (page.links || []).join()) actions.updatePage(page.id, { links });
  }
  actions.updatePage(page.id, {});
  await addLog({ ...logBase, pageId: page.id, title: titleOf(page), hasBackup: true }, before);
  await removeRemote(it, "已匯入").catch(() => {});
  drop(it.key);
  return page;
}

export async function undoLog(entry) {
  if (entry.action === "new" || entry.asNew) {
    actions.updatePage(entry.pageId, { trashed: true, trashedAt: Date.now() });
  } else {
    const backup = await store.getKV("ai-undo-" + entry.id);
    if (backup == null) throw new Error("找不到修改前的內容");
    await putBody(entry.pageId, backup);
    actions.updatePage(entry.pageId, {});
  }
  // 建議放回收件匣：想再加回來可以重新匯入，真的不要再按「略過」
  if (entry.raw)
    await addPending([
      { key: "local:" + uid16(), raw: entry.raw, restored: true, createdAt: Date.now(), basedOn: Date.now(), targetId: entry.targetId || entry.pageId, parentId: entry.parentId || "" },
    ]);
  const log = await getLog();
  const i = log.findIndex((x) => x.id === entry.id);
  if (i >= 0) log[i] = { ...log[i], undone: true, putBack: !!entry.raw };
  await store.putKV(LOG_KEY, JSON.stringify(log));
  window.dispatchEvent(new Event("ai-inbox-log"));
}

/* ---------- 比對修改前後（逐行） ---------- */
export function lineDiff(a, b) {
  const A = a.split("\n"),
    B = b.split("\n");
  if (A.length * B.length > 2_000_000) return [...A.map((t) => ({ t, k: "-" })), ...B.map((t) => ({ t, k: "+" }))];
  const n = A.length,
    m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) out.push({ t: A[i++], k: " " }), j++;
    else if (L[i + 1][j] >= L[i][j + 1]) out.push({ t: A[i++], k: "-" });
    else out.push({ t: B[j++], k: "+" });
  }
  while (i < n) out.push({ t: A[i++], k: "-" });
  while (j < m) out.push({ t: B[j++], k: "+" });
  return out;
}

// 目前內容轉成 Markdown（給比對用；把 AI 的內容也轉一次，格式才一致）
export async function currentMarkdown(page) {
  const { pageToMarkdown } = await import("./md.js");
  const byId = Object.fromEntries(getPages().map((p) => [p.id, p]));
  const md = await pageToMarkdown(page, { byId, kids: () => [], withChildren: false });
  return md.split("\n").slice(2).join("\n").replace(/^\n+/, "").trim();
}
export async function proposedMarkdown(it, page) {
  if (page.type === "mindmap") {
    const { mapToOutline } = await import("./MindMap.jsx");
    return mapToOutline({ root: { children: outlineToNodes(it.body) } }, titleOf(page)).join("\n").trim();
  }
  const { pageToMarkdown } = await import("./md.js");
  const blocks = await mdToBlocks(it.body);
  const fake = { id: "__preview__", title: titleOf(page), type: "doc", updatedAt: Date.now() };
  // 用同一套轉換，比對時格式才一致
  const md = await pageToMarkdown(fake, {
    byId: Object.fromEntries(getPages().map((p) => [p.id, p])),
    kids: () => [],
    withChildren: false,
    content: { body: JSON.stringify(blocks) },
  }).catch(() => null);
  return (md || it.body).split("\n").slice(2).join("\n").replace(/^\n+/, "").trim();
}
