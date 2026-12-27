// 在頁面上審閱 AI 的建議：比較「現在的內容」和「套用建議後的內容」，
// 切成一處一處（新增／刪除／修改），讓你逐一接受或拒絕，最後只套用接受的部分
import { getPage, titleOf } from "./registry.js";

export const inlineText = (content) => {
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

// 攤平成一行一個段落（記住縮排層級），比較和組回去都比較簡單
function flatten(blocks, depth = 0, out = []) {
  for (const b of blocks || []) {
    const { children, ...own } = b;
    const text = inlineText(b.content);
    out.push({ b: own, depth, id: b.id, key: [b.type, b.props?.level || "", b.props?.checked ? 1 : 0, text].join("|"), text });
    flatten(children, depth + 1, out);
  }
  return out;
}
const same = (a, b) => JSON.stringify(a.b.content) === JSON.stringify(b.b.content) && a.b.type === b.b.type && JSON.stringify(a.b.props || {}) === JSON.stringify(b.b.props || {});

// 逐字比較（中文以字為單位）
export function charDiff(a, b) {
  if (a.length * b.length > 2_000_000) return [{ k: "-", t: a }, { k: "+", t: b }];
  const n = a.length,
    m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  const push = (k, t) => (out.length && out.at(-1).k === k ? (out.at(-1).t += t) : out.push({ k, t }));
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) push(" ", a[i++]), j++;
    else if (L[i + 1][j] >= L[i][j + 1]) push("-", a[i++]);
    else push("+", b[j++]);
  }
  while (i < n) push("-", a[i++]);
  while (j < m) push("+", b[j++]);
  return out;
}

// ops：{ k: "eq" | "add" | "del" | "mod", old, neu, unit }
export function computeOps(oldBlocks, newBlocks) {
  const A = flatten(oldBlocks),
    B = flatten(newBlocks);
  const n = A.length,
    m = B.length;
  const match = (x, y) => x.id === y.id || x.key === y.key;
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = match(A[i], B[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const raw = [];
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (match(A[i], B[j])) {
      raw.push(same(A[i], B[j]) && A[i].depth === B[j].depth ? { k: "eq", old: A[i], neu: B[j] } : { k: "mod", old: A[i], neu: B[j] });
      i++, j++;
    } else if (L[i + 1][j] >= L[i][j + 1]) raw.push({ k: "del", old: A[i++] });
    else raw.push({ k: "add", neu: B[j++] });
  }
  while (i < n) raw.push({ k: "del", old: A[i++] });
  while (j < m) raw.push({ k: "add", neu: B[j++] });
  // 相鄰的「刪一段＋加一段」而且種類一樣 → 當成修改那一段
  const ops = [];
  for (let x = 0; x < raw.length; x++) {
    const o = raw[x];
    if (o.k === "del" && raw[x + 1]?.k === "add" && raw[x + 1].neu.b.type === o.old.b.type) {
      ops.push({ k: "mod", old: o.old, neu: raw[x + 1].neu });
      x++;
    } else ops.push(o);
  }
  // 連在一起的變動裡，把「刪除」排到「新增」後面：
  // 不接受刪除時，新加的內容才會留在 AI 原本要插的位置（緊接在上一段後面）
  for (let s = 0; s < ops.length; ) {
    if (ops[s].k === "eq") {
      s++;
      continue;
    }
    let e = s;
    while (e < ops.length && ops[e].k !== "eq") e++;
    const run = ops.slice(s, e);
    ops.splice(s, e - s, ...run.filter((o) => o.k !== "del"), ...run.filter((o) => o.k === "del"));
    s = e;
  }
  let u = 0;
  ops.forEach((o) => o.k !== "eq" && (o.unit = "u" + u++));
  return ops;
}

// decisions：unit → true（接受）／false（不接受）；沒決定的當成不接受
export function buildFinal(ops, decisions) {
  const list = [];
  for (const o of ops) {
    const yes = decisions[o.unit] === true;
    if (o.k === "eq") list.push(o.old);
    else if (o.k === "del") !yes && list.push(o.old);
    else if (o.k === "add") yes && list.push(o.neu);
    else list.push(yes ? o.neu : o.old);
  }
  // 依縮排層級組回樹狀
  const roots = [];
  const stack = [];
  for (const e of list) {
    const node = { ...e.b, children: [] };
    const d = Math.min(e.depth, stack.length);
    stack.length = d;
    (d === 0 ? roots : stack[d - 1].children).push(node);
    stack.push(node);
  }
  return roots;
}
