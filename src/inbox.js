// AI 收件匣：Claude、GPT、Codex 把「新增／修改頁面」的建議寫進 notes-ai 的 inbox/，
// 筆記工具讀進來給你看，你按「匯入」才會真的改到筆記。AI 從頭到尾碰不到你的資料庫。
import { useSyncExternalStore } from "react";
import { store, uid16 } from "./store.js";
import { gh, BASE, getConfig, isConfigured } from "./aisync.js";
import { applyMapHunks, appendMap, replaceMap } from "./mapedit.js";
import { isDiscussPath, loadDiscussFiles, pool, setDiscussError } from "./discuss.js";
import { newVer } from "./merge.js";
import { actions, getPage, getPages, titleOf, linkedIds } from "./registry.js";

const INBOX = BASE + "inbox/";
const LOG_KEY = "ai-inbox-log";

/* ---------- 共用的小狀態（側邊欄數字、收件匣畫面都讀這裡） ---------- */
let state = { items: [], loading: false, error: "", checkedAt: 0, autoNote: null, review: null };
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
      const kind = /底下|下面|子分支|under|child/i.test(open[1]) ? "under" : /搬|移到|移動|move/i.test(open[1]) ? "move" : /後面|after|插入|insert/i.test(open[1]) ? "after" : /前面|before/i.test(open[1]) ? "before" : "replace";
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
  const head = { replace: "<<<< 原文", after: "<<<< 插在這段後面", before: "<<<< 插在這段前面", under: "<<<< 加在這個分支底下", move: "<<<< 搬移這個分支" };
  return hunks.map((h) => `${head[h.kind]}\n${h.find}\n==== ${h.kind === "replace" ? "改成" : h.kind === "move" ? "搬到這個分支底下" : "新增"}\n${h.put}\n>>>>`).join("\n\n") + "\n";
}

const inlineText = (content) => {
  if (!content) return "";
  if (content.type === "tableContent") return (content.rows || []).map((r) => r.cells.map((c) => inlineText(Array.isArray(c) ? c : c?.content)).join(" ")).join(" ");
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (c.type === "text" ? c.text : c.type === "link" ? inlineText(c.content) : c.type === "pageLink" ? "[[" + (getPage(c.props?.pageId) ? titleOf(getPage(c.props.pageId)) : "") + "]]" : ""))
    .join("");
};
// 比對原文：忽略空白、全形／半形和引號樣式的差別，但標點符號要一樣（不然「1.5」會被當成「15」）
const norm = (t) =>
  t
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[“”「」『』"]/g, '"')
    .replace(/[‘’']/g, "'")
    .toLowerCase();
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

// 把「含有要找的那幾行、而且裡面有換行」的段落拆成一行一段（保留文字樣式，第一段沿用原本的 ID）
function splitParagraph(b) {
  const lines = [[]];
  for (const c of b.content) {
    if (c.type !== "text" || !c.text.includes("\n")) {
      lines.at(-1).push(c);
      continue;
    }
    c.text.split("\n").forEach((part, i) => {
      if (i > 0) lines.push([]);
      if (part) lines.at(-1).push({ ...c, text: part });
    });
  }
  return lines.map((content, i) => ({
    ...b,
    id: i === 0 ? b.id : crypto.randomUUID(),
    content,
    children: i === lines.length - 1 ? b.children || [] : [],
  }));
}
function splitLineBlocks(blocks, want) {
  let changed = false;
  const walk = (arr) => {
    for (let i = 0; i < arr.length; i++) {
      const b = arr[i];
      if (b.type === "paragraph" && Array.isArray(b.content) && inlineText(b.content).includes("\n")) {
        const lines = inlineText(b.content).split("\n").map(norm);
        if (want.some((w) => lines.includes(w))) {
          const parts = splitParagraph(b);
          arr.splice(i, 1, ...parts);
          i += parts.length - 1;
          changed = true;
          continue;
        }
      }
      if (b.children?.length) walk(b.children);
    }
  };
  walk(blocks);
  return changed;
}

// 段落最後多出來的空行（多按了一次換行）：要在它後面插入內容時拿掉，不然中間會空一行
function trimTrailingBreaks(b) {
  if (!Array.isArray(b?.content)) return;
  for (let i = b.content.length - 1; i >= 0; i--) {
    const c = b.content[i];
    if (c.type !== "text") return;
    const t = c.text.replace(/\n+$/, "");
    if (t === c.text) return;
    if (t) return void (b.content[i] = { ...c, text: t });
    b.content.splice(i, 1);
  }
}

// 在每一段「裡面的每一行」找原文（任何種類的段落都找）
function findLineIn(blocks, w) {
  const hits = [];
  const walk = (arr) =>
    arr.forEach((b, idx) => {
      const t = inlineText(b.content);
      if (t.includes("\n")) {
        const lines = t.split("\n").map(norm);
        // 開頭、結尾的空行不算（判斷是不是第一行／最後一行時）
        let lo = 0,
          hi = lines.length - 1;
        while (lo < hi && !lines[lo]) lo++;
        while (hi > lo && !lines[hi]) hi--;
        for (let i = 0; i < lines.length; i++) {
          let acc = "";
          for (let k = i; k < lines.length && acc.length < w.length; k++) {
            acc += lines[k];
            if (acc === w) hits.push({ arr, idx, first: i <= lo, last: k >= hi });
          }
        }
      }
      if (b.children?.length) walk(b.children);
    });
  walk(blocks);
  return hits.length ? { ...hits[0], many: hits.length > 1 } : null;
}

// 試著套用每一處修改；dry 時只檢查找不找得到
export async function applyHunks(blocks, hunks) {
  blocks = JSON.parse(JSON.stringify(blocks || []));
  const results = [];
  for (const h of hunks) {
    if (h.kind === "under" || h.kind === "move") {
      results.push({ ok: false, why: "這種寫法只能用在心智圖" });
      continue;
    }
    const findBlocks = (await mdToBlocks(h.find)).filter((b) => !blankText(inlineText(b.content)) || (b.children || []).length);
    const want = findBlocks.map((b) => norm(inlineText(b.content)));
    const putBlocks = h.put ? (await mdToBlocks(h.put)).filter((b) => !isSkippable(b)) : [];
    if (!want.length) {
      results.push({ ok: false, why: "原文是空的" });
      continue;
    }
    let hits = findRun(blocks, want);
    // 一段裡用換行（Shift+Enter 或貼上多行文字）隔開的幾行：先拆成獨立的段落再找一次
    if (!hits.length && splitLineBlocks(blocks, want)) hits = findRun(blocks, want);
    if (hits.length) {
      const { arr, start, end } = hits[0];
      if (h.kind === "replace") {
        // 沿用原本段落的 ID：紀錄上顯示成「修改」，兩台裝置合併時也認得出是同一段
        const old = arr.slice(start, end + 1).filter((b) => !isSkippable(b));
        putBlocks.forEach((b, i) => old[i] && (b.id = old[i].id));
        arr.splice(start, end - start + 1, ...putBlocks);
      }
      else if (h.kind === "after") {
        trimTrailingBreaks(arr[end]);
        arr.splice(end + 1, 0, ...putBlocks);
      }
      else arr.splice(start, 0, ...putBlocks);
      results.push({ ok: true, many: hits.length > 1 });
      continue;
    }
    // 原文是某一段（清單項目、標題…）裡用換行隔開的其中一行：插在那一段的前面或後面
    if (h.kind !== "replace" && want.length === 1) {
      const hit = findLineIn(blocks, want[0]);
      if (hit) {
        const { arr, idx, first, last } = hit;
        if (h.kind === "after" && last) trimTrailingBreaks(arr[idx]);
        arr.splice(h.kind === "after" ? idx + 1 : idx, 0, ...putBlocks);
        results.push({ ok: true, many: hit.many, approx: h.kind === "after" ? !last : !first });
        continue;
      }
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
    if (q.aiExclude || q.trashed) return null;
    if (!scope && q.aiAuto) scope = q;
    if (q.aiSync) return scope;
  }
  return null;
}
export function isSynced(page) {
  for (let q = page, i = 0; q && i < 50; q = getPage(q.parentId), i++) {
    if (q.aiExclude || q.trashed) return false;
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
  if (!target || !autoScope(target) || target.type === "board" || target.type === "folder") return null;
  if (target.id === openPageId()) return null; // 你正開著這一頁：先不動，等你離開再套用
  if (it.action === "edit") {
    const res = await previewHunks(it, target);
    if (!res.every((r) => r.ok)) return null; // 有找不到的原文 → 交給你判斷
    if (res.some((r) => r.many)) return null; // 原文在頁面上出現不只一次 → 不知道要改哪裡，交給你判斷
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
        if (page) done.push({ id: page.id, title: titleOf(getPage(page.id) || page) });
      } catch (e) {
        // 套用失敗：改成等你手動處理
        await addPending([{ key: "local:" + uid16(), raw: it.raw, createdAt: Date.now(), autoFailed: String(e.message || e) }]);
        drop(it.key);
      }
    }
  } finally {
    autoRunning = false;
  }
  if (done.length) set({ autoNote: { pages: [...new Map(done.map((d) => [d.id, d])).values()], at: Date.now() } });
}
export const clearAutoNote = () => set({ autoNote: null });
// 離開某一頁時：剛剛因為你開著而先不動的建議，現在套用（不用再讀 GitHub）
export function retryAuto() {
  if (isConfigured() && state.items.some((x) => !x.local)) runAuto().catch(() => {});
}
// 主分支的檔案清單和其他分支（同時問，不用一個等一個；主分支名稱記下來，不用每次問）
let mainName = { repo: "", name: "" };
async function readRepo(again = false) {
  const { repo } = getConfig();
  if (mainName.repo !== repo) mainName = { repo, name: (await gh("")).default_branch };
  const main = mainName.name;
  try {
    const [tree, branches] = await Promise.all([gh(`/git/trees/${encodeURIComponent(main)}?recursive=1`), gh(`/branches?per_page=50`)]);
    return { main, tree, branches };
  } catch (e) {
    mainName = { repo: "", name: "" }; // 主分支可能改過名字：重問一次
    if (again || e.status !== 404) throw e;
    return readRepo(true);
  }
}
async function fetchRemote() {
  const { main, tree, branches } = await readRepo();
  const found = []; // { branch, path, sha }
  tree.tree.filter((t) => t.type === "blob" && isInboxFile(t.path)).forEach((t) => found.push({ branch: main, path: t.path, sha: t.sha }));
  const talk = tree.tree.filter((t) => t.type === "blob" && isDiscussPath(t.path)).map((t) => ({ branch: main, path: t.path, sha: t.sha }));
  // AI 開的分支（例如 Codex 的 PR）裡新增的收件匣檔案
  await pool(branches.filter((b) => b.name !== main), 4, async (b) => {
    const cmp = await gh(`/compare/${encodeURIComponent(main)}...${encodeURIComponent(b.name)}`).catch(() => null);
    const files = (cmp?.files || []).filter((f) => f.status !== "removed");
    files.filter((f) => isInboxFile(f.filename)).forEach((f) => found.push({ branch: b.name, path: f.filename, sha: f.sha }));
    files.filter((f) => isDiscussPath(f.filename)).forEach((f) => talk.push({ branch: b.name, path: f.filename, sha: f.sha }));
  });
  await loadDiscussFiles(talk, main).catch((e) => setDiscussError(e.message || String(e)));
  const old = new Map(state.items.map((it) => [it.key, it]));
  return pool(found, 6, async (f) => {
    const key = `${f.branch}:${f.path}:${f.sha}`;
    if (old.has(key)) return old.get(key);
    // createdAt：這筆建議是什麼時候提出的（用來判斷之後你有沒有又改過那一頁）
    const [blob, cs] = await Promise.all([
      gh(`/git/blobs/${f.sha}`),
      gh(`/commits?path=${encodeURIComponent(f.path)}&sha=${encodeURIComponent(f.branch)}&per_page=1`).catch(() => null),
    ]);
    const text = b64ToText(blob.content);
    const createdAt = Date.parse(cs?.[0]?.commit?.committer?.date || "") || 0;
    return { key, ...f, main: f.branch === main, mainBranch: main, name: f.path.slice(INBOX.length), ...parseItem(text), raw: text, createdAt };
  });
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
// 改之前一定要從雲端讀到最新內容；讀不到（例如沒網路）就不改，免得用舊內容或空白蓋掉
async function readCurrent(id) {
  let d;
  try {
    d = await (store.getContentFromServer || store.getContent)(id);
  } catch {
    throw new Error("讀不到這一頁目前的內容（可能沒有網路），這次先不動它，請稍後再試");
  }
  return { body: d?.body || "", ver: d?.ver || null };
}
const lastPut = {};
function putBody(id, body, base = null) {
  if (new Blob([body]).size > 1_040_000) throw new Error("套用後這一頁會超過容量上限（約 1MB），先不匯入。可以請 AI 改成新增一個子頁面");
  lastPut[id] = body;
  return store.putContent(id, { body, clientId: "ai-inbox", savedAt: Date.now(), ver: newVer(), base });
}
// 心智圖的內容；還沒有內容就是一張空的
const readMap = (body) => {
  const map = body ? JSON.parse(body) : { root: { id: "root", text: "", children: [] } };
  if (!map?.root) throw new Error("這張心智圖的內容格式看不懂，先不匯入");
  return map;
};
const proposeMap = (map, it, page) => {
  if (it.action === "edit") return applyMapHunks(map, it.hunks, titleOf(page), outlineToNodes);
  const nodes = outlineToNodes(it.body);
  return { map: it.action === "replace" ? replaceMap(map, nodes) : appendMap(map, nodes), results: null };
};

const parseBlocks = (body) => {
  if (!body) return [];
  const b = JSON.parse(body); // 內容壞掉就讓它丟錯，不要當成空白頁繼續
  if (!Array.isArray(b)) throw new Error("這一頁的內容格式看不懂，先不匯入");
  return b;
};

// 預覽：每一處找不找得到
export async function previewHunks(it, page) {
  if (page.type === "mindmap") return applyMapHunks(readMap(await readBody(page.id)), it.hunks, titleOf(page), outlineToNodes).results;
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
// 紀錄寫不進去不影響已經改好的內容（只是少一筆紀錄）
async function addLog(entry) {
  try {
    await addLogInner(entry);
  } catch (e) {
    console.error("AI 修改紀錄寫入失敗", e);
  }
}
async function addLogInner(entry) {
  const log = await getLog();
  if (entry.hasBackup && lastPut[entry.pageId] !== undefined && new Blob([lastPut[entry.pageId]]).size < 1_000_000)
    await store.putKV("ai-after-" + entry.id, lastPut[entry.pageId]);
  // 建議原文另外存（可能很長），清單裡只留摘要
  if (entry.raw) {
    if (new Blob([entry.raw]).size < 900_000) {
      await store.putKV("ai-raw-" + entry.id, entry.raw);
      entry = { ...entry, hasRaw: true };
    }
    entry = { ...entry, raw: undefined };
    delete entry.raw;
  }
  log.unshift(entry);
  // 修改前後的內容由「這一頁的 AI 修改紀錄」負責清理，這裡只保留最近 20 筆清單
  await store.putKV(LOG_KEY, JSON.stringify(log.slice(0, 20)));
  await addPageHistory(entry);
  window.dispatchEvent(new Event("ai-inbox-log"));
}

/* ---------- 每一頁自己的 AI 修改紀錄 ---------- */
const HIST = (id) => "ai-history-" + id;
export async function getPageHistory(pageId) {
  try {
    return JSON.parse((await store.getKV(HIST(pageId))) || "[]");
  } catch {
    return [];
  }
}
async function addPageHistory(entry) {
  const list = await getPageHistory(entry.pageId);
  list.unshift(entry);
  // 每頁留 30 筆紀錄；最近 10 筆保留修改前後內容（可以看差異、復原）
  for (const old of list.slice(10)) {
    if (old.hasBackup || old.hasRaw) {
      store.removeKV("ai-undo-" + old.id).catch?.(() => {});
      store.removeKV("ai-after-" + old.id).catch?.(() => {});
      store.removeKV("ai-raw-" + old.id).catch?.(() => {});
      old.hasBackup = false;
      old.hasRaw = false;
      old.pruned = true;
    }
  }
  await store.putKV(HIST(entry.pageId), JSON.stringify(list.slice(0, 30)));
  window.dispatchEvent(new CustomEvent("ai-history", { detail: entry.pageId }));
}
// 某一次 AI 修改的前後內容
export async function historyBodies(entry) {
  const [a, b] = await Promise.all([store.getKV("ai-undo-" + entry.id), store.getKV("ai-after-" + entry.id)]);
  return a == null || b == null ? null : [a, b];
}
// 看某一次改了什麼：修改前、修改後各轉成文字再比較
export async function historyDiff(page, entry) {
  const [a, b] = await Promise.all([store.getKV("ai-undo-" + entry.id), store.getKV("ai-after-" + entry.id)]);
  if (a == null || b == null) return null;
  const [ma, mb] = await Promise.all([bodyToMarkdown(page, a), bodyToMarkdown(page, b)]);
  return lineDiff(ma, mb);
}
export async function bodyToMarkdown(page, body) {
  if (page.type === "mindmap") {
    const { parseMap, mapToOutline } = await import("./MindMap.jsx");
    const map = parseMap({ body });
    return map ? mapToOutline(map, titleOf(page)).join("\n").trim() : "";
  }
  const { pageToMarkdown } = await import("./md.js");
  const md = await pageToMarkdown(page, { byId: Object.fromEntries(getPages().map((p) => [p.id, p])), kids: () => [], withChildren: false, content: { body } }).catch(() => "");
  return md.split("\n").slice(2).join("\n").replace(/^\n+/, "").trim();
}
// 只留有改到的行和前後各一行
export function compactDiff(diff, ctx = 1) {
  const keep = diff.map(() => false);
  diff.forEach((d, i) => {
    if (d.k !== " ") for (let j = Math.max(0, i - ctx); j <= Math.min(diff.length - 1, i + ctx); j++) keep[j] = true;
  });
  const out = [];
  diff.forEach((d, i) => {
    if (keep[i]) out.push(d);
    else if (out.length && out.at(-1).k !== "gap") out.push({ k: "gap", t: "⋯" });
  });
  if (out.at(-1)?.k === "gap") out.pop();
  return out;
}

// opts: { targetId, parentId }（你在畫面上選的頁面）
/* ---------- 在頁面上審閱（像 Notion 的編輯建議：一處一處接受或拒絕） ---------- */
// 開始審閱：記住是哪一筆建議、哪一頁、審閱開始時頁面的版本
export async function startReview(it, targetId) {
  const page = getPage(targetId);
  if (!page || !["doc", "mindmap"].includes(page.type)) throw new Error("只有文件和心智圖可以在頁面上審閱");
  const cur = await readCurrent(page.id);
  if (page.type === "mindmap") {
    const old = readMap(cur.body);
    const r = proposeMap(old, it, page);
    if (r.results && !r.results.some((x) => x.ok)) throw new Error("每一處的分支都找不到，沒有東西可以審閱");
    set({ review: { key: it.key, pageId: page.id, ver: cur.ver, old, proposed: r.map, results: r.results } });
    return page;
  }
  const old = parseBlocks(cur.body);
  let proposed;
  let results = null;
  if (it.action === "edit") {
    const r = await applyHunks(old, it.hunks);
    proposed = r.blocks;
    results = r.results;
    if (!results.some((x) => x.ok)) throw new Error("每一處的原文都找不到，沒有東西可以審閱");
  } else if (it.action === "append") proposed = [...old, ...(await mdToBlocks(it.body))];
  else if (it.action === "replace") proposed = await mdToBlocks(it.body);
  else throw new Error("這種建議不能在頁面上審閱");
  set({ review: { key: it.key, pageId: page.id, ver: cur.ver, old, proposed, results } });
  return page;
}
export const endReview = () => set({ review: null });

// 審閱完成：只套用接受的部分
export async function finishReview(it, finalBlocks, accepted) {
  const rv = state.review;
  if (!rv) return;
  const page = getPage(rv.pageId);
  if (!accepted) {
    await removeRemote(it, "審閱後全部不接受").catch(() => {});
    drop(it.key);
    endReview();
    return page;
  }
  const cur = await readCurrent(page.id);
  if (cur.ver !== rv.ver) throw new Error("審閱的時候，這一頁被改過了（可能是另一台裝置）。請按「取消審閱」，再重新審閱一次");
  const logId = uid16();
  if (new Blob([cur.body]).size >= 1_000_000) throw new Error("這一頁太大，沒辦法先留備份，這次先不套用");
  await store.putKV("ai-undo-" + logId, cur.body);
  await putBody(page.id, JSON.stringify(finalBlocks), cur.ver);
  if (page.type === "doc") {
    const links = linkedIds(finalBlocks);
    if (links.join() !== (page.links || []).join()) actions.updatePage(page.id, { links });
  }
  actions.updatePage(page.id, {});
  await addLog({ id: logId, at: Date.now(), from: it.from, action: it.action === "replace" ? "replace" : "edit", type: page.type, note: it.note, raw: it.raw, targetId: page.id, pageId: page.id, title: titleOf(page), hasBackup: true, count: accepted, reviewed: true });
  await removeRemote(it, "審閱後套用").catch(() => {});
  drop(it.key);
  endReview();
  return page;
}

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
  if (page.type === "folder") throw new Error(`「${titleOf(page)}」是資料夾，沒有內文，不能補充或修改；可以改成在它底下新增頁面`);
  const cur = await readCurrent(page.id);
  const before = cur.body;
  // 先把修改前的內容存好，存不進去就不改
  const backupKey = "ai-undo-" + logBase.id;
  const backup = async () => {
    if (new Blob([before]).size >= 1_000_000) throw new Error("這一頁太大，沒辦法先留備份，這次先不匯入");
    await store.putKV(backupKey, before);
  };
  if (it.action === "edit") {
    const isMap = page.type === "mindmap";
    const r = isMap ? proposeMap(readMap(before), it, page) : await applyHunks(parseBlocks(before), it.hunks);
    const { results } = r;
    const next = isMap ? r.map : r.blocks;
    const okN = results.filter((r) => r.ok).length;
    if (!okN) throw new Error("每一處的原文都找不到，沒有東西可以套用");
    await backup();
    await putBody(page.id, JSON.stringify(next), cur.ver);
    const links = isMap ? page.links || [] : linkedIds(next);
    if (links.join() !== (page.links || []).join()) actions.updatePage(page.id, { links });
    actions.updatePage(page.id, {});
    await addLog({ ...logBase, pageId: page.id, title: titleOf(page), hasBackup: true, count: okN });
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
    const { map } = proposeMap(readMap(before), it, page);
    await backup();
    await putBody(page.id, JSON.stringify(map), cur.ver);
  } else {
    const old = parseBlocks(before);
    const add = await mdToBlocks(it.body);
    const blocks = it.action === "replace" ? add : [...old, ...add];
    await backup();
    await putBody(page.id, JSON.stringify(blocks), cur.ver);
    const links = linkedIds(blocks);
    if (links.join() !== (page.links || []).join()) actions.updatePage(page.id, { links });
  }
  actions.updatePage(page.id, {});
  await addLog({ ...logBase, pageId: page.id, title: titleOf(page), hasBackup: true });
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
    const cur = await readCurrent(entry.pageId);
    await putBody(entry.pageId, backup, cur.ver);
    actions.updatePage(entry.pageId, {});
  }
  const rawOf = async (x) => x.raw || (x.hasRaw ? await store.getKV("ai-raw-" + x.id).catch(() => null) : null);
  entry = { ...entry, raw: await rawOf(entry) };
  // 建議放回收件匣：想再加回來可以重新匯入，真的不要再按「略過」
  if (entry.raw)
    await addPending([
      { key: "local:" + uid16(), raw: entry.raw, restored: true, createdAt: Date.now(), basedOn: Date.now(), targetId: entry.targetId || entry.pageId, parentId: entry.parentId || "" },
    ]);
  // 恢復成「這次修改前」＝之後 AI 對這一頁的修改也一起不見了：一起標成已復原，建議也放回去
  const later = [];
  if (!(entry.action === "new" || entry.asNew)) {
    const hist = await getPageHistory(entry.pageId);
    const at = hist.findIndex((x) => x.id === entry.id);
    for (const x of hist.slice(0, Math.max(0, at))) if (!x.undone && !(x.action === "new" || x.asNew)) later.push({ ...x, raw: await rawOf(x) });
    for (const x of later)
      if (x.raw) await addPending([{ key: "local:" + uid16(), raw: x.raw, restored: true, createdAt: Date.now(), basedOn: Date.now(), targetId: x.targetId || x.pageId, parentId: x.parentId || "" }]);
  }
  const log = await getLog();
  for (const x of [entry, ...later]) {
    const i = log.findIndex((y) => y.id === x.id);
    if (i >= 0) log[i] = { ...log[i], undone: true, putBack: !!x.raw };
  }
  await store.putKV(LOG_KEY, JSON.stringify(log));
  const hist = await getPageHistory(entry.pageId);
  for (const x of [entry, ...later]) {
    const i = hist.findIndex((y) => y.id === x.id);
    if (i >= 0) hist[i] = { ...hist[i], undone: true, putBack: !!x.raw, ...(x !== entry ? { cascaded: true } : {}) };
  }
  await store.putKV(HIST(entry.pageId), JSON.stringify(hist));
  window.dispatchEvent(new CustomEvent("ai-history", { detail: entry.pageId }));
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
