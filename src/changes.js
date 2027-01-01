// 兩個版本之間改了什麼：以段落（文件）、分支（心智圖）、圖形（白板）為單位列出來，
// 點一下可以跳到頁面上對應的位置並閃一下
import { getPage, titleOf } from "./registry.js";

const parse = (body) => {
  try {
    return body ? JSON.parse(body) : null;
  } catch {
    return null;
  }
};

/* ---------- 文件 ---------- */
const inlineText = (content) => {
  if (!content) return "";
  if (content.type === "tableContent")
    return (content.rows || []).map((r) => r.cells.map((c) => inlineText(Array.isArray(c) ? c : c?.content)).join(" ｜ ")).join(" ／ ");
  if (!Array.isArray(content)) return "";
  return content
    .map((c) =>
      c.type === "text" ? c.text : c.type === "link" ? inlineText(c.content) : c.type === "pageLink" ? "[[" + (getPage(c.props?.pageId) ? titleOf(getPage(c.props.pageId)) : "") + "]]" : "",
    )
    .join("");
};
const LABEL = {
  heading: "標題",
  bulletListItem: "清單",
  numberedListItem: "編號清單",
  checkListItem: "待辦",
  table: "表格",
  image: "圖片",
  boardEmbed: "嵌入白板",
  htmlEmbed: "HTML",
  codeBlock: "程式碼",
  quote: "引用",
};
function blockText(b) {
  const t = inlineText(b.content).trim();
  if (b.type === "checkListItem") return (b.props?.checked ? "☑ " : "☐ ") + t;
  if (b.type === "boardEmbed") return "嵌入白板「" + titleOf(getPage(b.props?.pageId) || {}) + "」";
  if (b.type === "image") return "圖片" + (b.props?.caption ? "：" + b.props.caption : "");
  return t || (LABEL[b.type] ? `（${LABEL[b.type]}）` : "（空白段落）");
}
function flatBlocks(blocks, out = []) {
  for (const b of blocks || []) {
    const { children, ...own } = b;
    out.push({ id: b.id, sig: JSON.stringify(own), text: blockText(b), empty: b.type === "paragraph" && !inlineText(b.content).trim() });
    flatBlocks(children, out);
  }
  return out;
}

/* ---------- 心智圖 ---------- */
function flatNodes(map) {
  const out = [];
  const walk = (n, depth) => {
    for (const c of n.children || []) {
      out.push({ id: c.id, sig: c.text || "", text: c.text || "（空白）", depth, up: n.id, upText: depth ? n.text || "（空白）" : "中心" });
      walk(c, depth + 1);
    }
  };
  if (map?.root) walk(map.root, 0);
  return out;
}

/* ---------- 白板 ---------- */
const SHAPE = { rectangle: "矩形", ellipse: "圓形", diamond: "菱形", arrow: "箭頭", line: "線條", freedraw: "手繪", text: "文字", image: "圖片", frame: "框架", embeddable: "嵌入的筆記" };
function flatElements(scene) {
  return (scene?.elements || [])
    .filter((e) => !e.isDeleted)
    .map((e) => ({ id: e.id, sig: String(e.version), text: (e.text ? `「${e.text.replace(/\s+/g, " ").slice(0, 40)}」` : "") + (SHAPE[e.type] || e.type) }));
}

// kind：add＝新增（只在新版有）、mod＝修改、del＝刪除（只在舊版有）
export function computeChanges(type, beforeBody, afterBody) {
  const a = parse(beforeBody),
    b = parse(afterBody);
  let A, B;
  if (type === "mindmap") (A = flatNodes(a)), (B = flatNodes(b));
  else if (type === "board") (A = flatElements(a)), (B = flatElements(b));
  else {
    if ((beforeBody && !Array.isArray(a)) || (afterBody && !Array.isArray(b))) return null;
    (A = flatBlocks(a || [])), (B = flatBlocks(b || []));
  }
  const am = new Map(A.map((x) => [x.id, x]));
  const bm = new Map(B.map((x) => [x.id, x]));
  const out = [];
  // 依新版的順序列出新增、修改；刪除的放在它原本前一個段落後面
  B.forEach((x) => {
    const o = am.get(x.id);
    if (!o) !x.empty && out.push({ kind: "add", id: x.id, newText: x.text });
    else if (o.sig !== x.sig || o.up !== x.up) {
      const moved = o.up !== x.up;
      out.push({ kind: "mod", id: x.id, oldText: o.text + (moved ? `（在「${o.upText}」底下）` : ""), newText: x.text + (moved ? `（搬到「${x.upText}」底下）` : "") });
    }
  });
  A.forEach((x, i) => {
    if (bm.has(x.id) || x.empty) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = out.findIndex((c) => c.id === A[j].id);
      if (k >= 0) {
        at = k + 1;
        break;
      }
      if (bm.has(A[j].id)) {
        const k2 = B.findIndex((y) => y.id === A[j].id);
        at = out.filter((c) => c.kind !== "del" && B.findIndex((y) => y.id === c.id) <= k2).length;
        break;
      }
    }
    out.splice(at, 0, { kind: "del", id: x.id, oldText: x.text, nearId: A.slice(0, i).reverse().find((y) => bm.has(y.id))?.id || null });
  });
  return type === "mindmap" || type === "board" ? out : regroupLines(out);
}

// 一段裡用換行隔開的幾行，被拆成好幾段時（例如 AI 在中間插入內容），改成逐行比較，
// 不然會顯示成「整段修改＋好幾段新增」，看不出真正改了哪一行
function regroupLines(list) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c.kind !== "mod" || !c.oldText.includes("\n")) {
      out.push(c);
      continue;
    }
    const group = [{ id: c.id, text: c.newText }];
    while (list[i + 1]?.kind === "add") group.push({ id: list[++i].id, text: list[i].newText });
    const oldLines = c.oldText.split("\n");
    const newLines = group.flatMap((g) => g.text.split("\n").map((t) => ({ id: g.id, t })));
    // 逐行 LCS
    const n = oldLines.length,
      m = newLines.length;
    const L = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let x = n - 1; x >= 0; x--) for (let y = m - 1; y >= 0; y--) L[x][y] = oldLines[x] === newLines[y].t ? L[x + 1][y + 1] + 1 : Math.max(L[x + 1][y], L[x][y + 1]);
    let x = 0,
      y = 0;
    const del = [],
      add = [];
    const flush = () => {
      while (del.length && add.length) {
        const d = del.shift(),
          a = add.shift();
        out.push({ kind: "mod", id: a.id, oldText: d, newText: a.t });
      }
      // 空行的增減（多按的換行）不列出來
      add.forEach((a) => a.t.trim() && out.push({ kind: "add", id: a.id, newText: a.t }));
      del.forEach((d) => d.trim() && out.push({ kind: "del", id: c.id, oldText: d, nearId: c.id }));
      del.length = add.length = 0;
    };
    while (x < n || y < m) {
      if (x < n && y < m && oldLines[x] === newLines[y].t) {
        flush();
        x++, y++;
      } else if (y < m && (x >= n || L[x][y + 1] >= L[x + 1][y])) add.push(newLines[y++]);
      else del.push(oldLines[x++]);
    }
    flush();
  }
  return out;
}

// 跳到頁面上的位置並閃一下（手機上先關掉側邊面板，才看得到頁面）
export function jumpTo(page, change, closePanel) {
  if (window.innerWidth <= 820) closePanel?.();
  const id = change.kind === "del" ? change.nearId : change.id;
  if (!id) return;
  const ev = page.type === "mindmap" ? "focus-node" : page.type === "board" ? "focus-element" : "focus-block";
  setTimeout(() => window.dispatchEvent(new CustomEvent(ev, { detail: { pageId: page.id, id } })), window.innerWidth <= 820 ? 250 : 0);
}

// 文件：找到段落、捲過去、閃三下
// （不直接改編輯器裡的元素，編輯器會把外加的樣式洗掉；改成在段落上方疊一層會閃的底色）
export function flashBlock(id) {
  const el = document.querySelector(`.bn-editor .bn-block-outer[data-id="${CSS.escape(id)}"]`);
  if (!el) return false;
  const box = el.closest(".content") || document.body;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  const content = el.querySelector(".bn-block-content") || el;
  const r = content.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  const hl = document.createElement("div");
  hl.className = "flash-overlay flash-hl";
  Object.assign(hl.style, {
    top: r.top - b.top + box.scrollTop - 3 + "px",
    left: r.left - b.left + box.scrollLeft - 6 + "px",
    width: r.width + 12 + "px",
    height: r.height + 6 + "px",
  });
  box.querySelectorAll(".flash-overlay").forEach((x) => x.remove());
  box.appendChild(hl);
  setTimeout(() => hl.remove(), 2600);
  return true;
}

// 留言裡引用的一句話 → 找出頁面上是哪一段／哪個分支／哪個圖形（找不到回傳 null）
export function findByText(type, body, quote) {
  const n = (t) => String(t || "").normalize("NFKC").replace(/\s+/g, "").replace(/[“”「」『』"]/g, '"').toLowerCase();
  const q = n(quote).replace(/^["']|["']$/g, "");
  if (!q) return null;
  const data = parse(body);
  const list = type === "mindmap" ? flatNodes(data) : type === "board" ? flatElements(data) : Array.isArray(data) ? flatBlocks(data) : [];
  const hit = list.find((x) => n(x.text) === q) || list.find((x) => n(x.text).includes(q)) || (q.length >= 6 && list.find((x) => n(x.text).length >= 4 && q.includes(n(x.text))));
  return hit ? hit.id : null;
}
