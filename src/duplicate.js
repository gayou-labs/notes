// 建立複本：頁面、內容和底下的子頁面一起複製；複本之間的連結會指向複本，圖片共用同一份（刪掉其中一邊不會影響另一邊）
import { store, uid16 } from "./store.js";
import { newVer } from "./merge.js";

const read = async (id) => {
  const d = await store.getContent(id).catch(() => null);
  if (d) return d;
  return (store.getContentFromServer || store.getContent)(id);
};

export async function duplicatePage(page, { kids, title }) {
  window.dispatchEvent(new Event("flush-now")); // 正在編輯的內容先存起來
  await new Promise((ok) => setTimeout(ok, 50));
  const list = [];
  const walk = (p) => (list.push(p), kids(p.id).forEach(walk));
  walk(page);
  // 先全部讀到，才開始寫：讀不到（例如沒網路）就整個不做，不會留下缺內容的複本
  const bodies = new Map();
  for (const p of list) {
    let d;
    try {
      d = await read(p.id);
    } catch {
      throw new Error("讀不到要複製的內容（可能沒有網路），請連上網路後再試一次");
    }
    if (d?.body) bodies.set(p.id, d.body);
  }
  const ids = new Map(list.map((p) => [p.id, uid16()]));
  const swap = (text) => {
    for (const [a, b] of ids) text = text.replaceAll(a, b);
    return text;
  };
  const sibs = kids(page.parentId || null);
  const i = sibs.findIndex((p) => p.id === page.id);
  const order = sibs[i + 1] ? ((page.order ?? 0) + (sibs[i + 1].order ?? 0)) / 2 : (page.order ?? 0) + 1;
  const t = Date.now();
  for (const p of list) {
    const top = p.id === page.id;
    let body = bodies.get(p.id) || "";
    const type = p.type === "folder" ? p.prevType : p.type || "doc";
    if (body && type === "doc") body = await freshBlocks(body);
    if (body || p.type !== "folder") await store.putContent(ids.get(p.id), { body: swap(body), clientId: "copy", savedAt: t, ver: newVer(), base: null });
    await store.putPage({
      ...p,
      id: ids.get(p.id),
      title: top ? title : p.title,
      parentId: top ? p.parentId || null : ids.get(p.parentId),
      order: top ? order : p.order,
      links: (p.links || []).map((x) => ids.get(x) || x),
      ...(p.prevLinks ? { prevLinks: p.prevLinks.map((x) => ids.get(x) || x) } : {}),
      createdAt: t,
      updatedAt: t,
      favorite: false,
      aiSync: false, // 複本不會自動給 AI 看，要的話自己打開
      aiAuto: false,
    });
  }
  return ids.get(page.id);
}

// 段落換新 ID，HTML 小工具存的資料跟著複製一份
async function freshBlocks(body) {
  let blocks;
  try {
    blocks = JSON.parse(body);
  } catch {
    return body;
  }
  if (!Array.isArray(blocks)) return body;
  const walk = async (arr) => {
    for (const b of arr) {
      const old = b.id;
      b.id = uid16();
      if (b.type === "htmlEmbed") {
        const v = await store.getKV("embed-" + old).catch(() => null);
        if (v != null) await store.putKV("embed-" + b.id, v).catch(() => {});
      }
      if (b.children?.length) await walk(b.children);
    }
  };
  await walk(blocks);
  return JSON.stringify(blocks);
}
