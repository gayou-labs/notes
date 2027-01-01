// AI 對心智圖的修改：找到分支、改文字、刪除、加子分支、搬移；以及審閱時「哪些接受」怎麼合成最後的圖。
// 全部以分支 ID 為準：沒改到的分支，左右位置、收合狀態都不變。
const clone = (x) => JSON.parse(JSON.stringify(x));
const norm = (t) =>
  String(t || "")
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[“”「」『』"]/g, '"')
    .replace(/[‘’']/g, "'")
    .toLowerCase();
const kidsOf = (n) => (n.children ||= []);

// id → { node, parent, index }
export function indexMap(root) {
  const m = new Map([[root.id, { node: root, parent: null, index: 0 }]]);
  const walk = (n) => kidsOf(n).forEach((c, i) => (m.set(c.id, { node: c, parent: n, index: i }), walk(c)));
  walk(root);
  return m;
}
const inside = (n, id) => n.id === id || kidsOf(n).some((c) => inside(c, id));

// 找分支：寫分支的文字；同名的可以寫「上層 > 分支」
function findNode(root, text, title) {
  const w = norm(text);
  const all = [...indexMap(root).values()].filter((x) => x.parent);
  let hits = all.filter((x) => norm(x.node.text) === w);
  if (!hits.length && /[>＞→]/.test(text)) {
    const path = text.split(/\s*[>＞→]\s*/).map(norm).filter(Boolean);
    const idx = indexMap(root);
    hits = all.filter((x) => {
      let q = x;
      for (let i = path.length - 1; i >= 0; i--) {
        if (!q) return false;
        if (!q.parent) return i === 0 && (path[0] === norm(title) || /^(中心|中心主題)$/.test(path[0]));
        if (norm(q.node.text) !== path[i]) return false;
        q = idx.get(q.parent.id);
      }
      return true;
    });
  }
  if (!hits.length && (w === norm(title) || /^(中心|中心主題|root)$/.test(w))) return { node: root, parent: null, many: false };
  return hits.length ? { ...hits[0], many: hits.length > 1 } : null;
}

const grams = (t) => {
  const s = norm(t);
  return new Set(s.length < 2 ? [s] : [...s].slice(1).map((c, i) => s[i] + c));
};
function alike(a, b) {
  const A = grams(a), B = grams(b);
  let n = 0;
  A.forEach((g) => B.has(g) && n++);
  return (2 * n) / (A.size + B.size || 1);
}
// 把 old 的子分支改成 put 的樣子，認得出是同一個分支的就沿用。quoted：原文有提到的部分（沒提到的分支不動）；null＝全部
function reconcile(old, quoted, put) {
  const kids = kidsOf(old);
  const left = quoted ? [...quoted] : null;
  const pool = kids.filter((k) => {
    if (!left) return true;
    const i = left.findIndex((q) => norm(q.text) === norm(k.text));
    if (i < 0) return false;
    k._q = left.splice(i, 1)[0];
    return true;
  });
  const free = new Set(pool);
  const pair = new Map();
  put.forEach((p) => {
    const k = [...free].find((x) => norm(x.text) === norm(p.text));
    if (k) pair.set(p, k), free.delete(k);
  });
  put.forEach((p) => {
    if (pair.has(p) || !free.size) return;
    const best = [...free].map((k) => [k, alike(k.text, p.text)]).sort((a, b) => b[1] - a[1])[0];
    if (best[1] >= 0.4) pair.set(p, best[0]), free.delete(best[0]);
  });
  const out = put.map((p) => {
    const k = pair.get(p);
    if (!k) return p;
    if (norm(k.text) !== norm(p.text)) k.text = p.text;
    const q = k._q?.children || null;
    delete k._q;
    reconcile(k, quoted ? q || [] : null, p.children || []);
    return k;
  });
  // 原文沒提到的分支：留在它原本前一個分支的後面
  kids.forEach((k, i) => {
    if (pool.includes(k)) return;
    const prev = kids.slice(0, i).reverse().find((x) => out.includes(x));
    out.splice(prev ? out.indexOf(prev) + 1 : 0, 0, k);
  });
  pool.forEach((k) => delete k._q);
  old.children = out;
}
// 一邊消失、另一邊出現一模一樣的分支 → 其實是搬家，沿用原本的 ID 和設定
function keepMoved(before, root) {
  const a = indexMap(before.root), b = indexMap(root);
  const gone = [...a.values()].filter((x) => x.parent && !b.has(x.node.id));
  for (const x of [...b.values()].filter((y) => y.parent && !a.has(y.node.id))) {
    const i = gone.findIndex((g) => norm(g.node.text) === norm(x.node.text) && norm(g.node.text));
    if (i < 0) continue;
    const { children, side, ...own } = gone.splice(i, 1)[0].node;
    Object.assign(x.node, own);
  }
}

export function replaceMap(map, nodes) {
  const out = clone(map);
  reconcile(out.root, null, clone(nodes));
  keepMoved(map, out.root);
  return out;
}
export function appendMap(map, nodes) {
  const out = clone(map);
  out.root.children = [...kidsOf(out.root), ...clone(nodes)];
  return out;
}

// 每一處修改：parse(文字) 會把縮排清單變成分支
export function applyMapHunks(map, hunks, title, parse) {
  const out = clone(map);
  const results = [];
  for (const h of hunks) {
    const want = parse(h.find);
    const put = h.put ? parse(h.put) : [];
    if (!want.length) {
      results.push({ ok: false, why: "原文是空的" });
      continue;
    }
    const at = findNode(out.root, want[0].text, title);
    if (!at) {
      results.push({ ok: false, why: "找不到這個分支（可能已經改過）" });
      continue;
    }
    const { node, parent, many } = at;
    if (h.kind === "under") {
      kidsOf(node).push(...put);
      results.push({ ok: true, many });
    } else if (h.kind === "move") {
      const to = put[0] && findNode(out.root, put[0].text, title);
      if (!parent) results.push({ ok: false, why: "中心主題不能搬移" });
      else if (!to) results.push({ ok: false, why: "找不到要搬去的分支" });
      else if (inside(node, to.node.id)) results.push({ ok: false, why: "不能搬到自己底下" });
      else {
        parent.children.splice(parent.children.indexOf(node), 1);
        delete node.side;
        kidsOf(to.node).push(node);
        results.push({ ok: true, many: many || to.many });
      }
    } else if (!parent) results.push({ ok: false, why: "中心主題的文字就是頁面標題，請在頁面上改" });
    else if (want.length > 1) results.push({ ok: false, why: "一處只能對一個分支，請分開寫" });
    else if (h.kind === "after" || h.kind === "before") {
      put.forEach((p) => node.side && (p.side = node.side));
      parent.children.splice(parent.children.indexOf(node) + (h.kind === "after" ? 1 : 0), 0, ...put);
      results.push({ ok: true, many });
    } else if (!put.length) {
      parent.children.splice(parent.children.indexOf(node), 1);
      results.push({ ok: true, many });
    } else {
      node.text = put[0].text;
      reconcile(node, want[0].children, put[0].children);
      parent.children.splice(parent.children.indexOf(node) + 1, 0, ...put.slice(1));
      results.push({ ok: true, many });
    }
  }
  return { map: out, results };
}

/* ---------- 審閱 ---------- */
// 每個有變動的分支一處：{ id, add, del, mod, move, from, to }
export function mapUnits(old, next) {
  const a = indexMap(old.root), b = indexMap(next.root);
  const units = new Map();
  const name = (x) => (x?.parent ? x.node.text || "（空白）" : "中心");
  for (const [id, x] of b) {
    if (!x.parent) continue;
    const o = a.get(id);
    if (!o) {
      units.set(id, { id, add: true });
      continue;
    }
    const mod = (o.node.text || "") !== (x.node.text || "");
    const move = o.parent.id !== x.parent.id;
    if (mod || move) units.set(id, { id, mod, move, from: name(a.get(o.parent.id)), to: name(b.get(x.parent.id)) });
  }
  // 同一層只換了順序：找出最少需要移動的那幾個
  for (const [, x] of b) {
    const o = a.get(x.node.id);
    if (!o) continue;
    const same = x.node.children.filter((c) => a.get(c.id)?.parent.id === x.node.id);
    const pos = same.map((c) => a.get(c.id).index);
    const L = pos.map(() => 1), P = pos.map(() => -1);
    pos.forEach((v, i) => {
      for (let j = 0; j < i; j++) if (pos[j] < v && L[j] + 1 > L[i]) (L[i] = L[j] + 1), (P[i] = j);
    });
    const keep = new Set();
    for (let i = L.indexOf(Math.max(0, ...L)); i >= 0; i = P[i]) keep.add(i);
    same.forEach((c, i) => {
      if (keep.has(i)) return;
      units.set(c.id, { ...(units.get(c.id) || { id: c.id }), move: true, order: true });
    });
  }
  // 刪除：整串只算一處（上層已經算了就不重複）
  for (const [id, x] of a) if (x.parent && !b.has(id) && (b.has(x.parent.id) || !x.parent)) units.set(id, { id, del: true });
  return units;
}
// 接受一個分支時，它的上層如果也是新增的要一起接受；不接受上層，底下新增的（和搬進去的）也一起不接受
export function linkDecision(next, units, dec, id, v) {
  const out = { ...dec, [id]: v };
  const b = indexMap(next.root);
  if (v === true && !units.get(id)?.del) for (let q = b.get(id)?.parent; q; q = b.get(q.id)?.parent) if (units.get(q.id)?.add) out[q.id] = true;
  if (v === false && units.get(id)?.add) {
    const walk = (n) => kidsOf(n).forEach((c) => (units.has(c.id) && (units.get(c.id).add || units.get(c.id).move) && (out[c.id] = false), walk(c)));
    walk(b.get(id).node);
  }
  return out;
}
export function buildMap(old, next, units, dec) {
  const out = clone(old);
  const b = indexMap(next.root);
  const yes = (id) => dec[id] === true;
  // 放到 next 裡的位置：接在前一個同層分支後面
  const place = (node, id) => {
    const { parent, index } = b.get(id);
    const to = indexMap(out.root).get(parent.id)?.node;
    if (!to || inside(node, to.id)) return false;
    const cur = indexMap(out.root).get(node.id);
    if (cur) cur.parent.children.splice(cur.parent.children.indexOf(node), 1);
    const prev = parent.children.slice(0, index).reverse().find((p) => to.children.some((c) => c.id === p.id));
    kidsOf(to).splice(prev ? to.children.findIndex((c) => c.id === prev.id) + 1 : 0, 0, node);
    return true;
  };
  for (const [id, x] of b) {
    const u = units.get(id);
    if (!u || !yes(id)) continue;
    if (u.add) {
      const { children, ...own } = x.node;
      place({ ...clone(own), children: [] }, id);
      continue;
    }
    const node = indexMap(out.root).get(id)?.node;
    if (!node) continue;
    if (u.mod) node.text = x.node.text;
    if (u.move && place(node, id) && !u.order) x.node.side ? (node.side = x.node.side) : delete node.side;
  }
  for (const [id, u] of units) {
    if (!u.del || !yes(id)) continue;
    const at = indexMap(out.root).get(id);
    if (!at) continue;
    // 裡面有要搬走、但你沒接受搬移的分支：不能跟著刪掉，留在原本的上一層
    const saved = [];
    const walk = (n) => {
      n.children = kidsOf(n).filter((c) => (b.has(c.id) ? (saved.push(c), false) : (walk(c), true)));
    };
    walk(at.node);
    at.parent.children.splice(at.parent.children.indexOf(at.node), 1, ...saved);
  }
  return out;
}
// 審閱畫面：新的圖＋被刪的分支（留在原位）＋搬走的分支在原位留一個影子
export function unionMap(old, next, units) {
  const out = clone(next);
  const a = indexMap(old.root);
  const strip = (n) => ({ ...n, gone: true, children: kidsOf(n).filter((c) => !indexMap(out.root).has(c.id)).map(strip) });
  for (const [id, x] of a) {
    const u = units.get(id);
    if (!u || (!u.del && !(u.move && !u.order))) continue;
    const to = indexMap(out.root).get(x.parent.id)?.node;
    if (!to) continue;
    const ghost = u.del ? strip(clone(x.node)) : { id: id + ":from", text: x.node.text, ghost: true, children: [] };
    if (x.node.side) ghost.side = x.node.side;
    const prev = x.parent.children.slice(0, x.index).reverse().find((p) => to.children.some((c) => c.id === p.id || c.id === p.id + ":from"));
    to.children.splice(prev ? to.children.findIndex((c) => c.id === prev.id || c.id === prev.id + ":from") + 1 : 0, 0, ghost);
  }
  // 有變動的地方一定要展開；其他收合的照舊
  const touched = (n) => {
    const hit = kidsOf(n).map(touched).some(Boolean);
    if (hit) n.collapsed = false;
    return hit || units.has(n.id) || n.gone || n.ghost;
  };
  touched(out.root);
  return out;
}
