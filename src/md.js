// 把頁面整理成 Markdown，方便貼給 Claude、Codex 等 AI 閱讀
import { store } from "./store.js";
import { titleOf } from "./registry.js";

function inline(content, byId) {
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => {
      if (c.type === "pageLink") return `[[${titleOf(byId[c.props?.pageId])}]]`;
      if (c.type === "link") return `[${inline(c.content, byId)}](${c.href})`;
      let t = c.text || "";
      if (!t) return "";
      const s = c.styles || {};
      if (s.code) t = "`" + t + "`";
      if (s.bold) t = `**${t}**`;
      if (s.italic) t = `*${t}*`;
      if (s.strike) t = `~~${t}~~`;
      return t;
    })
    .join("");
}

function parseScene(body) {
  try {
    return JSON.parse(body || "null");
  } catch {
    return null;
  }
}

// 白板 → 文字：方塊和箭頭轉成 Mermaid 流程圖，其他文字列出來
export function boardToMd(body, byId) {
  const scene = parseScene(body);
  const els = (scene?.elements || []).filter((e) => !e.isDeleted);
  if (!els.length) return ["（空白白板）"];
  const byEl = Object.fromEntries(els.map((e) => [e.id, e]));
  const labelOf = {};
  const loose = [];
  for (const e of els) {
    if (e.type !== "text" || !e.text?.trim()) continue;
    const t = e.text.trim().replace(/\s*\n\s*/g, " ");
    if (e.containerId && byEl[e.containerId]) labelOf[e.containerId] = t;
    else loose.push(e);
  }
  const noteId = (e) => e.type === "embeddable" && (/#\/p\/([\w-]+)$/.exec(e.link || "") || [])[1];
  const isNode = (e) => ["rectangle", "ellipse", "diamond"].includes(e.type) || noteId(e);
  const arrows = els.filter((e) => e.type === "arrow" || e.type === "line");
  const edges = [];
  const used = new Set();
  for (const a of arrows) {
    const s0 = a.startBinding?.elementId, e0 = a.endBinding?.elementId;
    if (!s0 || !e0 || !byEl[s0] || !byEl[e0]) continue;
    const startHead = !!a.startArrowhead, endHead = a.type === "arrow" ? a.endArrowhead !== null : false;
    let from = s0, to = e0, op = "---";
    if (endHead && startHead) op = "<-->";
    else if (endHead) op = "-->";
    else if (startHead) (from = e0), (to = s0), (op = "-->");
    edges.push({ from, to, op, label: labelOf[a.id] });
    used.add(from).add(to);
  }
  const nodes = els
    .filter((e) => isNode(e) && (labelOf[e.id] || noteId(e) || used.has(e.id)))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const out = [];
  if (nodes.length) {
    const nid = Object.fromEntries(nodes.map((n, i) => [n.id, "n" + (i + 1)]));
    const q = (t) => '"' + String(t || " ").replace(/"/g, "'") + '"';
    const shape = (n) => {
      const id = noteId(n);
      const t = id ? "📄 " + titleOf(byId[id]) : labelOf[n.id] || " ";
      if (n.type === "ellipse") return `([${q(t)}])`;
      if (n.type === "diamond") return `{${q(t)}}`;
      return `[${q(t)}]`;
    };
    out.push("```mermaid", "flowchart TD");
    nodes.forEach((n) => out.push(`  ${nid[n.id]}${shape(n)}`));
    edges
      .filter((e) => nid[e.from] && nid[e.to])
      .forEach((e) => out.push(`  ${nid[e.from]} ${e.op}${e.label ? "|" + q(e.label) + "|" : ""} ${nid[e.to]}`));
    out.push("```");
  }
  const free = loose.sort((a, b) => a.y - b.y || a.x - b.x).map((e) => e.text.trim().replace(/\s*\n\s*/g, " "));
  if (free.length) out.push("", "白板上的其他文字：", ...free.map((t) => "- " + t));
  return out.length ? out : ["（白板上只有圖形，沒有文字）"];
}

// 把白板畫成 PNG（下載含圖片的版本時用）
export async function boardPng(body) {
  const scene = parseScene(body);
  const elements = (scene?.elements || []).filter((e) => !e.isDeleted);
  if (!elements.length) return null;
  const [{ exportToBlob }, { loadFiles }] = await Promise.all([import("@excalidraw/excalidraw"), import("./Board.jsx")]);
  const files = await loadFiles(scene.fileIds);
  return exportToBlob({
    elements,
    files,
    mimeType: "image/png",
    appState: { exportBackground: true, viewBackgroundColor: scene.bg || "#ffffff", exportWithDarkMode: false },
    exportPadding: 24,
    getDimensions: (w, h) => {
      const k = Math.min(2, 2400 / Math.max(w, h));
      return { width: w * k, height: h * k, scale: k };
    },
  });
}

// 範本裡灰色斜體的提示文字，不交給 AI
const isHint = (b) =>
  b.type === "paragraph" && Array.isArray(b.content) && b.content.length > 0 && b.content.every((c) => c.styles?.italic && c.styles?.textColor === "gray");

async function blocksToMd(blocks, byId, depth = 0, base = 1, assets = null, embedOk = null) {
  const lines = [];
  const pad = "  ".repeat(depth);
  let n = 0;
  for (const b of blocks || []) {
    const text = inline(b.content, byId);
    const p = b.props || {};
    if (b.type !== "numberedListItem") n = 0;
    if (isHint(b)) continue;
    if (/ListItem$/.test(b.type) && !text && !b.children?.length) continue; // 空的清單項目
    switch (b.type) {
      case "heading":
        lines.push("", "#".repeat(Math.min(6, base + (p.level || 1) - 1)) + " " + text, "");
        break;
      case "bulletListItem":
        lines.push(`${pad}- ${text}`);
        break;
      case "numberedListItem":
        lines.push(`${pad}${++n}. ${text}`);
        break;
      case "checkListItem":
        lines.push(`${pad}- [${p.checked ? "x" : " "}] ${text}`);
        break;
      case "quote":
        lines.push(`${pad}> ${text}`);
        break;
      case "codeBlock":
        lines.push("```" + (p.language || ""), ...(text || "").split("\n"), "```");
        break;
      case "table": {
        const rows = (b.content?.rows || []).map((r) => (r.cells || []).map((c) => inline(Array.isArray(c) ? c : c.content, byId).replace(/\|/g, "\\|")));
        if (rows.length) {
          lines.push("", "| " + rows[0].join(" | ") + " |", "|" + rows[0].map(() => " --- |").join(""));
          rows.slice(1).forEach((r) => lines.push("| " + r.join(" | ") + " |"));
          lines.push("");
        }
        break;
      }
      case "image": {
        const path = assets ? await assets.image(p.url) : null;
        if (path) lines.push(`${pad}![${p.caption || "圖片"}](${path})`);
        else if (/^https?:/.test(p.url || "")) lines.push(`${pad}![${p.caption || "圖片"}](${p.url})`);
        else lines.push(`${pad}（圖片${p.caption ? "：" + p.caption : ""}）`);
        break;
      }
      case "boardEmbed": {
        // 給 AI 的資料夾：嵌入的白板自己也要有同步給 AI，才提供內容
        if (embedOk && p.pageId && !embedOk(p.pageId)) {
          lines.push("", `**嵌入白板「${titleOf(byId[p.pageId])}」**（這個白板沒有同步給 AI，內容不提供）`, "");
          break;
        }
        const d = p.pageId ? await store.getContent(p.pageId).catch(() => null) : null;
        lines.push("", `**嵌入白板「${titleOf(byId[p.pageId])}」**`, "");
        const png = assets ? await assets.board(p.pageId, d?.body) : null;
        if (png) lines.push(`![白板：${titleOf(byId[p.pageId])}](${png})`, "");
        lines.push(...boardToMd(d?.body, byId), "");
        break;
      }
      case "htmlEmbed":
        lines.push(`${pad}（嵌入${p.mode === "url" ? "網頁：" + p.url : " HTML 小工具"}）`);
        break;
      case "columnList":
      case "column":
        break; // 分欄：直接把裡面的內容依序列出
      default:
        if (text) lines.push(pad + text);
        else if (depth === 0) lines.push("");
    }
    if (b.children?.length) {
      const inList = /ListItem$/.test(b.type);
      lines.push(...(await blocksToMd(b.children, byId, inList ? depth + 1 : depth, base, assets, embedOk)));
    }
  }
  return lines;
}

export async function pageToMarkdown(page, { byId, kids, withChildren = true, withLinked = false, assets = null, content = null, path: basePath = [], linkedRef = null, extra = "", embedOk = null }) {
  const out = [];
  const seen = new Set();
  const walk = async (p, level, path) => {
    if (!p || seen.has(p.id)) return;
    seen.add(p.id);
    const isFolder = p.type === "folder";
    const data = isFolder ? null : content && p.id === page.id ? content : await store.getContent(p.id).catch(() => null);
    const head = "#".repeat(Math.min(level, 6));
    out.push(`${head} ${titleOf(p)}${isFolder ? "（資料夾）" : ""}`);
    const meta = [path.length ? "位置：" + path.join(" / ") : "", "最後編輯：" + new Date(p.updatedAt || p.createdAt).toLocaleString("zh-TW")].filter(Boolean);
    out.push(`<!-- ${meta.join("；")} -->`, "");
    if (isFolder) {
      out.push("> 📁 這是資料夾，沒有內文，只用來放底下的頁面。請不要把內容寫進這裡；要新增內容，請在它底下新增頁面（parent 填這個資料夾），或修改底下的頁面。", "");
    } else if (p.type === "mindmap") {
      const { parseMap, mapToOutline } = await import("./MindMap.jsx");
      out.push(...mapToOutline(parseMap(data), titleOf(p)));
    } else if (p.type === "board") {
      const png = assets ? await assets.board(p.id, data?.body) : null;
      if (png) out.push(`![白板：${titleOf(p)}](${png})`, "");
      out.push(...boardToMd(data?.body, byId));
    } else {
      let blocks = [];
      try {
        blocks = JSON.parse(data?.body || "[]");
      } catch {}
      // 頁面內的標題往下降一層，避免和頁名同級
      const raw = (await blocksToMd(blocks, byId, 0, level, assets, embedOk)).filter((l, i, a) => !(l === "" && a[i - 1] === ""));
      // 標題底下沒有內容的，標明「尚未填寫」，讓 AI 知道這部分還沒決定
      const body = [];
      raw.forEach((l, i) => {
        body.push(l);
        if (/^#+ /.test(l)) {
          const next = raw.slice(i + 1).find((x) => x.trim() !== "");
          if (next === undefined || /^#+ /.test(next)) body.push("", "（尚未填寫）");
        }
      });
      const md = body.join("\n").replace(/\n{3,}/g, "\n\n").trim();
      out.push(md || "（空白頁面）");
    }
    out.push("");
    if (withChildren) for (const c of kids(p.id)) await walk(c, level + 1, [...path, titleOf(p)]);
  };
  await walk(page, 1, basePath);
  if (extra) out.push(extra, "");
  if (withLinked) {
    let linked = (page.links || []).map((id) => byId[id]).filter((p) => p && !p.trashed && !seen.has(p.id));
    // 連到的頁面自己也有檔案的話，只放連結，不重複整份內容
    // linkedRef 回傳路徑＝放連結；回傳 false＝不提供內容（沒有同步給 AI 的頁面）；null＝整份附上
    const refs = linkedRef ? linked.map((p) => [p, linkedRef(p)]).filter(([, r]) => r !== null && r !== undefined) : [];
    if (refs.length) {
      out.push("## 這一頁連到的頁面", "", ...refs.map(([p, r]) => (r ? `- [${titleOf(p)}](${r})` : `- ${titleOf(p)}（這一頁沒有同步給 AI，內容不提供）`)), "");
      const done = new Set(refs.map(([p]) => p.id));
      linked = linked.filter((p) => !done.has(p.id));
    }
    if (linked.length) {
      out.push("---", "", "# 附錄：這份規劃連到的頁面", "");
      for (const p of linked) await walk(p, 2, ["（連結）"]);
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

// 專案規劃範本
const h = (text, level = 2) => ({ type: "heading", props: { level }, content: [{ type: "text", text, styles: {} }] });
const para = (text) => ({ type: "paragraph", content: text ? [{ type: "text", text, styles: { italic: true, textColor: "gray" } }] : [] });
const bullet = (text = "") => ({ type: "bulletListItem", content: text ? [{ type: "text", text, styles: {} }] : [] });
const todo = (text = "") => ({ type: "checkListItem", props: { checked: false }, content: text ? [{ type: "text", text, styles: {} }] : [] });
export function planTemplate() {
  const today = new Date().toLocaleDateString("zh-TW");
  return [
    h("一句話說明"),
    para("這個東西是什麼、給誰用？（寫不出一句話，通常代表還沒想清楚）"),
    bullet(),
    h("想達成的目標"),
    para("做完時，怎樣算成功？盡量寫成看得到的結果。"),
    bullet(),
    h("這次不做的事"),
    para("先排除的功能或方向，避免越做越大。"),
    bullet(),
    h("已經決定的事"),
    para("確定了就寫在這裡，AI 會把這些當成不能改的前提。"),
    bullet(),
    h("還不確定、待決定"),
    para("還在猶豫的地方，可以寫下幾個選項和你在意的點。"),
    todo(),
    h("目前階段與下一步"),
    para("現在做到哪、下一個階段只要完成什麼。"),
    todo(),
    h("想法暫存區"),
    para("天馬行空的點子先放這裡，還不急著做。"),
    bullet(),
    h("變更紀錄"),
    para("每次改方向時記一筆：日期、改了什麼、為什麼。"),
    bullet(`${today}：建立規劃`),
  ];
}

// 把一頁（和子頁面）整理成：Markdown 文字＋圖片檔（筆記圖片、白板截圖）
// boardCache：白板內容沒變就沿用上次的截圖（避免重畫）
const safeName = (t) => String(t || "").replace(/[\\/:*?"<>|#%]/g, "_").trim() || "未命名";
async function sha(text) {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

export async function buildBundle(page, opts, { reuseBoard } = {}) {
  const files = []; // { name, bytes?, reuse?, hash? }
  const done = new Map();
  const assets = {
    async image(url) {
      if (!url?.startsWith("nf://")) return null;
      if (done.has(url)) return done.get(url);
      const id = url.slice(5);
      const f = await store.getFile(id).catch(() => null);
      if (!f?.data) return null;
      const ext = (f.mime || "image/webp").split("/")[1].replace("jpeg", "jpg").replace("svg+xml", "svg");
      const name = `圖片-${id.replace(/^img-/, "").slice(0, 8)}.${ext}`;
      files.push({ name, bytes: b64ToBytes(f.data.split(",")[1]) });
      done.set(url, "images/" + name);
      return "images/" + name;
    },
    async board(id, body) {
      const key = "board:" + id;
      if (done.has(key)) return done.get(key);
      if (!body) return null;
      const name = `白板-${safeName(titleOf(opts.byId[id]))}-${id.slice(0, 4)}.png`;
      const hash = await sha(body);
      if (reuseBoard?.(name, hash)) {
        files.push({ name, reuse: true, hash });
      } else {
        const blob = await boardPng(body).catch(() => null);
        if (!blob) return null;
        files.push({ name, bytes: new Uint8Array(await blob.arrayBuffer()), hash });
      }
      done.set(key, "images/" + name);
      return "images/" + name;
    },
  };
  const md = await pageToMarkdown(page, { ...opts, assets });
  return { md, files, title: safeName(titleOf(page)) };
}

// 下載成壓縮檔：規劃.md + images/
export async function pageToZip(page, opts) {
  const { default: JSZip } = await import("jszip");
  const { md, files, title } = await buildBundle(page, opts);
  const zip = new JSZip();
  const img = zip.folder("images");
  files.forEach((f) => img.file(f.name, f.bytes));
  zip.file(title + ".md", md);
  return { blob: await zip.generateAsync({ type: "blob" }), name: title + ".zip", images: files.length };
}
