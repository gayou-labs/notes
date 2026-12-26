// 這一頁的 AI 修改紀錄：誰、什麼時候、改了什麼，可以看差異、可以復原
import { useEffect, useState } from "react";
import { getPageHistory, historyBodies, undoLog } from "./inbox.js";
import { computeChanges } from "./changes.js";
import { ChangeList } from "./Changes.jsx";

export function usePageHistory(pageId) {
  const [list, setList] = useState([]);
  useEffect(() => {
    let alive = true;
    const load = () => getPageHistory(pageId).then((l) => alive && setList(l));
    load();
    const on = (e) => (!e.detail || e.detail === pageId) && load();
    window.addEventListener("ai-history", on);
    return () => {
      alive = false;
      window.removeEventListener("ai-history", on);
    };
  }, [pageId]);
  return list;
}

const when = (t) => new Date(t).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const whatOf = (e) =>
  e.asNew ? "把 AI 的建議存成這一頁" : e.action === "new" ? "建立了這一頁" : e.action === "append" ? "在最後面補充了內容" : e.action === "edit" ? `修改了 ${e.count || ""} 處`.replace("  ", " ") : "整頁改寫";

export function HistoryPanel({ page, onClose }) {
  const list = usePageHistory(page.id);
  return (
    <aside className="rpanel">
      <div className="rp-head">
        <b>AI 修改紀錄</b>
        <span className="grow" />
        <button className="ibtn xs" onClick={onClose} title="關閉">
          ✕
        </button>
      </div>
      <div className="rp-body">
        {list.length === 0 && <p className="muted sm pad">AI 還沒有修改過這一頁。</p>}
        {list.map((e, i) => (
          <HistRow key={e.id} e={e} page={page} later={list.slice(0, i).some((x) => !x.undone)} onClose={onClose} />
        ))}
        {list.length > 0 && <p className="muted sm pad">每頁保留最近 30 筆；最近 10 筆可以看改了什麼、可以復原。</p>}
      </div>
    </aside>
  );
}

function HistRow({ e, page, later, onClose }) {
  const [diff, setDiff] = useState(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const canUndo = !e.undone && (e.hasBackup || e.action === "new" || e.asNew);

  const toggle = async () => {
    if (open) return setOpen(false);
    setOpen(true);
    if (diff === null) {
      const bodies = await historyBodies(e).catch(() => null);
      setDiff(bodies ? computeChanges(page.type, bodies[0], bodies[1]) || false : false);
    }
  };
  const undo = async () => {
    const isNew = e.action === "new" || e.asNew;
    const changed = later || (page.updatedAt || 0) > e.at + 5000;
    const msg = isNew
      ? `把「${page.title || "這一頁"}」移到垃圾桶？`
      : "把這一頁恢復成這次修改前的樣子？" +
        (changed ? "\n\n⚠️ 這次修改之後，這一頁又有變動（你或 AI 改的），復原後那些變動也會一起不見。" + (later ? "之後 AI 的修改也會一起標成已復原、放回「AI 建議」。" : "") : "");
    if (!confirm(msg + ((e.raw || e.hasRaw) ? "\n\n這筆建議會放回「AI 建議」，之後還可以重新匯入。" : ""))) return;
    setBusy(true);
    try {
      await undoLog(e);
    } catch (x) {
      alert(x.message);
    }
    setBusy(false);
  };

  return (
    <div className={"hist" + (e.undone ? " undone" : "")}>
      <div className="hist-head">
        <span className="muted sm">{when(e.at)}</span>
        <span className="from">{e.from}</span>
        {e.auto && <span className="tag">自動</span>}
        {e.undone && <span className="tag">{e.cascaded ? "跟著較早的一筆一起復原" : "已復原"}</span>}
      </div>
      <div className="hist-what">{whatOf(e)}</div>
      {e.note && <div className="hist-note">{e.note}</div>}
      <div className="hist-acts">
        {e.hasBackup && (
          <button className="btn sm ghost" onClick={toggle}>
            {open ? "收起" : "看改了什麼"}
          </button>
        )}
        {e.pruned && <span className="muted sm">比較久以前的紀錄，沒有保留修改內容</span>}
        {canUndo && (
          <button className="btn sm ghost" disabled={busy} onClick={undo}>
            復原
          </button>
        )}
      </div>
      {open && (
        <div className="hist-diff-box">
          {diff === null && <div className="muted sm">比對中…</div>}
          {diff === false && <div className="muted sm">找不到這次修改的內容。</div>}
          {diff && <ChangeList page={page} changes={diff} onClose={onClose} />}
          {diff && diff.length > 0 && <div className="muted sm hint">點一下可以跳到頁面上的位置</div>}
        </div>
      )}
    </div>
  );
}
