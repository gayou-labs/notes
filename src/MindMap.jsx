// 心智圖：想到什麼就往外長。Tab＝子分支、Enter＝同層分支、F2／雙擊＝編輯、Delete＝刪除、拖曳＝搬到別的分支
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { store, CLIENT_ID, uid16, warnIfLarge } from "./store.js";
import { actions, titleOf, touchPage } from "./registry.js";
import { mergeMaps, newVer } from "./merge.js";
import { autoVersion, noteConflict, findVersionBody } from "./versions.js";

const COLORS = ["#E07A5F", "#3D8BD9", "#59A96A", "#C77DFF", "#E9A23B", "#2EC4B6", "#F15BB5", "#8D99AE"];
const GAP_X = 56;
const GAP_Y = 14;
const MAX_W = 240;

export const newNode = (text = "") => ({ id: uid16(), text, children: [] });
export function emptyMap() {
  return { root: { id: "root", text: "", children: [newNode("想法 1"), newNode("想法 2"), newNode("想法 3")] } };
}
export function parseMap(data) {
  try {
    const m = JSON.parse(data?.body || "null");
    if (m?.root) return m;
  } catch {}
  return null;
}
// 給 AI 的大綱
export function mapToOutline(map, title) {
  const out = [];
  const walk = (n, d) => {
    for (const c of n.children || []) {
      out.push("  ".repeat(d) + "- " + (c.text || "（空白）").replace(/\n/g, " "));
      walk(c, d + 1);
    }
  };
  if (map?.root) walk(map.root, 0);
  return out.length ? ["心智圖（中心：" + title + "）", "", ...out] : ["（空白心智圖）"];
}

/* ---------- 量文字大小、排版 ---------- */
let ctx2d = null;
function measure(text, root) {
  if (!ctx2d) ctx2d = document.createElement("canvas").getContext("2d");
  ctx2d.font = `${root ? 600 : 400} ${root ? 17 : 14}px "Noto Sans TC","PingFang TC","Microsoft JhengHei",sans-serif`;
  const padX = root ? 48 : 36, // 內距＋邊框＋字型差異的緩衝
    lineH = root ? 24 : 20,
    padY = root ? 22 : 12;
  const lines = [];
  for (const para of String(text || " ").split("\n")) {
    let cur = "";
    for (const ch of para) {
      if (ctx2d.measureText(cur + ch).width > MAX_W - padX && cur) {
        lines.push(cur);
        cur = ch;
      } else cur += ch;
    }
    lines.push(cur);
  }
  const w = Math.min(MAX_W, Math.max(root ? 110 : 56, ...lines.map((l) => ctx2d.measureText(l).width + padX)));
  return { w: Math.ceil(w), h: lines.length * lineH + padY };
}

// 四種排法：內容都一樣，只是擺放方式不同
export const LAYOUTS = [
  { id: "right", name: "往右展開", hint: "層次多、文字長", icon: "M3 12h5M8 12c3 0 2-6 5-6h2M8 12h7M8 12c3 0 2 6 5 6h2" },
  { id: "both", name: "左右展開", hint: "發想、分支很多", icon: "M9 12h6M15 12c3 0 2-6 6-6M15 12c3 0 2 6 6 6M9 12c-3 0-2-6-6-6M9 12c-3 0-2 6-6 6" },
  { id: "down", name: "組織圖", hint: "上下關係、分工", icon: "M12 4v8M4 19v-7h16v7M12 12v7" },
  { id: "list", name: "樹狀清單", hint: "內容多、手機上看", icon: "M5 4v15h5M5 9h5M5 14h5M13 9h7M13 14h7M13 19h7" },
];
const DOWN_X = 18,
  DOWN_Y = 46,
  LIST_X = 30,
  LIST_Y = 12;

// extra(分支)：審閱畫面用，回傳 { text, w } 讓那個分支多留一點空間
export function layout(root, rootText, mode, extra) {
  const pos = {};
  const size = (n) => {
    const x = n !== root && extra?.(n);
    if (!x) return measure(n === root ? rootText : n.text, n === root);
    const s = measure(x.text, false);
    return { w: s.w + x.w, h: Math.max(s.h, 38) };
  };
  const kidsOf = (n) => (n.collapsed ? [] : n.children || []);
  const colorOf = (depth, i, color) => (depth === 0 ? COLORS[i % COLORS.length] : color);
  const S = new Map(); // id → 自己的大小、整串的大小
  const put = (n, x, y, color, depth, parentId, dir) => {
    const { s } = S.get(n.id);
    pos[n.id] = { x, y, w: s.w, h: s.h, color, depth, parentId, node: n, dir };
  };

  if (mode === "list") {
    let y = 0;
    const walk = (n, x, color, depth, parentId) => {
      const s = size(n);
      S.set(n.id, { s });
      put(n, x, y, color, depth, parentId, "list");
      y += s.h + LIST_Y;
      kidsOf(n).forEach((c, i) => walk(c, x + LIST_X, colorOf(depth, i, color), depth + 1, n.id));
    };
    walk(root, 0, "#2F3437", 0, null);
    return { pos, mode };
  }

  if (mode === "down") {
    const calc = (n) => {
      const s = size(n);
      const ks = kidsOf(n);
      const kw = ks.reduce((a, c) => a + calc(c), 0) + Math.max(0, ks.length - 1) * DOWN_X;
      const w = Math.max(s.w, kw);
      S.set(n.id, { s, w, kw });
      return w;
    };
    calc(root);
    const place = (n, left, y, color, depth, parentId) => {
      const { s, w, kw } = S.get(n.id);
      put(n, left + w / 2 - s.w / 2, y, color, depth, parentId, "down");
      let cx = left + (w - kw) / 2;
      kidsOf(n).forEach((c, i) => {
        place(c, cx, y + s.h + DOWN_Y, colorOf(depth, i, color), depth + 1, n.id);
        cx += S.get(c.id).w + DOWN_X;
      });
    };
    place(root, 0, 0, "#2F3437", 0, null);
    return { pos, mode };
  }

  const sum = (ks) => ks.reduce((a, c) => a + S.get(c.id).h, 0) + Math.max(0, ks.length - 1) * GAP_Y;
  const calc = (n) => {
    const s = size(n);
    const ks = kidsOf(n);
    ks.forEach(calc);
    const kh = sum(ks);
    S.set(n.id, { s, kh, h: Math.max(s.h, kh) });
  };
  calc(root);
  const place = (n, edge, top, color, depth, parentId, dir) => {
    const { h, s, kh } = S.get(n.id);
    put(n, dir > 0 ? edge : edge - s.w, top + h / 2 - s.h / 2, color, depth, parentId, dir);
    let cy = top + (h - kh) / 2;
    kidsOf(n).forEach((c, i) => {
      place(c, dir > 0 ? edge + s.w + GAP_X : edge - s.w - GAP_X, cy, colorOf(depth, i, color), depth + 1, n.id, dir);
      cy += S.get(c.id).h + GAP_Y;
    });
  };
  if (mode === "both") {
    // 每個主分支記得自己在哪一邊（side）；還沒決定的，看內容多寡自動平衡
    const ks = kidsOf(root);
    const side = new Map(ks.map((c) => [c.id, c.side === 1 || c.side === -1 ? c.side : 0]));
    const H = (d) => sum(ks.filter((c) => side.get(c.id) === d));
    if (ks.every((c) => !side.get(c.id))) {
      // 全部都還沒決定：照順序切成兩半，前半放右邊，選兩邊高度最接近的切法
      let best = { diff: Infinity, at: ks.length };
      for (let i = 1; i <= ks.length; i++) {
        const diff = Math.abs(sum(ks.slice(0, i)) - sum(ks.slice(i)));
        if (diff < best.diff) best = { diff, at: i };
      }
      ks.forEach((c, i) => side.set(c.id, i < best.at ? 1 : -1));
    } else ks.forEach((c) => side.get(c.id) || side.set(c.id, H(1) <= H(-1) ? 1 : -1));
    const { s } = S.get(root.id);
    put(root, 0, -s.h / 2, "#2F3437", 0, null, 1);
    [1, -1].forEach((dir) => {
      const list = ks.filter((c) => side.get(c.id) === dir);
      let cy = -sum(list) / 2;
      list.forEach((c) => {
        place(c, dir > 0 ? s.w + GAP_X : -GAP_X, cy, COLORS[ks.indexOf(c) % COLORS.length], 1, root.id, dir);
        cy += S.get(c.id).h + GAP_Y;
      });
    });
    return { pos, mode };
  }
  place(root, 0, 0, "#2F3437", 0, null, 1);
  return { pos, mode: "right" };
}
export function linePath(p, n) {
  if (n.dir === "list") {
    const x = p.x + 14,
      y = n.y + n.h / 2;
    return `M${x},${p.y + p.h} V${y - 7} Q${x},${y} ${x + 7},${y} H${n.x}`;
  }
  if (n.dir === "down") {
    const x1 = p.x + p.w / 2,
      y1 = p.y + p.h,
      x2 = n.x + n.w / 2,
      my = (y1 + n.y) / 2;
    return `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${n.y}`;
  }
  const x1 = n.dir > 0 ? p.x + p.w : p.x,
    y1 = p.y + p.h / 2,
    x2 = n.dir > 0 ? n.x : n.x + n.w,
    y2 = n.y + n.h / 2,
    mx = (x1 + x2) / 2;
  return `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
}
function bounds(L) {
  const ps = Object.values(L.pos);
  const x = Math.min(...ps.map((p) => p.x)),
    y = Math.min(...ps.map((p) => p.y));
  return { x, y, w: Math.max(...ps.map((p) => p.x + p.w)) - x, h: Math.max(...ps.map((p) => p.y + p.h)) - y };
}
// 回到中心時，畫面要放在哪；fit＝太大就縮小到看得到全部
export function homeView(L, r, fit) {
  const b = bounds(L);
  const p = L.pos.root;
  const k = fit ? Math.max(0.45, Math.min(1, (r.width - 48) / b.w, (r.height - 48) / b.h)) : 1;
  const midX = r.width / 2 - (p.x + p.w / 2) * k,
    midY = r.height / 2 - (p.y + p.h / 2) * k;
  const fits = b.w * k <= r.width - 40 && b.h * k <= r.height - 40;
  if (L.mode === "list") return { k, x: 32 - b.x * k, y: 28 - b.y * k };
  if (L.mode === "down") return { k, x: fits ? (r.width - b.w * k) / 2 - b.x * k : midX, y: 40 - p.y * k };
  if (L.mode === "both") return { k, x: fits ? (r.width - b.w * k) / 2 - b.x * k : midX, y: midY };
  return { k, x: 40 - b.x * k, y: midY };
}

/* ---------- 樹的操作 ---------- */
function findPath(root, id, path = []) {
  if (root.id === id) return [...path, root];
  for (const c of root.children || []) {
    const r = findPath(c, id, [...path, root]);
    if (r) return r;
  }
  return null;
}
const clone = (m) => JSON.parse(JSON.stringify(m));

export default function MindMap({ page, theme }) {
  const [map, setMap] = useState(undefined);
  const [sel, setSel] = useState("root");
  const [editing, setEditing] = useState(null); // node id
  const [view, setView] = useState({ x: 60, y: 0, k: 1 });
  const box = useRef(null);
  const history = useRef([]);
  const future = useRef([]);
  const dirty = useRef(false);
  const lastLocal = useRef(0);
  const timer = useRef(null);
  const lastBody = useRef("");
  const [waiting, setWaiting] = useState(false);
  // 版本標記（兩台裝置同時改時合併用）
  const myVer = useRef(null);
  const known = useRef(new Map());
  const pendingRemote = useRef(null);
  const editingRef = useRef(null);
  editingRef.current = editing;
  const remember = (ver, body) => {
    if (!ver) return;
    known.current.set(ver, body);
    if (known.current.size > 30) known.current.delete(known.current.keys().next().value);
  };
  const centered = useRef(false);
  const rootText = titleOf(page);

  // 讀取＋遠端更新
  useEffect(() => {
    let first = true;
    return store.subscribeContent(page.id, async (data, meta) => {
      if (first) {
        // 離線又沒讀過：先等，不要建立範本（不然連上網路後會蓋掉原本的圖）
        if (!data && meta?.fromCache) return setWaiting(true);
        first = false;
        setWaiting(false);
        const m = parseMap(data);
        if (m) {
          lastBody.current = data.body;
          myVer.current = data.ver || null;
          remember(data.ver, data.body);
          setMap(m);
        } else {
          // 雲端確認過真的沒有內容，才建立範本
          const t = emptyMap();
          setMap(t);
          save(t);
        }
        return;
      }
      if (!data?.body) return;
      if (data.ver && data.ver === myVer.current) return;
      if (data.base && data.base !== myVer.current && !known.current.has(data.base)) {
        const b = await findVersionBody(page.id, data.base);
        if (b) remember(data.base, b);
      }
      if (!data.ver && data.clientId === CLIENT_ID) return;
      if (data.body === lastBody.current) {
        if (data.ver) myVer.current = data.ver;
        remember(data.ver, data.body);
        return;
      }
      const m = parseMap(data);
      if (!m) return;
      remember(data.ver, data.body);
      if (dirty.current || editingRef.current || Date.now() - lastLocal.current < 1500) {
        pendingRemote.current = data;
        if (!timer.current)
          timer.current = setTimeout(() => {
            timer.current = null;
            dirty.current = false;
            if (mapRef.current) save(mapRef.current);
          }, 600);
        return;
      }
      if (!data.base || !myVer.current || data.base === myVer.current) {
        lastBody.current = data.body;
        myVer.current = data.ver || null;
        setMap(m);
        return;
      }
      pendingRemote.current = data;
      if (mapRef.current) save(mapRef.current);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id]);

  const save = (m) => {
    let base = myVer.current;
    const remote = pendingRemote.current;
    pendingRemote.current = null;
    if (remote) {
      // 另一台裝置也改了：以分支為單位合併
      const baseBody = remote.base == null || remote.base === myVer.current ? lastBody.current : known.current.get(remote.base) ?? null;
      const r = mergeMaps(baseBody ? parseMap({ body: baseBody }) : null, m, parseMap(remote));
      if (r.conflicts) noteConflict(page.id, remote.body, "mindmap");
      m = r.map;
      setMap(m);
      base = remote.ver || null;
      remember(remote.ver, remote.body);
      if (JSON.stringify(m) === remote.body) {
        lastBody.current = remote.body;
        myVer.current = remote.ver || myVer.current;
        return;
      }
    }
    const body = JSON.stringify(m);
    if (!remote && body === lastBody.current) return;
    warnIfLarge(page.id, body, "這張心智圖");
    autoVersion(page.id, lastBody.current, "mindmap", myVer.current);
    const ver = newVer();
    lastBody.current = body;
    myVer.current = ver;
    remember(ver, body);
    store.putContent(page.id, { body, clientId: CLIENT_ID, savedAt: Date.now(), ver, base }).catch(() => {});
    touchPage(page.id); // 更新「最後編輯時間」
  };
  const latest = useRef({});
  const mapRef = useRef(null);
  mapRef.current = map;
  // 離開頁面、關閉網頁時，把還沒存的改動立刻存起來
  useEffect(() => {
    const flush = () => {
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      if (dirty.current && mapRef.current) {
        dirty.current = false;
        save(mapRef.current);
      }
    };
    window.addEventListener("flush-now", flush);
    window.addEventListener("pagehide", flush);
    return () => {
      flush();
      window.removeEventListener("flush-now", flush);
      window.removeEventListener("pagehide", flush);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id]);

  const change = useCallback(
    (fn, { keepHistory = true } = {}) => {
      setMap((cur) => {
        const next = clone(cur);
        // 左右展開：改東西之前，先把每個主分支現在在哪一邊記下來，之後就不會自己跳邊
        const now = latest.current.L;
        if (next.layout === "both" && now?.mode === "both") next.root.children.forEach((c) => !c.side && now.pos[c.id] && (c.side = now.pos[c.id].dir));
        const r = fn(next);
        if (r === false) return cur;
        if (keepHistory) {
          history.current.push(cur);
          if (history.current.length > 80) history.current.shift();
          future.current = [];
        }
        dirty.current = true;
        lastLocal.current = Date.now();
        clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          timer.current = null;
          dirty.current = false;
          save(next);
        }, 600);
        return next;
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [page.id],
  );
  const jump = (m) => {
    setMap(m);
    dirty.current = true;
    lastLocal.current = Date.now();
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      dirty.current = false;
      save(m);
    }, 400);
  };
  const undo = () => {
    const prev = history.current.pop();
    if (!prev) return;
    future.current.push(mapRef.current);
    jump(prev);
  };
  const redo = () => {
    const nxt = future.current.pop();
    if (!nxt) return;
    history.current.push(mapRef.current);
    jump(nxt);
  };

  const L = useMemo(() => (map ? layout(map.root, rootText, map.layout || "right") : null), [map, rootText]);

  // 第一次載入時置中
  useLayoutEffect(() => {
    if (!L || centered.current || !box.current) return;
    centered.current = true;
    const r = box.current.getBoundingClientRect();
    setView(homeView(L, r));
  }, [L]);
  // 換排法後，把整張圖擺回看得到的地方（別台裝置換的也一樣）
  const lastMode = useRef(null);
  useLayoutEffect(() => {
    if (!L || !box.current) return;
    if (lastMode.current && lastMode.current !== L.mode) setView(homeView(L, box.current.getBoundingClientRect(), true));
    lastMode.current = L.mode;
  }, [L]);
  const [picking, setPicking] = useState(false);
  const rebalance = () => {
    setPicking(false);
    change((m) => m.root.children.forEach((c) => delete c.side));
    box.current?.focus();
  };
  const setLayout = (id) => {
    setPicking(false);
    setSel("root");
    change((m) => {
      if ((m.layout || "right") === id) return false;
      m.layout = id;
    });
    box.current?.focus();
  };

  // 從修改紀錄點過來：展開上層、選到它、閃一下
  const [flash, setFlash] = useState(null);
  useEffect(() => {
    const on = (e) => {
      if (e.detail.pageId !== page.id) return;
      const id = e.detail.id;
      const m = mapRef.current;
      const path = m && findPath(m.root, id);
      if (!path) return;
      if (path.slice(0, -1).some((n) => n.collapsed))
        change((next) => {
          findPath(next.root, id)
            .slice(0, -1)
            .forEach((n) => (n.collapsed = false));
        }, { keepHistory: false });
      setSel(id);
      setFlash(null);
      setTimeout(() => setFlash(id), 30);
      setTimeout(() => setFlash((f) => (f === id ? null : f)), 2600);
    };
    window.addEventListener("focus-node", on);
    return () => window.removeEventListener("focus-node", on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id]);

  // 選到的分支跑出畫面時，自動把畫面移過去（手機上特別需要）
  useEffect(() => {
    if (!L || !box.current) return;
    const p = L.pos[sel];
    if (!p) return;
    const r = box.current.getBoundingClientRect();
    setView((v) => {
      const m = 24;
      let { x, y } = v;
      const sx = x + p.x * v.k,
        sy = y + p.y * v.k,
        ew = Math.max(p.w, 160) * v.k,
        eh = p.h * v.k;
      if (sx + ew > r.width - m) x -= sx + ew - (r.width - m);
      if (sx < m) x += m - sx;
      if (sy + eh > r.height - m) y -= sy + eh - (r.height - m);
      if (sy < m) y += m - sy;
      return x === v.x && y === v.y ? v : { ...v, x, y };
    });
  }, [sel, editing, L]);

  const addChild = (id) => {
    const n = newNode("");
    change((m) => {
      const p = findPath(m.root, id)?.at(-1);
      if (!p) return false;
      p.collapsed = false;
      p.children = [...(p.children || []), n];
    });
    setSel(n.id);
    setEditing(n.id);
  };
  const addSibling = (id) => {
    if (id === "root") return addChild(id);
    const n = newNode("");
    change((m) => {
      const path = findPath(m.root, id);
      const parent = path?.at(-2);
      if (!parent) return false;
      const i = parent.children.findIndex((c) => c.id === id);
      if (parent === m.root && parent.children[i].side) n.side = parent.children[i].side;
      parent.children.splice(i + 1, 0, n);
    });
    setSel(n.id);
    setEditing(n.id);
  };
  const remove = (id) => {
    if (id === "root") return;
    const parent = findPath(mapRef.current.root, id)?.at(-2);
    if (!parent) return;
    const i = parent.children.findIndex((c) => c.id === id);
    const nextSel = parent.children[i + 1]?.id || parent.children[i - 1]?.id || parent.id;
    change((m) => {
      const par = findPath(m.root, parent.id)?.at(-1);
      if (!par) return false;
      par.children = par.children.filter((c) => c.id !== id);
    });
    setSel(nextSel);
  };
  const setText = (id, text) => {
    if (id === "root") {
      if (text.trim() && text !== page.title) actions.updatePage(page.id, { title: text.trim() });
      return;
    }
    change((m) => {
      const n = findPath(m.root, id)?.at(-1);
      if (!n || n.text === text) return false;
      n.text = text;
    });
  };
  const toggle = (id) =>
    change((m) => {
      const n = findPath(m.root, id)?.at(-1);
      if (!n || !n.children?.length) return false;
      n.collapsed = !n.collapsed;
    });
  const move = (id, dir) =>
    change((m) => {
      const path = findPath(m.root, id);
      const parent = path?.at(-2);
      if (!parent) return false;
      const i = parent.children.findIndex((c) => c.id === id);
      // 左右展開的主分支：只跟同一邊的交換
      const same = (c) => parent !== m.root || m.layout !== "both" || c.side === parent.children[i].side;
      let j = i + dir;
      while (parent.children[j] && !same(parent.children[j])) j += dir;
      if (j < 0 || j >= parent.children.length) return false;
      [parent.children[i], parent.children[j]] = [parent.children[j], parent.children[i]];
    });

  // 把整個分支（連同底下的）搬到 target 的前面／後面，或變成它的子分支
  // side：放到中心的哪一邊（只有左右展開會用到）
  const moveTo = (id, target, where, side) => {
    if (id === "root" || id === target) return;
    const cur = mapRef.current;
    const from = findPath(cur.root, id);
    const to = findPath(cur.root, target);
    if (!from || !to || to.some((n) => n.id === id)) return; // 不能搬進自己底下
    change((m) => {
      const old = findPath(m.root, id).at(-2);
      const i = old.children.findIndex((c) => c.id === id);
      const [node] = old.children.splice(i, 1);
      const path = findPath(m.root, target);
      if (where === "child") {
        const p = path.at(-1);
        p.collapsed = false;
        p.children = [...(p.children || []), node];
        delete node.side;
        if (p === m.root && side) node.side = side;
      } else {
        const par = path.at(-2);
        const j = par.children.findIndex((c) => c.id === target) + (where === "after" ? 1 : 0);
        const to = path.at(-1).side;
        const sameSide = node.side === to;
        delete node.side;
        if (par === m.root && to) node.side = to;
        par.children.splice(j, 0, node);
        if (par === old && j === i && sameSide) return false; // 放回原位
      }
    });
    setSel(id);
  };
  const flipSide = (id, side) =>
    change((m) => {
      const n = m.root.children.find((c) => c.id === id);
      if (!n || n.side === side) return false;
      n.side = side;
    });
  const outdent = (id) => {
    const path = findPath(mapRef.current.root, id);
    if (L.mode === "both" && path?.length === 2) return flipSide(id, -L.pos[id].dir); // 主分支再往中心推 → 換到另一邊
    if (path?.length > 2) moveTo(id, path.at(-2).id, "after");
  };
  const indent = (id) => {
    const sibs = findPath(mapRef.current.root, id)?.at(-2)?.children || [];
    const i = sibs.findIndex((c) => c.id === id);
    if (i > 0) moveTo(id, sibs[i - 1].id, "child");
  };

  /* ---------- 拖曳分支 ---------- */
  const [drag, setDrag] = useState(null); // { id, x, y, target, where }
  latest.current = { view, L };
  // 游標在哪個分支上：上緣＝放到它前面、下緣＝放到它後面、中間＝變成它的子分支
  const hit = (id, cx, cy) => {
    const { view: v, L: l } = latest.current;
    const r = box.current.getBoundingClientRect();
    const x = (cx - r.left - v.x) / v.k,
      y = (cy - r.top - v.y) / v.k;
    const own = new Set();
    const mark = (n) => (own.add(n.id), (n.children || []).forEach(mark));
    mark(l.pos[id].node);
    const down = l.mode === "down";
    let best = null;
    for (const p of Object.values(l.pos)) {
      if (own.has(p.node.id)) continue;
      const ox = Math.max(p.x - x, x - (p.x + p.w), 0),
        oy = Math.max(p.y - y, y - (p.y + p.h), 0);
      // 排列方向上各讓出一半的間隔；長出子分支的那一側放寬一點
      const okX = down ? ox <= DOWN_X / 2 + 2 : x >= p.x - (p.dir === -1 || p.depth === 0 ? 30 : 14) && x <= p.x + p.w + (p.dir === -1 ? 14 : 30);
      const okY = down ? y >= p.y - 10 && y <= p.y + p.h + 24 : oy <= GAP_Y / 2 + 2;
      if (okX && okY && (!best || ox + oy < best.off)) best = { off: ox + oy, p };
    }
    const root = l.pos.root;
    const side = l.mode === "both" ? (x < root.x + root.w / 2 ? -1 : 1) : undefined;
    if (!best) {
      // 左右展開：把主分支拖到中心另一側的空白處也可以，照高度排進那一邊
      if (!side || l.pos[id].depth !== 1 || side === l.pos[id].dir) return {};
      const row = Object.values(l.pos).filter((p) => p.depth === 1 && p.dir === side).sort((a, b) => a.y - b.y);
      if (!row.length) return { target: "root", where: "child", side };
      const below = row.find((p) => y < p.y + p.h / 2);
      return { target: (below || row.at(-1)).node.id, where: below ? "before" : "after", side };
    }
    const { p } = best;
    const beyond = down ? y > p.y + p.h : p.dir === -1 ? x < p.x : x > p.x + p.w;
    const f = down ? (x - p.x) / p.w : (y - p.y) / p.h;
    return { target: p.node.id, side, where: p.depth === 0 || beyond ? "child" : f < 0.3 ? "before" : f > 0.7 ? "after" : "child" };
  };
  const stopDrag = useRef(null);
  useEffect(() => () => stopDrag.current?.(), []);
  const startNode = (e, id) => {
    if (e.button) return;
    const touch = e.pointerType === "touch";
    if (touch && pointers.current.size) return; // 兩指縮放中
    e.stopPropagation();
    setSel(id);
    box.current.focus();
    if (editing) return;
    stopDrag.current?.();
    const pid = e.pointerId;
    const x0 = e.clientX,
      y0 = e.clientY;
    let last = { x: x0, y: y0 };
    let on = false;
    let over = {};
    let raf = 0;
    const update = () => {
      over = hit(id, last.x, last.y);
      setDrag({ id, x: last.x, y: last.y, ...over });
    };
    // 拖到邊緣時，畫面自動往那邊捲
    const tick = () => {
      const r = box.current.getBoundingClientRect();
      const edge = (a, lo, hi) => (a < lo + 44 ? Math.min(9, (lo + 44 - a) / 4) : a > hi - 44 ? -Math.min(9, (a - hi + 44) / 4) : 0);
      const dx = edge(last.x, r.left, r.right),
        dy = edge(last.y, r.top, r.bottom);
      if (dx || dy) {
        setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
        update();
      }
      raf = requestAnimationFrame(tick);
    };
    const begin = () => {
      if (id === "root") return;
      on = true;
      if (touch) navigator.vibrate?.(15);
      update();
      raf = requestAnimationFrame(tick);
    };
    const end = () => {
      clearTimeout(hold);
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("keydown", esc, true);
      window.removeEventListener("contextmenu", noMenu, true);
      stopDrag.current = null;
      setDrag(null);
    };
    const mv = (ev) => {
      if (ev.pointerId !== pid) return;
      last = { x: ev.clientX, y: ev.clientY };
      if (on) return update();
      if (Math.hypot(last.x - x0, last.y - y0) < (touch ? 9 : 5)) return;
      if (!touch) return begin();
      // 手機：還沒長按就滑動 → 當成移動畫面
      end();
      if (pointers.current.size) return;
      pointers.current.set(pid, last);
      box.current.setPointerCapture(pid);
      panStart.current = { view: latest.current.view, pts: new Map([[pid, last]]) };
    };
    const up = (ev) => {
      if (ev.pointerId !== pid) return;
      const go = on && over.target ? over : null;
      end();
      if (go) moveTo(id, go.target, go.where, go.side);
    };
    const esc = (ev) => on && ev.key === "Escape" && (ev.preventDefault(), ev.stopPropagation(), end());
    const noMenu = (ev) => touch && ev.preventDefault();
    const hold = touch ? setTimeout(begin, 350) : 0;
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", end);
    window.addEventListener("keydown", esc, true);
    window.addEventListener("contextmenu", noMenu, true);
    stopDrag.current = end;
  };

  // 方向鍵移動選取：依排法決定哪個方向是「上一層／下一層／同層」
  const roleOf = (key) => {
    const p = L?.pos[sel];
    if (!p) return null;
    if (L.mode === "down") return { ArrowUp: "parent", ArrowDown: "child", ArrowLeft: "prev", ArrowRight: "next" }[key];
    if (key === "ArrowUp") return "prev";
    if (key === "ArrowDown") return "next";
    if (L.mode === "both" && p.depth === 0) return key === "ArrowLeft" ? "childLeft" : "child";
    return (key === "ArrowLeft") === (p.dir !== -1) ? "parent" : "child";
  };
  const nav = (key) => {
    const role = roleOf(key);
    if (!role) return;
    const p = L.pos[sel];
    if (role === "parent") return p.parentId && setSel(p.parentId);
    if (role === "child" || role === "childLeft") {
      const n = p.node;
      if (n.collapsed) return toggle(n.id);
      const dir = role === "childLeft" ? -1 : 1;
      const ks = (n.children || []).filter((c) => p.depth || L.mode !== "both" || L.pos[c.id].dir === dir);
      if (ks.length) setSel(ks[L.mode === "list" ? 0 : Math.floor((ks.length - 1) / 2)].id);
      return;
    }
    const step = role === "prev" ? -1 : 1;
    // 清單：照畫面上的順序一行一行走；其他：在同一側的同層之間走
    const row = L.mode === "list" ? Object.keys(L.pos).sort((a, b) => L.pos[a].y - L.pos[b].y) : p.parentId ? L.pos[p.parentId].node.children.filter((c) => L.pos[c.id].dir === p.dir).map((c) => c.id) : [];
    const to = row[row.indexOf(sel) + step];
    if (to) setSel(to);
  };

  const onKey = (e) => {
    if (editing) return;
    const k = e.key;
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === "z") {
      e.preventDefault();
      e.shiftKey ? redo() : undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === "y") return e.preventDefault(), redo();
    if (e.altKey && k.startsWith("Arrow")) {
      e.preventDefault();
      if (sel === "root") return;
      const role = roleOf(k);
      return role === "parent" ? outdent(sel) : role === "child" ? indent(sel) : move(sel, role === "prev" ? -1 : 1);
    }
    if (k === "Tab") return e.preventDefault(), addChild(sel);
    if (k === "Enter") return e.preventDefault(), addSibling(sel);
    if (k === "F2" || k === " ") return e.preventDefault(), setEditing(sel);
    if (k === "Delete" || k === "Backspace") return e.preventDefault(), remove(sel);
    if (k.startsWith("Arrow")) return e.preventDefault(), nav(k);
    if (k === "/" ) return e.preventDefault(), toggle(sel);
    if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // 直接打字就開始編輯（取代原本的文字）
      setEditing(sel + "|" + k);
      e.preventDefault();
    }
  };

  /* ---------- 拖曳畫面、縮放 ---------- */
  const pointers = useRef(new Map());
  const panStart = useRef(null);
  const onPointerDown = (e) => {
    if (e.target.closest(".mm-node, .mm-bar, .mm-edit, .mm-tog")) return;
    box.current.focus();
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    e.currentTarget.setPointerCapture(e.pointerId);
    panStart.current = { view, pts: new Map(pointers.current) };
  };
  const onPointerMove = (e) => {
    if (!pointers.current.has(e.pointerId) || !panStart.current) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const st = panStart.current;
    const now = [...pointers.current.values()];
    const was = [...st.pts.values()];
    if (now.length === 1 && was.length >= 1) {
      setView({ ...st.view, x: st.view.x + now[0].x - was[0].x, y: st.view.y + now[0].y - was[0].y });
    } else if (now.length >= 2 && was.length >= 2) {
      const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
      const k = Math.max(0.3, Math.min(2.5, (st.view.k * d(now[0], now[1])) / d(was[0], was[1])));
      const r = box.current.getBoundingClientRect();
      const cx = (was[0].x + was[1].x) / 2 - r.left,
        cy = (was[0].y + was[1].y) / 2 - r.top;
      setView({ k, x: cx - ((cx - st.view.x) * k) / st.view.k, y: cy - ((cy - st.view.y) * k) / st.view.k });
    }
  };
  const onPointerUp = (e) => {
    pointers.current.delete(e.pointerId);
    panStart.current = pointers.current.size ? { view, pts: new Map(pointers.current) } : null;
  };
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const wheel = (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const r = el.getBoundingClientRect();
        const cx = e.clientX - r.left,
          cy = e.clientY - r.top;
        setView((v) => {
          const k = Math.max(0.3, Math.min(2.5, v.k * Math.exp(-e.deltaY * 0.002)));
          return { k, x: cx - ((cx - v.x) * k) / v.k, y: cy - ((cy - v.y) * k) / v.k };
        });
      } else setView((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [map === undefined]);

  const center = () => {
    const r = box.current.getBoundingClientRect();
    setView(homeView(L, r));
  };

  if (map === undefined) return <div className="loading">{waiting ? "離線中：這台裝置還沒有這張心智圖，連上網路後會自動載入。" : "載入心智圖中…"}</div>;
  const nodes = Object.values(L.pos);
  const moving = new Set(); // 正在拖的分支和它底下的
  if (drag && L.pos[drag.id]) (function mark(n) { moving.add(n.id), (n.children || []).forEach(mark); })(L.pos[drag.id].node);
  const boxRect = drag && box.current?.getBoundingClientRect();
  const dark = theme === "dark";
  const editId = editing?.split("|")[0];
  const editSeed = editing?.includes("|") ? editing.split("|")[1] : null;

  return (
    <div className="mm-wrap">
      <div
        ref={box}
        className="mm"
        tabIndex={0}
        onKeyDown={onKey}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div className={"mm-canvas lay-" + L.mode} style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.k})` }}>
          <svg className="mm-lines" width="1" height="1" overflow="visible">
            {nodes
              .filter((n) => n.parentId)
              .map((n) => {
                const p = L.pos[n.parentId];
                return <path key={n.node.id} d={linePath(p, n)} stroke={L.mode === "list" && n.depth === 1 ? "#A3A8AD" : n.color} strokeWidth={n.depth === 1 && L.mode !== "list" ? 2.6 : 1.8} fill="none" opacity={moving.has(n.node.id) ? 0.25 : dark ? 0.85 : 0.75} />;
              })}
          </svg>
          {nodes.map(({ x, y, w, h, color, depth, node, dir }) => {
            const isRoot = depth === 0;
            const hidden = node.collapsed && node.children?.length;
            return (
              <div
                key={node.id}
                className={"mm-node d" + Math.min(depth, 2) + (dir === -1 ? " left" : "") + (sel === node.id ? " sel" : "") + (flash === node.id ? " flash-hl" : "") + (moving.has(node.id) ? " moving" : "") + (drag?.target === node.id ? " drop-" + drag.where : "")}
                style={{ left: x, top: y, width: w, minHeight: h, "--c": color }}
                onPointerDown={(e) => {
                  if (e.target.closest(".mm-tog")) return e.stopPropagation();
                  startNode(e, node.id);
                }}
                onDoubleClick={() => setEditing(node.id)}
              >
                {isRoot ? rootText : node.text || <span className="mm-ph">（空白）</span>}
                {hidden ? (
                  <button className="mm-tog" onClick={() => toggle(node.id)} title="展開">
                    {countAll(node)}
                  </button>
                ) : node.children?.length && !isRoot ? (
                  <button className="mm-tog open" onClick={() => toggle(node.id)} title="收合（/）">
                    −
                  </button>
                ) : null}
              </div>
            );
          })}
          {editId && L.pos[editId] && (
            <EditBox
              key={editing}
              p={L.pos[editId]}
              initial={editSeed ?? (editId === "root" ? rootText : L.pos[editId].node.text)}
              root={editId === "root"}
              onDone={(text, next) => {
                const id = editId;
                setEditing(null);
                const n = L.pos[id]?.node;
                const empty = (text === null ? n?.text : text)?.trim() === "";
                if (id !== "root" && empty && !n?.children?.length && !next) {
                  remove(id); // 新增後沒有輸入任何字，就不留空白分支
                  box.current?.focus();
                  return;
                }
                if (text !== null) setText(id, text);
                box.current?.focus();
                if (next === "child") setTimeout(() => addChild(id), 0);
                if (next === "sibling") setTimeout(() => addSibling(id), 0);
              }}
            />
          )}
        </div>
      </div>
      {drag && L.pos[drag.id] && (
        <div className="mm-ghost" style={{ left: drag.x - boxRect.left + 12, top: drag.y - boxRect.top + 10, "--c": L.pos[drag.id].color }}>
          <b>{L.pos[drag.id].node.text || "（空白）"}</b>
          <span>
            {drag.target
              ? drag.where === "child"
                ? drag.target === "root" && drag.side
                  ? `放到中心的${drag.side > 0 ? "右" : "左"}邊`
                  : `放到「${(drag.target === "root" ? rootText : L.pos[drag.target].node.text || "空白").slice(0, 12)}」底下`
                : `放在「${(L.pos[drag.target].node.text || "空白").slice(0, 12)}」${L.mode === "down" ? (drag.where === "before" ? "左邊" : "右邊") : drag.where === "before" ? "上面" : "下面"}`
              : "拖到要放的分支上"}
          </span>
        </div>
      )}
      <div className="mm-bar">
        <button className="btn sm" onClick={() => addChild(sel)} title="Tab">
          ＋ 子分支
        </button>
        <button className="btn sm" onClick={() => addSibling(sel)} title="Enter">
          ＋ 同層
        </button>
        <button className="btn sm" onClick={() => setEditing(sel)} title="F2 或雙擊">
          編輯
        </button>
        <button className="btn sm" onClick={() => remove(sel)} disabled={sel === "root"} title="Delete">
          刪除
        </button>
        <span className="mm-sep" />
        <div className="mm-lay">
          <button className="btn sm" aria-expanded={picking} onClick={() => setPicking(!picking)} title="換一種排法，內容不變">
            <LayIcon id={L.mode} /> {LAYOUTS.find((l) => l.id === L.mode).name}
          </button>
          {picking && (
            <>
              <div className="pop-scrim" onClick={() => setPicking(false)} />
              <div className="mm-laypop" onKeyDown={(e) => e.key === "Escape" && setPicking(false)}>
                {LAYOUTS.map((l) => (
                  <button key={l.id} className={l.id === L.mode ? "on" : ""} onClick={() => setLayout(l.id)}>
                    <LayIcon id={l.id} />
                    <span>
                      <b>{l.name}</b>
                      <small>{l.hint}</small>
                    </span>
                  </button>
                ))}
                {L.mode === "both" && (
                  <button className="mm-rebal" onClick={rebalance}>
                    重新平衡左右
                  </button>
                )}
              </div>
            </>
          )}
        </div>
        <button className="btn sm ghost" onClick={undo} title="Ctrl+Z">
          ↶
        </button>
        <button className="btn sm ghost" onClick={redo} title="Ctrl+Y">
          ↷
        </button>
        <button className="btn sm ghost" onClick={center} title="回到中心">
          ⌖
        </button>
        <span className="mm-help muted">Tab 子分支 · Enter 同層 · 直接打字編輯 · 拖曳搬移 · Alt+方向鍵 調整順序和層級 · Ctrl+滾輪縮放</span>
      </div>
    </div>
  );
}

function LayIcon({ id }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={LAYOUTS.find((l) => l.id === id).icon} />
    </svg>
  );
}

function countAll(n) {
  let c = 0;
  const w = (x) => (x.children || []).forEach((k) => (c++, w(k)));
  w(n);
  return c;
}

function EditBox({ p, initial, root, onDone }) {
  const ref = useRef(null);
  const [v, setV] = useState(initial || "");
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, []);
  const finish = (text, next) => {
    if (done.current) return;
    done.current = true;
    onDone(text, next);
  };
  return (
    <textarea
      ref={ref}
      className={"mm-edit" + (root ? " root" : "")}
      style={{ left: p.dir === -1 ? p.x + p.w - Math.max(p.w, 160) : p.x, top: p.y, width: Math.max(p.w, 160), minHeight: p.h, "--c": p.color }}
      value={v}
      rows={1}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => finish(v)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.isComposing || e.keyCode === 229) return; // 中文輸入法選字中
        if (e.key === "Escape") return e.preventDefault(), finish(v); // Esc：結束編輯（保留已打的字）
        if (e.key === "Enter" && !e.shiftKey) return e.preventDefault(), finish(v, root ? null : "sibling");
        if (e.key === "Tab") return e.preventDefault(), finish(v, "child");
      }}
      onPointerDown={(e) => e.stopPropagation()}
    />
  );
}
