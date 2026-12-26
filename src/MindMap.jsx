// 心智圖：想到什麼就往外長。Tab＝子分支、Enter＝同層分支、F2／雙擊＝編輯、Delete＝刪除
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

function layout(root, rootText) {
  const pos = {};
  const size = (n, isRoot) => measure(isRoot ? rootText : n.text, isRoot);
  const subH = new Map();
  const calc = (n, isRoot) => {
    const s = size(n, isRoot);
    const kids = n.collapsed ? [] : n.children || [];
    const kh = kids.reduce((a, c) => a + calc(c, false), 0) + Math.max(0, kids.length - 1) * GAP_Y;
    const h = Math.max(s.h, kh);
    subH.set(n.id, { h, s, kh });
    return h;
  };
  calc(root, true);
  const place = (n, x, top, color, depth, parentId) => {
    const { h, s, kh } = subH.get(n.id);
    const y = top + h / 2 - s.h / 2;
    pos[n.id] = { x, y, w: s.w, h: s.h, color, depth, parentId, node: n };
    let cy = top + (h - kh) / 2;
    (n.collapsed ? [] : n.children || []).forEach((c, i) => {
      const ch = subH.get(c.id).h;
      place(c, x + s.w + GAP_X, cy, depth === 0 ? COLORS[i % COLORS.length] : color, depth + 1, n.id);
      cy += ch + GAP_Y;
    });
  };
  place(root, 0, 0, "#2F3437", 0, null);
  return { pos, height: subH.get(root.id).h };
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

  const L = useMemo(() => (map ? layout(map.root, rootText) : null), [map, rootText]);

  // 第一次載入時置中
  useLayoutEffect(() => {
    if (!L || centered.current || !box.current) return;
    centered.current = true;
    const r = box.current.getBoundingClientRect();
    setView({ x: 40, y: r.height / 2 - L.pos.root.y - L.pos.root.h / 2, k: 1 });
  }, [L]);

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
      const j = i + dir;
      if (j < 0 || j >= parent.children.length) return false;
      [parent.children[i], parent.children[j]] = [parent.children[j], parent.children[i]];
    });

  // 方向鍵移動選取
  const nav = (key) => {
    if (!L) return;
    const p = L.pos[sel];
    if (!p) return;
    if (key === "ArrowLeft" && p.parentId) return setSel(p.parentId);
    if (key === "ArrowRight") {
      const n = p.node;
      if (n.collapsed) toggle(n.id);
      else if (n.children?.length) setSel(n.children[Math.floor((n.children.length - 1) / 2)].id);
      return;
    }
    const sibs = p.parentId ? L.pos[p.parentId].node.children : [];
    const i = sibs.findIndex((c) => c.id === sel);
    if (key === "ArrowUp" && i > 0) setSel(sibs[i - 1].id);
    if (key === "ArrowDown" && i >= 0 && i < sibs.length - 1) setSel(sibs[i + 1].id);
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
    if (e.altKey && (k === "ArrowUp" || k === "ArrowDown")) return e.preventDefault(), move(sel, k === "ArrowUp" ? -1 : 1);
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
    setView({ x: 40, y: r.height / 2 - (L.pos.root.y + L.pos.root.h / 2), k: 1 });
  };

  if (map === undefined) return <div className="loading">{waiting ? "離線中：這台裝置還沒有這張心智圖，連上網路後會自動載入。" : "載入心智圖中…"}</div>;
  const nodes = Object.values(L.pos);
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
        <div className="mm-canvas" style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.k})` }}>
          <svg className="mm-lines" width="1" height="1" overflow="visible">
            {nodes
              .filter((n) => n.parentId)
              .map((n) => {
                const p = L.pos[n.parentId];
                const x1 = p.x + p.w,
                  y1 = p.y + p.h / 2,
                  x2 = n.x,
                  y2 = n.y + n.h / 2,
                  mx = (x1 + x2) / 2;
                return <path key={n.node.id} d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`} stroke={n.color} strokeWidth={n.depth === 1 ? 2.6 : 1.8} fill="none" opacity={dark ? 0.85 : 0.75} />;
              })}
          </svg>
          {nodes.map(({ x, y, w, h, color, depth, node }) => {
            const isRoot = depth === 0;
            const hidden = node.collapsed && node.children?.length;
            return (
              <div
                key={node.id}
                className={"mm-node d" + Math.min(depth, 2) + (sel === node.id ? " sel" : "") + (flash === node.id ? " flash-hl" : "")}
                style={{ left: x, top: y, width: w, minHeight: h, "--c": color }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  setSel(node.id);
                  box.current.focus();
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
        <button className="btn sm ghost" onClick={undo} title="Ctrl+Z">
          ↶
        </button>
        <button className="btn sm ghost" onClick={redo} title="Ctrl+Y">
          ↷
        </button>
        <button className="btn sm ghost" onClick={center} title="回到中心">
          ⌖
        </button>
        <span className="mm-help muted">Tab 子分支 · Enter 同層 · 直接打字編輯 · 方向鍵移動 · Alt+↑↓ 調整順序 · Ctrl+滾輪縮放</span>
      </div>
    </div>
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
      style={{ left: p.x, top: p.y, width: Math.max(p.w, 160), minHeight: p.h, "--c": p.color }}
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
