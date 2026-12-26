// 每頁的版本紀錄：自動備份、兩台裝置衝突時另一份的內容、還原前的內容。可以比較、可以還原
import { useEffect, useState } from "react";
import { store } from "./store.js";
import { actions } from "./registry.js";
import { listVersions, saveVersion } from "./versions.js";
import { computeChanges } from "./changes.js";
import { ChangeList } from "./Changes.jsx";
import { newVer } from "./merge.js";

const when = (t) => new Date(t).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function VersionsPanel({ page, onClose }) {
  const [list, setList] = useState(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      listVersions(page.id)
        .then((l) => alive && setList(l))
        .catch(() => alive && setList([]));
    load();
    const on = (e) => (!e.detail || e.detail === page.id) && load();
    window.addEventListener("page-versions", on);
    return () => {
      alive = false;
      window.removeEventListener("page-versions", on);
    };
  }, [page.id]);
  return (
    <aside className="rpanel">
      <div className="rp-head">
        <b>版本紀錄</b>
        <span className="grow" />
        <button className="ibtn xs" onClick={onClose} title="關閉">
          ✕
        </button>
      </div>
      <div className="rp-body">
        {list === null && <p className="muted sm pad">讀取中…</p>}
        {list?.length === 0 && <p className="muted sm pad">還沒有版本。開始編輯時會自動留一份改之前的樣子，之後邊改邊存，最多每 3 分鐘一份。</p>}
        {list?.map((v) => (
          <VerRow key={v.id} v={v} page={page} onClose={onClose} />
        ))}
        {list?.length > 0 && <p className="muted sm pad">每頁保留最近 20 個版本。換回舊版本前，會先把目前的內容也存一份，不怕換錯。</p>}
      </div>
    </aside>
  );
}

function VerRow({ v, page, onClose }) {
  const [open, setOpen] = useState(false);
  const [diff, setDiff] = useState(null);
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    if (open) return setOpen(false);
    setOpen(true);
    if (diff !== null) return;
    try {
      const cur = await store.getContent(page.id);
      setDiff(computeChanges(page.type, v.body, cur?.body || "") || false);
    } catch {
      setDiff(false);
    }
  };
  const restore = async () => {
    if (!confirm(`把這一頁換回 ${when(v.at)} 的版本？\n\n目前的內容會先存成一個版本，之後還可以換回來。`)) return;
    setBusy(true);
    try {
      window.dispatchEvent(new Event("flush-now")); // 先把還沒存的修改存起來
      const cur = await store.getContent(page.id);
      if (cur?.body) await saveVersion(page.id, cur.body, "還原前的內容", page.type);
      await store.putContent(page.id, { body: v.body, clientId: "restore", savedAt: Date.now(), ver: newVer(), base: cur?.ver || null });
      actions.updatePage(page.id, {});
    } catch (e) {
      alert("還原失敗：" + (e.message || e));
    }
    setBusy(false);
  };
  return (
    <div className="hist">
      <div className="hist-head">
        <span className="muted sm">{when(v.at)}</span>
      </div>
      <div className="hist-what">{v.reason || "版本"}</div>
      <div className="hist-acts">
        <button className="btn sm ghost" onClick={toggle}>
          {open ? "收起" : "和目前比較"}
        </button>
        <button className="btn sm ghost" disabled={busy} onClick={restore}>
          換回這個版本
        </button>
      </div>
      {open && (
        <div className="hist-diff-box">
          {diff === null && <div className="muted sm">比對中…</div>}
          {diff === false && <div className="muted sm">沒辦法比較這個版本。</div>}
          {diff && diff.length > 0 && <div className="muted sm">從這個版本到現在，改了這些地方（點一下跳到頁面上）：</div>}
          {diff && <ChangeList page={page} changes={diff} onClose={onClose} oldLabel="這個版本" newLabel="現在" />}
        </div>
      )}
    </div>
  );
}
