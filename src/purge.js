// 永久刪除：頁面本身之外，把只屬於它的圖片、版本紀錄、AI 修改紀錄和備份、HTML 小工具存的資料一起清掉
import { store } from "./store.js";
import { purgeDiscuss } from "./discuss.js";

function refsOf(body) {
  const files = new Set();
  const embeds = [];
  if (!body) return { files, embeds };
  for (const m of body.matchAll(/nf:\/\/(img-[\w-]+)/g)) files.add(m[1]);
  try {
    const v = JSON.parse(body);
    if (v && Array.isArray(v.fileIds)) v.fileIds.forEach((f) => files.add("board-" + f)); // 白板裡的圖片
    const walk = (blocks) =>
      (Array.isArray(blocks) ? blocks : []).forEach((b) => {
        if (b?.type === "htmlEmbed") embeds.push("embed-" + b.id);
        walk(b?.children);
      });
    walk(v);
  } catch {}
  return { files, embeds };
}

export async function purgePages(ids, onProgress) {
  const gone = new Set(ids);
  const files = new Set();
  const embeds = [];
  // 1. 先記下這些頁面用到的圖片和小工具資料
  for (const id of ids) {
    const d = await store.getContent(id).catch(() => null);
    const r = refsOf(d?.body);
    r.files.forEach((f) => files.add(f));
    embeds.push(...r.embeds);
  }
  // 2. 刪頁面
  let n = 0;
  for (const id of ids) {
    await store.removePage(id).catch(() => {});
    onProgress?.(++n, ids.length);
  }
  // 3. 版本紀錄、AI 修改紀錄和修改前後的備份
  for (const id of ids) {
    const vs = (await store.listVersions?.(id).catch(() => [])) || [];
    for (const v of vs) await store.removeVersion(v.id).catch(() => {});
    let hist = [];
    try {
      hist = JSON.parse((await store.getKV("ai-history-" + id)) || "[]");
    } catch {}
    for (const e of hist) for (const k of ["ai-undo-", "ai-after-", "ai-raw-"]) await store.removeKV(k + e.id).catch(() => {});
    await store.removeKV("ai-history-" + id).catch(() => {});
    await purgeDiscuss(id).catch(() => {});
  }
  for (const k of embeds) await store.removeKV(k).catch(() => {});
  // 4. 圖片：其他頁面沒用到才刪
  if (files.size) {
    const all = await store.getAllContent().catch(() => null);
    if (all) {
      const still = new Set();
      for (const [id, d] of Object.entries(all)) if (!gone.has(id)) refsOf(d?.body).files.forEach((f) => still.add(f));
      for (const f of files) if (!still.has(f)) await store.removeFile(f).catch(() => {});
    }
  }
}
