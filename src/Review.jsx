// 在頁面上審閱 AI 的建議：紅色刪除線＝AI 要刪的、綠色底線＝AI 要加的，一處一處接受或拒絕
import { useMemo, useState } from "react";
import { getPage, titleOf } from "./registry.js";
import { computeOps, buildFinal, charDiff, inlineText } from "./review.js";
import { finishReview, endReview } from "./inbox.js";

const KIND = { add: "新增", del: "刪除", mod: "修改" };

function Inline({ content }) {
  if (!content) return null;
  if (content.type === "tableContent") return <span>{inlineText(content)}</span>;
  if (!Array.isArray(content)) return null;
  return content.map((c, i) => {
    if (c.type === "pageLink") {
      const p = getPage(c.props?.pageId);
      return (
        <span key={i} className="rv-chip">
          📄 {p ? titleOf(p) : "（找不到的頁面）"}
        </span>
      );
    }
    if (c.type === "link")
      return (
        <a key={i} href={c.href} target="_blank" rel="noreferrer">
          <Inline content={c.content} />
        </a>
      );
    if (c.type !== "text") return null;
    let el = c.text;
    const st = c.styles || {};
    if (st.code) el = <code>{el}</code>;
    if (st.bold) el = <b>{el}</b>;
    if (st.italic) el = <i>{el}</i>;
    if (st.underline) el = <u>{el}</u>;
    if (st.strike) el = <s>{el}</s>;
    return <span key={i}>{el}</span>;
  });
}

// 一個段落的外框（標題、清單符號、核取方塊…）
function Frame({ b, depth, num, children }) {
  const pad = { marginLeft: depth * 24 };
  const t = b.type;
  if (t === "heading") {
    const L = Math.min(b.props?.level || 1, 3);
    return (
      <div className={"rv-b rv-h" + L} style={pad}>
        {children}
      </div>
    );
  }
  const marker =
    t === "bulletListItem" ? "•" : t === "numberedListItem" ? `${num || 1}.` : t === "checkListItem" ? (b.props?.checked ? "☑" : "☐") : t === "quote" ? "▍" : null;
  if (t === "image") return <div className="rv-b rv-special" style={pad}>🖼 圖片{b.props?.caption ? "：" + b.props.caption : ""}</div>;
  if (t === "boardEmbed") return <div className="rv-b rv-special" style={pad}>🖼 嵌入白板「{titleOf(getPage(b.props?.pageId) || {})}」</div>;
  if (t === "htmlEmbed") return <div className="rv-b rv-special" style={pad}>🧩 HTML 小工具</div>;
  if (t === "codeBlock")
    return (
      <pre className="rv-b rv-code" style={pad}>
        {children}
      </pre>
    );
  return (
    <div className={"rv-b" + (marker ? " rv-li" : "")} style={pad}>
      {marker && <span className="rv-mark">{marker}</span>}
      <span className="rv-txt">{children}</span>
    </div>
  );
}

export default function ReviewView({ page, item, review }) {
  const ops = useMemo(() => computeOps(review.old, review.proposed), [review]);
  const units = ops.filter((o) => o.unit);
  const [dec, setDec] = useState({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const yes = units.filter((o) => dec[o.unit] === true).length;
  const no = units.filter((o) => dec[o.unit] === false).length;
  const left = units.length - yes - no;
  const setAll = (v) => setDec(Object.fromEntries(units.map((o) => [o.unit, v])));
  const missed = review.results ? review.results.filter((r) => !r.ok).length : 0;

  const finish = async () => {
    if (left && !confirm(`還有 ${left} 處沒有決定，這些會當成「不接受」。要完成審閱嗎？`)) return;
    setBusy(true);
    setErr("");
    try {
      await finishReview(item, buildFinal(ops, dec), yes);
    } catch (e) {
      setErr(e.message || String(e));
      setBusy(false);
    }
  };
  const cancel = () => {
    if (yes + no && !confirm("取消審閱？剛才的接受／拒絕不會保留，這筆建議會留在「AI 建議」裡。")) return;
    endReview();
  };

  // 編號清單的號碼
  const nums = [];
  const counters = {};
  ops.forEach((o, i) => {
    const e = o.neu || o.old;
    if (e.b.type === "numberedListItem") nums[i] = counters[e.depth] = (counters[e.depth] || 0) + 1;
    else counters[e.depth] = 0;
  });

  return (
    <div className="review">
      <div className="rv-bar">
        <div className="rv-title">
          🤖 審閱 <b>{item.from}</b> 的建議{item.note ? `：${item.note}` : ""}
        </div>
        <div className="rv-count">
          共 {units.length} 處・接受 {yes}・不接受 {no}
          {left > 0 && `・還沒決定 ${left}`}
          {missed > 0 && <span className="warn-text">（另有 {missed} 處找不到原文，不會出現在這裡）</span>}
        </div>
        <div className="rv-actions">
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
        {err && <p className="err-text">{err}</p>}
      </div>
      <div className="rv-doc">
        {units.length === 0 && <p className="muted">這筆建議套用後內容沒有差別。</p>}
        {ops.map((o, i) => {
          if (o.k === "eq")
            return (
              <Frame key={i} b={o.old.b} depth={o.old.depth} num={nums[i]}>
                <Inline content={o.old.b.content} />
              </Frame>
            );
          const d = dec[o.unit];
          const state = d === true ? " yes" : d === false ? " no" : "";
          const e = o.k === "del" ? o.old : o.neu;
          let body;
          if (o.k === "mod" && Array.isArray(o.old.b.content) && Array.isArray(o.neu.b.content))
            body = charDiff(o.old.text, o.neu.text).map((s, j) => (
              <span key={j} className={s.k === "-" ? "rv-del" : s.k === "+" ? "rv-ins" : ""}>
                {s.t}
              </span>
            ));
          else if (o.k === "mod")
            body = (
              <>
                <span className="rv-del">{o.old.text || "（原本的段落）"}</span>
                <span className="rv-ins">{o.neu.text || "（新的段落）"}</span>
              </>
            );
          else
            body = (
              <span className={o.k === "del" ? "rv-del" : "rv-ins"}>
                <Inline content={e.b.content} />
              </span>
            );
          return (
            <div key={i} className={"rv-unit k-" + o.k + state}>
              <div className="rv-unit-body">
                <Frame b={e.b} depth={e.depth} num={nums[i]}>
                  {body}
                </Frame>
              </div>
              <div className="rv-unit-ctl">
                <span className="rv-kind">{KIND[o.k]}</span>
                <button className={"rv-btn ok" + (d === true ? " on" : "")} title="接受" onClick={() => setDec({ ...dec, [o.unit]: d === true ? undefined : true })}>
                  ✓
                </button>
                <button className={"rv-btn ng" + (d === false ? " on" : "")} title="不接受" onClick={() => setDec({ ...dec, [o.unit]: d === false ? undefined : false })}>
                  ✕
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
