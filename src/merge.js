// 兩台裝置同時改同一頁時的合併（不整頁覆蓋）
//  - 文件：以「段落（區塊）」為單位
//  - 心智圖：以「分支」為單位
//  - 白板：以「每個圖形」為單位
// 三方合併：base＝兩邊共同的起點，mine＝這台的版本，theirs＝另一台的版本。
// 只有一邊改的地方 → 用改過的；兩邊都改同一處 → 保留這台的（另一份會存進版本紀錄）。
// 不知道共同起點（base＝null）時，兩邊有的都留著，寧可多留也不弄丟。

export const newVer = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

function decide(b, m, t, hasBase) {
  // 回傳 [要用的值（undefined＝刪掉）, 是否衝突]
  if (m === t) return [m, false];
  if (hasBase) {
    if (m === b) return [t, false];
    if (t === b) return [m, false];
    if (m === undefined) return [t, false]; // 我刪了、對方改了 → 留下對方改的
    if (t === undefined) return [m, false]; // 對方刪了、我改了 → 留下我改的
    return [m, true];
  }
  if (m === undefined) return [t, false];
  if (t === undefined) return [m, false];
  return [m, true];
}

// 依「我這邊的順序」排，對方新增的項目插在它在對方那邊的前一個項目後面
function order(mineIds, theirsIds, keep) {
  const out = mineIds.filter((id) => keep.has(id));
  const pos = new Set(out);
  theirsIds.forEach((id, i) => {
    if (!keep.has(id) || pos.has(id)) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = out.indexOf(theirsIds[j]);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    out.splice(at, 0, id);
    pos.add(id);
  });
  return out;
}

// 比較兩個區塊「內容是否一樣」：忽略預設值、空白樣式、文字被切成幾段這類格式上的差異
const DEFAULTS = new Set(["default", "left", "", false, null, undefined]);
function canon(x) {
  if (Array.isArray(x)) {
    const arr = x.map(canon).filter((v) => v !== undefined);
    // 相鄰、樣式一樣的文字合併成一段
    const out = [];
    for (const v of arr) {
      const prev = out.at(-1);
      if (prev && v && prev.type === "text" && v.type === "text" && JSON.stringify(prev.styles || {}) === JSON.stringify(v.styles || {})) prev.text += v.text;
      else out.push(v && typeof v === "object" ? { ...v } : v);
    }
    return out.length ? out : undefined;
  }
  if (x && typeof x === "object") {
    const o = {};
    for (const k of Object.keys(x).sort()) {
      if (k === "id") continue;
      const v = canon(x[k]);
      if (DEFAULTS.has(v) || v === undefined) continue;
      if (typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length) continue;
      o[k] = v;
    }
    return o;
  }
  return x;
}
const sigOf = (x) => (x === undefined ? undefined : JSON.stringify(canon(x)));

function mergeList(base, mine, theirs, keyOf = (x) => x.id, s = sigOf) {
  const hasBase = Array.isArray(base);
  const map = (arr) => new Map((arr || []).map((x) => [keyOf(x), x]));
  const B = map(base),
    M = map(mine),
    T = map(theirs);
  const ids = new Set([...M.keys(), ...T.keys()]);
  const pick = new Map();
  let conflicts = 0;
  for (const id of ids) {
    const [v, c] = decide(s(B.get(id)), s(M.get(id)), s(T.get(id)), hasBase);
    if (c) conflicts++;
    if (v !== undefined) pick.set(id, v === s(M.get(id)) ? M.get(id) : T.get(id));
  }
  const ids2 = order([...M.keys()], [...T.keys()], new Set(pick.keys()));
  return { items: ids2.map((id) => pick.get(id)), conflicts };
}

/* ---------- 文件 ---------- */
export function mergeBlocks(base, mine, theirs) {
  const { items, conflicts } = mergeList(base, mine, theirs);
  return { blocks: items, conflicts };
}

/* ---------- 心智圖 ---------- */
// 攤平成 { id, parent, data }，合併後再組回樹
// 一邊把分支搬走、另一邊改了同一個分支的文字：兩個都保留
function combineMoveAndEdit(fb, fm, ft) {
  const B = new Map(fb.map((x) => [x.id, x]));
  const T = new Map(ft.map((x, i) => [x.id, i]));
  const sig = (x) => JSON.stringify(x.data);
  fm.forEach((m, i) => {
    const b = B.get(m.id);
    const t = ft[T.get(m.id)];
    if (!b || !t) return;
    const pm = m.parent !== b.parent, pt = t.parent !== b.parent;
    const dm = sig(m) !== sig(b), dt = sig(t) !== sig(b);
    if (!(pm || dm) || !(pt || dt)) return;
    if (pm && pt && m.parent !== t.parent) return; // 真的改到同一件事，照原本的衝突處理
    // 文字、收合、左右邊分開看：各改各的就都留下
    const data = {};
    for (const k of new Set([...Object.keys(b.data), ...Object.keys(m.data), ...Object.keys(t.data)])) {
      const [vb, vm, vt] = [b, m, t].map((x) => JSON.stringify(x.data[k]));
      if (vm !== vb && vt !== vb && vm !== vt) return;
      const v = vm !== vb ? m.data[k] : t.data[k];
      if (v !== undefined) data[k] = v;
    }
    fm[i] = ft[T.get(m.id)] = { id: m.id, parent: pm ? m.parent : t.parent, data };
  });
}
function flatten(map) {
  const out = [];
  const walk = (n, parent) => {
    const { children, ...data } = n;
    if (parent !== null) out.push({ id: n.id, parent, data });
    (children || []).forEach((c) => walk(c, n.id));
  };
  if (map?.root) walk(map.root, null);
  return out;
}
export function mergeMaps(base, mine, theirs) {
  const fb = base ? flatten(base) : null;
  const fm = flatten(mine),
    ft = flatten(theirs);
  if (fb) combineMoveAndEdit(fb, fm, ft);
  let { items, conflicts } = mergeList(fb, fm, ft);
  // 這台沒動過順序、另一台有重新排列 → 用另一台的順序
  if (fb) {
    const inAll = new Set(fb.map((x) => x.id).filter((id) => fm.some((x) => x.id === id) && ft.some((x) => x.id === id)));
    const seq = (l) => l.map((x) => x.id).filter((id) => inAll.has(id)).join();
    if (seq(fm) === seq(fb) && seq(ft) !== seq(fb)) {
      const byId = new Map(items.map((x) => [x.id, x]));
      items = order(ft.map((x) => x.id), fm.map((x) => x.id), new Set(byId.keys())).map((id) => byId.get(id));
    }
  }
  // 兩邊把分支互相搬進對方底下會繞成一圈（從中心走不到，整串會不見）：把其中一個掛回中心
  {
    const byId = new Map(items.map((x) => [x.id, x]));
    const safe = new Set();
    for (const it of items) {
      const seen = new Set();
      let q = it;
      while (q && !safe.has(q.id) && !seen.has(q.id)) seen.add(q.id), (q = byId.get(q.parent));
      if (q && seen.has(q.id)) {
        byId.set(q.id, { ...q, parent: "root" });
        items = items.map((x) => (x.id === q.id ? byId.get(q.id) : x));
        conflicts++;
      }
      seen.forEach((id) => safe.add(id));
    }
  }
  const nodes = new Map(items.map((r) => [r.id, { ...r.data, children: [] }]));
  const top = { ...(mine?.root || theirs?.root || { id: "root", text: "" }), children: [] };
  for (const r of items) {
    const parent = r.parent === top.id ? top : nodes.get(r.parent) || top; // 上層被刪了 → 掛回中心
    parent.children.push(nodes.get(r.id));
  }
  // 根節點本身（標題文字等）以這台為準
  const map = { ...(mine || theirs), root: top };
  // 排法：這台沒換、另一台換了 → 用另一台的
  if (base && mine?.layout === base.layout && theirs?.layout) map.layout = theirs.layout;
  return { map, conflicts };
}

/* ---------- 白板 ---------- */
// Excalidraw 的每個圖形都有 version：同一個圖形兩邊都改過，就用版本號比較新的那個
export function mergeBoards(base, mine, theirs) {
  const hasBase = !!base;
  const B = new Map((base?.elements || []).map((e) => [e.id, e]));
  const M = new Map((mine?.elements || []).map((e) => [e.id, e]));
  const T = new Map((theirs?.elements || []).map((e) => [e.id, e]));
  const pick = new Map();
  let conflicts = 0;
  for (const id of new Set([...M.keys(), ...T.keys()])) {
    const b = B.get(id),
      m = M.get(id),
      t = T.get(id);
    if (m && t) {
      const changedM = !b || b.version !== m.version,
        changedT = !b || b.version !== t.version;
      if (changedM && changedT && m.version !== t.version && hasBase) conflicts++;
      const win = t.version > m.version || (t.version === m.version && t.versionNonce < m.versionNonce) ? t : m;
      pick.set(id, win);
    } else if (m) {
      // 對方沒有：對方刪了（我沒改）→ 刪；否則留
      if (hasBase && b && b.version === m.version) continue;
      pick.set(id, m);
    } else if (t) {
      if (hasBase && b && b.version === t.version) continue;
      pick.set(id, t);
    }
  }
  const ids = order([...M.keys()], [...T.keys()], new Set(pick.keys()));
  const elements = ids.map((id) => pick.get(id));
  const fileIds = [...new Set([...(mine?.fileIds || []), ...(theirs?.fileIds || [])])].filter((f) =>
    elements.some((e) => e.type === "image" && e.fileId === f),
  );
  return { scene: { ...(theirs || {}), ...(mine || {}), elements, fileIds }, conflicts };
}
