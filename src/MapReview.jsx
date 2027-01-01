// 在心智圖上審閱 AI 的建議：新增＝綠、刪除＝紅、修改＝藍、搬移＝紫，一個分支一個分支接受或不接受
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { titleOf } from "./registry.js";
import { layout, linePath, homeView } from "./MindMap.jsx";
import { mapUnits, unionMap, buildMap, linkDecision } from "./mapedit.js";
import { charDiff } from "./review.js";
import { finishReview, endReview } from "./inbox.js";

const kindOf = (u) => (u.add ? "add" : u.del ? "del" : u.mod ? "mod" : "move");
const label = (u) => (u.add ? "新增" : u.del ? "刪除" : u.mod && u.move ? "修改＋搬移" : u.mod ? "修改" : u.order ? "調整順序" : "搬移");

export default function MapReview({ page, item, review }) {
  const units = useMemo(() => mapUnits(review.old, review.proposed), [review]);
  const oldText = useMemo(() => {
    const m = new Map();
    const walk = (n) => (m.set(n.id, n.text || ""), (n.children || []).forEach(walk));
    walk(review.old.root);
    return m;
  }, [review]);
  const union = useMemo(() => unionMap(review.old, review.proposed, units), [review, units]);
  const L = useMemo(() => {
    // 有按鈕的分支要留位置；修改的分支上面留舊的文字、下面放新的
    const extra = (n) => {
      const u = units.get(n.id);
      return u ? { text: (u.mod ? oldText.get(n.id) + "\n" : "") + (n.text || "（空白）") + (u.move && !u.order ? `\n從「${u.from}」搬來` : ""), w: 74 } : null;
    };
    return layout(union.root, titleOf(page), union.layout || "right", extra);
  }, [union, units, oldText, page.title]);
  const [dec, setDec] = useState({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [view, setView] = useState(null);
  const [cur, setCur] = useState("");
  const box = useRef(null);
  const pts = useRef(new Map());

  const ids = Object.keys(L.pos).filter((id) => units.has(id)).sort((a, b) => L.pos[a].y - L.pos[b].y || L.pos[a].x - L.pos[b].x);
  const yes = ids.filter((i) => dec[i] === true).length;
  const no = ids.filter((i) => dec[i] === false).length;
  const left = ids.length - yes - no;
  const missed = review.results ? review.results.filter((r) => !r.ok).length : 0;
  const decide = (id, v) => (setCur(id), setDec((d) => (d[id] === v ? { ...d, [id]: undefined } : linkDecision(review.proposed, units, d, id, v))));
  const setAll = (v) => setDec(Object.fromEntries(ids.map((i) => [i, v])));

  useLayoutEffect(() => {
    setView(homeView(L, box.current.getBoundingClientRect(), true));
  }, [L]);
  const goTo = (id) => {
    const p = L.pos[id];
    const r = box.current.getBoundingClientRect();
    setCur(id);
    setView((v) => {
      const k = Math.max(v.k, 0.85);
      return { k, x: r.width / 2 - (p.x + p.w / 2) * k, y: r.height / 2 - (p.y + p.h / 2) * k };
    });
  };
  const next = () => {
    const open = ids.filter((i) => dec[i] === undefined);
    const list = open.length ? open : ids;
    goTo(list.find((i) => ids.indexOf(i) > ids.indexOf(cur)) || list[0]);
  };

  // 移動、縮放畫面
  const zoom = (cx, cy, f) =>
    setView((v) => {
      const r = box.current.getBoundingClientRect();
      const k = Math.max(0.3, Math.min(2.5, v.k * f));
      const x = cx - r.left, y = cy - r.top;
      return { k, x: x - ((x - v.x) * k) / v.k, y: y - ((y - v.y) * k) / v.k };
    });
  useEffect(() => {
    const el = box.current;
    const wheel = (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) zoom(e.clientX, e.clientY, Math.exp(-e.deltaY / 300));
      else setView((v) => ({ ...v, x: v.x - (e.shiftKey ? e.deltaY : e.deltaX), y: v.y - (e.shiftKey ? 0 : e.deltaY) }));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  const down = (e) => {
    if (e.target.closest("button")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const move = (e) => {
    const m = pts.current;
    const a = m.get(e.pointerId);
    if (!a) return;
    const b = { x: e.clientX, y: e.clientY };
    const other = [...m].find(([id]) => id !== e.pointerId)?.[1];
    m.set(e.pointerId, b);
    if (!other) return setView((v) => ({ ...v, x: v.x + b.x - a.x, y: v.y + b.y - a.y }));
    zoom((b.x + other.x) / 2, (b.y + other.y) / 2, Math.hypot(b.x - other.x, b.y - other.y) / Math.max(1, Math.hypot(a.x - other.x, a.y - other.y)));
  };
  const up = (e) => pts.current.delete(e.pointerId);

  const finish = async () => {
    if (left && !confirm(`還有 ${left} 處沒有決定，這些會當成「不接受」。要完成審閱嗎？`)) return;
    setBusy(true);
    setErr("");
    try {
      await finishReview(item, buildMap(review.old, review.proposed, units, dec), yes);
    } catch (e) {
      setErr(e.message || String(e));
      setBusy(false);
    }
  };
  const cancel = () => {
    if (yes + no && !confirm("取消審閱？剛才的接受／拒絕不會保留，這筆建議會留在「AI 建議」裡。")) return;
    endReview();
  };

  const nodes = Object.values(L.pos);
  return (
    <div className="mm-wrap mr">
      <div className="rv-bar">
        <div className="rv-title">
          🤖 審閱 <b>{item.from}</b> 的建議{item.note ? `：${item.note}` : ""}
        </div>
        <div className="rv-count">
          共 {ids.length} 處・接受 {yes}・不接受 {no}
          {left > 0 && `・還沒決定 ${left}`}
          {missed > 0 && <span className="warn-text">（另有 {missed} 處找不到分支，不會出現在這裡）</span>}
        </div>
        <div className="rv-actions">
          <button className="btn sm" disabled={!ids.length} onClick={next}>
            下一處 →
          </button>
          <button className="btn sm ghost" disabled={busy} onClick={() => setAll(true)}>
            全部接受
          </button>
          <button className="btn sm ghost" disabled={busy} onClick={() => setAll(false)}>
            全部不接受
          </button>
          <span className="grow" />
          <button className="btn sm ghost" disabled={busy} onClick={cancel}>
            取消審閱
          </button>
          <button className="btn sm primary" disabled={busy} onClick={finish}>
            {busy ? "套用中…" : `完成（套用 ${yes} 處）`}
          </button>
        </div>
        {!ids.length && <p className="muted sm">這筆建議套用後內容沒有差別。</p>}
        {err && <p className="err-text">{err}</p>}
      </div>
      <div className="mm" ref={box} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        {view && (
          <div className={"mm-canvas lay-" + L.mode} style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.k})` }}>
            <svg className="mm-lines" width="1" height="1" overflow="visible">
              {nodes.map((n) => n.parentId && <path key={n.node.id} d={linePath(L.pos[n.parentId], n)} fill="none" stroke={n.color} strokeWidth="1.8" strokeDasharray={n.node.ghost || n.node.gone ? "4 4" : undefined} opacity={n.node.ghost || n.node.gone ? 0.4 : 0.7} />)}
            </svg>
            {nodes.map(({ node, x, y, w, h, color, depth }) => {
              const u = units.get(node.id);
              const d = dec[node.id];
              const cls = node.ghost ? " mr-ghost" : u ? ` mr-u k-${kindOf(u)}${d === true ? " yes" : d === false ? " no" : ""}` : node.gone ? " mr-gone" : "";
              const text = depth === 0 ? titleOf(page) : node.text || "（空白）";
              return (
                <div key={node.id} data-id={node.id} className={"mm-node d" + Math.min(depth, 2) + cls + (cur === node.id ? " sel" : "")} style={{ left: x, top: y, width: w, minHeight: h, "--c": color }}>
                  {u ? (
                    <>
                      <span className="mr-text" title={label(u)}>
                        {u.mod ? (
                          <>
                            <span className="mr-old">{charDiff(oldText.get(node.id), node.text || "").filter((s) => s.k !== "+").map((s, i) => <span key={i} className={s.k === "-" ? "rv-del" : ""}>{s.t}</span>)}</span>
                            <span className="mr-new">{charDiff(oldText.get(node.id), node.text || "").filter((s) => s.k !== "-").map((s, i) => <span key={i} className={s.k === "+" ? "rv-ins" : ""}>{s.t}</span>)}</span>
                          </>
                        ) : (
                          <span className={u.add ? "rv-ins" : u.del ? "rv-del" : ""}>{text}</span>
                        )}
                        {u.move && !u.order && <small>從「{u.from}」搬來</small>}
                      </span>
                      <span className="mr-ctl">
                        <button className={"rv-btn ok" + (d === true ? " on" : "")} title={"接受這個" + label(u)} disabled={busy} onClick={() => decide(node.id, true)}>
                          ✓
                        </button>
                        <button className={"rv-btn ng" + (d === false ? " on" : "")} title={"不接受這個" + label(u)} disabled={busy} onClick={() => decide(node.id, false)}>
                          ✕
                        </button>
                      </span>
                    </>
                  ) : (
                    <span>{text}</span>
                  )}
                  {node.collapsed && node.children?.length > 0 && <span className="mm-tog">+{node.children.length}</span>}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <div className="mr-legend">
        <i className="k-add" /> 新增 <i className="k-del" /> 刪除 <i className="k-mod" /> 修改 <i className="k-move" /> 搬移
        <span className="grow" />
        <span className="mr-tip">拖曳移動畫面・Ctrl+滾輪或兩指縮放</span>
      </div>
    </div>
  );
}
