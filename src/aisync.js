// AI 資料夾：把標記「同步給 AI」的頁面整理成 Markdown＋圖片，放進你私人的 GitHub 儲存庫，
// 讓 Claude、Codex 直接讀。鑰匙（token）只存在這台裝置，不會上傳到雲端。
import { store, CHANNEL } from "./store.js";
import { buildBundle } from "./md.js";
import { titleOf } from "./registry.js";
import { discussHelp, syncDiscuss } from "./discuss.js";

const LS_REPO = "notes-ai-repo";
const LS_TOKEN = "notes-ai-token";
const STATE_KEY = "ai-sync-state";
export const BASE = CHANNEL === "preview" ? "preview/" : ""; // 預覽版的測試資料放在 preview/ 底下，不會混到正式內容

export function getConfig() {
  try {
    return { repo: localStorage.getItem(LS_REPO) || "gayou-labs/notes-ai", token: localStorage.getItem(LS_TOKEN) || "" };
  } catch {
    return { repo: "gayou-labs/notes-ai", token: "" };
  }
}
export function setConfig({ repo, token }) {
  try {
    if (repo !== undefined) localStorage.setItem(LS_REPO, repo.trim());
    if (token !== undefined) token ? localStorage.setItem(LS_TOKEN, token.trim()) : localStorage.removeItem(LS_TOKEN);
  } catch {}
}
export const isConfigured = () => !!getConfig().token;

/* ---------- GitHub API ---------- */
export async function gh(path, { method = "GET", body } = {}) {
  const { repo, token } = getConfig();
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  if (!res.ok) {
    let msg = "";
    try {
      msg = (await res.json()).message || "";
    } catch {}
    const e = new Error(explain(res.status, msg));
    e.status = res.status;
    throw e;
  }
  return res.status === 204 ? null : res.json();
}
function explain(status, msg) {
  if (status === 401) return "鑰匙無效或已過期，請重新產生一把貼上。";
  if (status === 403) return "鑰匙沒有寫入權限（Contents 要設成 Read and write）。";
  if (status === 404) return "找不到這個儲存庫，或鑰匙沒有開放給它。";
  if (status === 409) return "儲存庫是空的，請在 GitHub 上先建立一個 README 檔。";
  return `GitHub 回應錯誤（${status}）${msg ? "：" + msg : ""}`;
}

export async function testConnection() {
  const info = await gh("");
  if (!info.private) return { ok: true, warn: "注意：這個儲存庫是「公開」的，任何人都看得到同步過去的內容。建議到 GitHub 設定改成 Private。" };
  if (info.permissions && !info.permissions.push) throw new Error("鑰匙沒有寫入權限（Contents 要設成 Read and write）。");
  return { ok: true, branch: info.default_branch };
}

// Git 用的檔案指紋（和 GitHub 上的一樣，用來判斷檔案有沒有變）
async function gitSha(bytes) {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head);
  all.set(bytes, head.length);
  const buf = await crypto.subtle.digest("SHA-1", all);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function toB64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const enc = (t) => new TextEncoder().encode(t);

/* ---------- 要同步哪些頁面 ---------- */
export function syncedRoots(pages, byId) {
  const isUnderSynced = (p) => {
    for (let q = byId[p.parentId], i = 0; q && i < 50; q = byId[q.parentId], i++) if (q.aiSync) return true;
    return false;
  };
  // 自己或任何一層上層在垃圾桶裡 → 不同步
  const inTrash = (p) => {
    for (let q = p, i = 0; q && i < 50; q = byId[q.parentId], i++) if (q.trashed) return true;
    return false;
  };
  return pages.filter((p) => p.aiSync && !inTrash(p) && !isUnderSynced(p));
}
export function syncedAncestor(page, byId) {
  for (let q = byId[page.parentId], i = 0; q && i < 50; q = byId[q.parentId], i++) if (q.aiSync) return q;
  return null;
}
// 這一頁（含子頁面、嵌入／連到的白板）有沒有更新過：用最後編輯時間組成一個「簽名」
export function signature(roots, kids, byId) {
  const parts = [];
  const walk = (p) => {
    parts.push(p.id + ":" + (p.updatedAt || 0) + ":" + titleOf(p));
    (p.links || []).forEach((id) => byId[id] && parts.push(id + ":" + (byId[id].updatedAt || 0)));
    kids(p.id).forEach(walk);
  };
  roots.forEach(walk);
  return parts.join("|");
}

// 給 AI 的「收件匣」寫法（AGENTS.md 和「複製格式說明」共用）
export function formatHelp(inboxPath = BASE + "inbox/") {
  return `## 想新增或修改筆記：寫進收件匣

你不能直接改我的筆記，但可以把建議寫成檔案放進 \`${inboxPath}\`
（例如 \`${inboxPath}2026-12-20-小光-功能清單.md\`）。我在筆記工具裡看過、按「匯入」才會生效。
一個檔案＝一筆建議，格式如下：

${formatSpec()}`;
}
export function formatSpec() {
  return `\`\`\`
---
action: new
type: doc
title: 新頁面的標題
parent: 頁面 ID 或標題
target: 頁面 ID 或標題
based_on: 頁面版本
from: Claude
note: 一句話說明這筆建議在做什麼
---
（內容，用 Markdown）
\`\`\`

- action：new＝新增頁面、append＝接在某頁最後面、edit＝只改某幾段（最常用）、replace＝整頁改寫（盡量少用）
- type：doc＝文件、mindmap＝心智圖（只有 new 需要）
- title：新頁面的標題（只有 new 需要）
- parent：new 時可選，放在哪一頁底下
- target：append／edit／replace 必填，要改哪一頁。請用 INDEX.md 裡的頁面 ID
- based_on：append／edit／replace 時請填，INDEX.md 裡那一頁的「版本」數字。如果我在你讀完之後又改過那一頁，筆記工具會提醒我
- from：你是誰（Claude、GPT、Codex…）
- 文件內容用一般 Markdown：標題、清單、核取方塊（- [ ]）、表格、粗體都可以；寫 [[頁面標題]] 會變成連到那一頁的連結
- 心智圖內容用縮排清單（- 開頭，每層多兩個空格），第一層就是中心主題底下的分支
- 白板不能用這種方式修改；需要的話改成新增一份文件或心智圖
- replace 會把整頁換掉，就算只改一句也會蓋掉我在你讀完之後做的修改，所以**只想改其中幾段時請用 edit**
- edit 的內容寫成一處或好幾處下面這種區塊（原文請從 README.md 照抄一整段或一句話，不用抄標題的 # 號數量）：

\`\`\`
<<<< 原文
（要修改的原文）
==== 改成
（改好的內容；整段刪掉就留空）
>>>>

<<<< 插在這段後面
（某一段原文，或某個標題那一行）
==== 新增
（要插進去的內容）
>>>>
\`\`\`

  標題底下寫著「（尚未填寫）」的段落是空的：請用「插在這段後面」，原文寫那個標題就好
  原文要一字不差（標點也要一樣），而且要抄得夠長，讓它在那一頁只出現一次；出現好幾次的話不會自動套用
- **心智圖也用 edit 只改某幾個分支**（不要用 replace 整張重寫）。原文寫分支的文字，一處一個分支；同名的分支寫「上層分支 > 分支」。可以這樣寫：

\`\`\`
<<<< 原文
分支原本的文字
==== 改成
改好的文字（留空＝刪掉這個分支和它底下全部）
>>>>

<<<< 加在這個分支底下
分支的文字（要加在最中心底下就寫「中心」）
==== 新增
- 新的子分支
  - 再下一層
>>>>

<<<< 插在這段後面
分支的文字
==== 新增
- 和它同一層的新分支
>>>>

<<<< 搬移這個分支
要搬的分支（底下的會一起搬）
==== 搬到這個分支底下
目的地分支
>>>>
\`\`\`

  沒寫到的分支都不會動；改文字時只寫那個分支自己，底下的子分支會留著
- INDEX.md 標示「資料夾」的頁面沒有內文：不能對它 append／edit／replace，只能用 parent 指定它，在底下新增頁面，或修改底下的頁面
- INDEX.md 標示「自動更新」的頁面：你在它（或它底下）新增頁面、補充、只改某幾段，會**直接生效**，不會等我確認，請更謹慎；整頁改寫還是會等我確認
- 不要修改收件匣和討論資料夾以外的檔案
`;
}

const AGENTS_MD = () => `# 給 AI 的說明（Claude、Codex、GPT 請先讀）

這個儲存庫由我的筆記工具**自動產生**，放的是我標記「同步給 AI」的規劃頁面。

- \`pages/\`：**每一頁各自一個資料夾**，\`README.md\` 是那一頁的內容，\`images/\` 是圖片和白板截圖。
  - 子頁面放在上層頁面資料夾裡的子資料夾；README.md 最後的「子頁面」清單有連結。
  - 只需要打開跟這次工作有關的頁面就好，不用每一頁都讀。
  - 白板會同時附上截圖和 Mermaid 流程圖文字；心智圖會轉成有層次的大綱。
  - 「（尚未填寫）」代表我還沒決定，請不要自己假設。
  - 「已經決定的事」是前提，除非我說要改，否則請照著做。
- \`INDEX.md\`：目前有哪些規劃、最後編輯時間，以及每一頁的檔案位置、ID 和版本。**請先讀這個**，再打開需要的頁面。
- \`discuss/\`：每一頁的討論留言（見下面「在頁面上留言討論」）。

**請不要直接修改 \`pages/\`、\`INDEX.md\`、\`AGENTS.md\`**，它們每次同步都會被覆蓋。

${discussHelp()}
${formatHelp()}
如果你沒辦法直接提交到主分支（例如 Codex 會開分支或 PR），也沒關係，筆記工具會讀到分支裡的收件匣檔案。
`;

/* ---------- 同步 ---------- */
let running = null;
export function syncNow(ctx, opts) {
  if (!running)
    running = doSync(ctx, opts)
      .catch((e) => (e.status === 422 ? doSync(ctx, opts) : Promise.reject(e))) // 另一台裝置剛好也在同步：重試一次
      .then((r) => (setStatus({ at: Date.now(), error: "", ...r }), r))
      .catch((e) => {
        setStatus({ error: e.message || String(e) });
        throw e;
      })
      .finally(() => (running = null));
  return running;
}

// 同步狀態（給設定頁顯示）
let status = (() => {
  try {
    return JSON.parse(localStorage.getItem("notes-ai-status") || "{}");
  } catch {
    return {};
  }
})();
const statusSubs = new Set();
function setStatus(patch) {
  status = { ...status, ...patch };
  try {
    localStorage.setItem("notes-ai-status", JSON.stringify(status));
  } catch {}
  statusSubs.forEach((f) => f(status));
}
export function onAiStatus(f) {
  statusSubs.add(f);
  f(status);
  return () => statusSubs.delete(f);
}

async function doSync({ pages, byId, kids: allKids }, { onStatus } = {}) {
  const kids = (id) => allKids(id).filter((c) => !c.aiExclude); // 子頁面可以單獨設定不給 AI
  if (!isConfigured()) throw new Error("還沒設定 AI 資料夾的鑰匙");
  const say = (t) => onStatus?.(t);
  const state = (await store.getKV(STATE_KEY).then((v) => (v ? JSON.parse(v) : null)).catch(() => null)) || { roots: {}, boards: {} };
  const roots = syncedRoots(pages, byId);

  say("讀取 GitHub…");
  const repoInfo = await gh("");
  const branch = repoInfo.default_branch;
  const ref = await gh(`/git/ref/heads/${encodeURIComponent(branch)}`);
  const headSha = ref.object.sha;
  const commit = await gh(`/git/commits/${headSha}`);
  const tree = await gh(`/git/trees/${commit.tree.sha}?recursive=1`);
  const remote = new Map(tree.tree.filter((t) => t.type === "blob").map((t) => [t.path, t.sha]));

  // 1. 產生每一份規劃的內容
  const desired = new Map(); // path -> { bytes } | { sha }
  const used = new Set();
  const newState = { roots: {}, boards: {} };
  const index = [];
  const ids = [];
  const TYPE = { doc: "文件", board: "白板", mindmap: "心智圖", folder: "資料夾" };
  const listIds = (p, d, auto = false) => {
    auto = auto || !!p.aiAuto;
    ids.push(`${"  ".repeat(d)}- [${titleOf(p)}](${dirOf.get(p.id).split("/").map(encodeURIComponent).join("/")}README.md)（${TYPE[p.type] || "文件"}${auto ? "，自動更新" : ""}）：ID \`${p.id}\`，版本 \`${p.updatedAt || 0}\``);
    kids(p.id).forEach((c) => listIds(c, d + 1, auto));
  };
  // 每一頁各自一個資料夾：pages/<主頁面>/<子頁面>/README.md（AI 只要打開需要的那一頁）
  const safe = (t) => t.replace(/[\\/:*?"<>|#%]/g, "_").trim() || "未命名";
  const dirOf = new Map(); // page id -> 資料夾（從 BASE 算起）
  const assign = (p, dir) => {
    dirOf.set(p.id, dir);
    const taken = new Set();
    for (const c of kids(p.id)) {
      let name = safe(titleOf(c));
      if (taken.has(name) || name === "images") name = `${name}-${c.id.slice(0, 4)}`;
      taken.add(name);
      assign(c, `${dir}${name}/`);
    }
  };
  for (const root of roots) {
    let folder = state.roots[root.id]?.folder;
    const want = safe(titleOf(root));
    if (!folder || folder.replace(/-[\w]{4}$/, "") !== want) folder = want;
    if (used.has(folder)) folder = `${want}-${root.id.slice(0, 4)}`;
    used.add(folder);
    newState.roots[root.id] = { folder };
    assign(root, `pages/${folder}/`);
  }
  const rel = (fromDir, toDir) => {
    const a = fromDir.split("/").filter(Boolean),
      b = toDir.split("/").filter(Boolean);
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return [...a.slice(i).map(() => ".."), ...b.slice(i)].map(encodeURIComponent).join("/") + "/README.md";
  };
  const TYPE2 = { doc: "文件", board: "白板", mindmap: "心智圖", folder: "資料夾" };
  const writePage = async (p, path) => {
    const dirRel = dirOf.get(p.id);
    const dir = BASE + dirRel;
    const cs = kids(p.id);
    const extra =
      (cs.length
        ? "## 子頁面\n\n" +
          cs.map((c) => `- [${titleOf(c)}](${rel(dirRel, dirOf.get(c.id))})（${TYPE2[c.type] || "文件"}，最後編輯 ${new Date(c.updatedAt || c.createdAt).toLocaleString("zh-TW")}）`).join("\n") +
          "\n\n"
        : "") + `## 討論\n\n這一頁的留言放在 \`${BASE}discuss/${p.id}/\`（沒有這個資料夾就是還沒有人留言）。要留言請照 AGENTS.md 的「在頁面上留言討論」。`;
    const bundle = await buildBundle(
      p,
      { byId, kids, withChildren: false, withLinked: true, path, extra, embedOk: (id) => dirOf.has(id), linkedRef: (q) => (dirOf.has(q.id) ? rel(dirRel, dirOf.get(q.id)) : false) },
      { reuseBoard: (name, hash) => state.boards[dir + "images/" + name] === hash && remote.has(dir + "images/" + name) },
    );
    desired.set(dir + "README.md", { bytes: enc(bundle.md) });
    for (const f of bundle.files) {
      const fp = dir + "images/" + f.name;
      if (f.reuse) desired.set(fp, { sha: remote.get(fp) });
      else desired.set(fp, { bytes: f.bytes });
      if (f.hash) newState.boards[fp] = f.hash;
    }
    for (const c of cs) await writePage(c, [...path, titleOf(p)]);
  };
  for (const root of roots) {
    say(`整理「${titleOf(root)}」…`);
    await writePage(root, []);
    listIds(root, 0);
    const when = Math.max(root.updatedAt || 0, ...pagesUnder(root, kids).map((p) => p.updatedAt || 0));
    index.push(`| [${titleOf(root)}](${rel("", dirOf.get(root.id))}) | ${new Date(when).toLocaleString("zh-TW")} |`);
  }
  desired.set(BASE + "AGENTS.md", { bytes: enc(AGENTS_MD()) });
  if (!BASE) desired.set("CLAUDE.md", { bytes: enc("請先讀 AGENTS.md，裡面說明了這個資料夾的用法。\n\n@AGENTS.md\n") });
  desired.set(
    BASE + "INDEX.md",
    {
      bytes: enc(
        `# 規劃目錄\n\n由筆記工具自動同步。\n\n| 規劃 | 最後編輯 |\n| --- | --- |\n${index.join("\n") || "| （目前沒有同步任何頁面） | |"}\n` +
          (ids.length ? `\n## 頁面 ID\n\n寫收件匣建議時，target／parent 請用這裡的 ID，based_on 填這裡的版本；某一頁的討論留言放在 \`${BASE}discuss/<頁面 ID>/\`。\n\n${ids.join("\n")}\n` : ""),
      ),
    },
  );

  // 沒有在同步的頁面：討論留言也一起拿掉（先備份）；重新同步的頁面把留言放回去
  const talk = await syncDiscuss({ remote, branch, synced: (id) => dirOf.has(id), parked: state.parked });
  newState.parked = talk.parked;
  talk.adds.forEach((f) => desired.set(f.path, { bytes: f.bytes || enc(f.text) }));

  // 2. 找出有變的檔案、要刪掉的檔案（只管 pages/ 和自動產生的那幾個檔案）
  const entries = [];
  for (const [path, f] of desired) {
    if (f.sha) continue; // 沿用 GitHub 上原本的
    const s = await gitSha(f.bytes);
    if (remote.get(path) === s) continue;
    entries.push({ path, bytes: f.bytes });
  }
  const managed = (p) => p.startsWith(BASE + "pages/");
  const deletes = [...remote.keys()].filter((p) => managed(p) && !desired.has(p)).concat(talk.deletes);
  if (!entries.length && !deletes.length) {
    await store.putKV(STATE_KEY, JSON.stringify(newState)).catch(() => {});
    say("");
    return { changed: 0 };
  }

  // 3. 上傳並建立一筆提交
  say(`上傳 ${entries.length} 個檔案…`);
  const treeEntries = [];
  for (const e of entries) {
    const blob = await gh("/git/blobs", { method: "POST", body: { content: toB64(e.bytes), encoding: "base64" } });
    treeEntries.push({ path: e.path, mode: "100644", type: "blob", sha: blob.sha });
  }
  deletes.forEach((path) => treeEntries.push({ path, mode: "100644", type: "blob", sha: null }));
  const newTree = await gh("/git/trees", { method: "POST", body: { base_tree: commit.tree.sha, tree: treeEntries } });
  const names = roots.map((r) => titleOf(r)).slice(0, 3).join("、") || "移除頁面";
  const newCommit = await gh("/git/commits", {
    method: "POST",
    body: { message: `${CHANNEL === "preview" ? "[預覽] " : ""}同步規劃：${names}`, tree: newTree.sha, parents: [headSha] },
  });
  await gh(`/git/refs/heads/${encodeURIComponent(branch)}`, { method: "PATCH", body: { sha: newCommit.sha } });
  await store.putKV(STATE_KEY, JSON.stringify(newState)).catch(() => {});
  say("");
  return { changed: entries.length + deletes.length };
}

function pagesUnder(root, kids) {
  const out = [];
  const walk = (p) => kids(p.id).forEach((c) => (out.push(c), walk(c)));
  walk(root);
  return out;
}
