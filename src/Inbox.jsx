// 「AI 建議」收件匣畫面：看過內容、按匯入才會改到筆記
import { useEffect, useMemo, useState } from "react";
import { titleOf, iconOf } from "./registry.js";
import { isConfigured, formatSpec } from "./aisync.js";
import {
  useInbox,
  refreshInbox,
  addPasted,
  skipItem,
  importItem,
  getLog,
  undoLog,
  resolvePage,
  lineDiff,
  currentMarkdown,
  proposedMarkdown,
  previewHunks,
  startReview,
} from "./inbox.js";

const TYPE_NAME = { doc: "文件", mindmap: "心智圖" };

export default function InboxView({ ctx }) {
  const inbox = useInbox();
  const [pasteOpen, setPasteOpen] = useState(false);
  const [paste, setPaste] = useState("");
  const [msg, setMsg] = useState("");
  const [done, setDone] = useState(null); // 剛匯入的頁面（留在這裡，不自動跳走）
  const [log, setLog] = useState([]);
  const configured = isConfigured();

  useEffect(() => {
    refreshInbox();
    const load = () => getLog().then(setLog);
    load();
    window.addEventListener("ai-inbox-log", load);
    return () => window.removeEventListener("ai-inbox-log", load);
  }, []);

  const flash = (t) => {
    setMsg(t);
    setTimeout(() => setMsg(""), 2500);
  };
  const copyHelp = async () => {
    const text =
      "請用下面的格式回覆你的建議（可以一次給好幾筆，每筆都用 --- 開頭的檔頭）。我會把回覆貼回我的筆記工具匯入。\n\n" +
      formatSpec().replace("- 不要修改收件匣以外的檔案\n", "") +
      "\n頁面 ID 可以在 INDEX.md 找到；不知道 ID 的話寫頁面標題也可以。";
    try {
      await navigator.clipboard.writeText(text);
      flash("已複製，貼給 ChatGPT 或其他 AI 就好");
    } catch {
      flash("複製失敗，請再試一次");
    }
  };
  const doPaste = async () => {
    const n = await addPasted(paste);
    if (!n) return flash("沒有讀到內容");
    setPaste("");
    setPasteOpen(false);
    flash(`加入了 ${n} 筆建議`);
  };

  return (
    <div className="page inbox">
      <h1 className="h1">🤖 AI 建議</h1>
      <p className="muted">
        Claude、GPT、Codex 想新增或修改頁面時，會先放到這裡。你看過、按「匯入」才會真的改到筆記；改錯了可以在下面「最近處理」復原。有打開「讓 AI 自動更新」的頁面，新增、補充、修改會自動套用，同樣記在「最近處理」。
      </p>
      <div className="inbox-bar">
        <button className="btn sm" disabled={inbox.loading} onClick={() => refreshInbox()}>
          {inbox.loading ? "讀取中…" : "重新整理"}
        </button>
        <button className={"btn sm" + (pasteOpen ? " on" : "")} onClick={() => setPasteOpen((v) => !v)}>
          貼上建議
        </button>
        <button className="btn sm" onClick={copyHelp} title="給不能直接寫進 GitHub 的 AI（例如 ChatGPT 對話）">
          複製格式說明
        </button>
        <span className="muted sm">{msg}</span>
      </div>
      {done && (
        <div className="done-box">
          ✅ 已匯入「{titleOf(done)}」
          <a className="btn sm" href={"#/p/" + done.id}>
            開啟
          </a>
          <button className="ibtn xs" title="關閉" onClick={() => setDone(null)}>
            ✕
          </button>
        </div>
      )}
      {!configured && (
        <p className="banner">還沒設定 AI 資料夾的鑰匙，讀不到 AI 寫進 GitHub 的建議；但還是可以用「貼上建議」。</p>
      )}
      {inbox.error && <p className="banner err">讀取收件匣失敗：{inbox.error}</p>}
      {pasteOpen && (
        <div className="card">
          <p className="muted sm" style={{ marginTop: 0 }}>
            把 AI 照格式回覆的內容整段貼上。沒有檔頭的話，會當成一份新文件（第一行「# 標題」當頁名）。
          </p>
          <textarea className="inbox-paste" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={"---\naction: new\ntitle: …\nfrom: GPT\n---\n內容…"} />
          <div className="row-end">
            <button className="btn sm ghost" onClick={() => setPasteOpen(false)}>
              取消
            </button>
            <button className="btn sm primary" disabled={!paste.trim()} onClick={doPaste}>
              加入
            </button>
          </div>
        </div>
      )}

      {inbox.items.length === 0 && !inbox.loading && <p className="muted">目前沒有 AI 建議。</p>}
      {inbox.items.map((it) => (
        <ItemCard key={it.key} it={it} ctx={ctx} onDone={setDone} />
      ))}

      {log.length > 0 && (
        <>
          <h2 className="h2">最近處理</h2>
          <div className="inbox-log">
            {log.map((e) => (
              <LogRow key={e.id} e={e} ctx={ctx} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function pageOptions(ctx, forParent = false) {
  return ctx.pages
    .filter((p) => !ctx.isGone(p) && p.type !== "board" && (forParent || p.type !== "folder"))
    .map((p) => {
      const parent = p.parentId && ctx.byId[p.parentId];
      return { id: p.id, label: iconOf(p) + " " + titleOf(p) + (parent ? `（在「${titleOf(parent)}」裡）` : "") };
    })
    .sort((a, b) => a.label.localeCompare(b.label, "zh-Hant"));
}

function ItemCard({ it, ctx, onDone }) {
  const resolvedTarget = useMemo(() => resolvePage(it.target), [it.target, ctx.pages]); // eslint-disable-line react-hooks/exhaustive-deps
  const resolvedParent = useMemo(() => resolvePage(it.parent), [it.parent, ctx.pages]); // eslint-disable-line react-hooks/exhaustive-deps
  const [targetId, setTargetId] = useState(it.targetId || resolvedTarget?.id || "");
  const [parentId, setParentId] = useState(it.parentId ?? (resolvedParent?.id || ""));
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [diff, setDiff] = useState(null);
  const [hunkRes, setHunkRes] = useState(null);
  const [open, setOpen] = useState(true);
  const target = ctx.byId[targetId];
  const isNew = it.action === "new";
  const opts = useMemo(() => pageOptions(ctx), [ctx.pages]); // eslint-disable-line react-hooks/exhaustive-deps
  const parentOpts = useMemo(() => pageOptions(ctx, true), [ctx.pages]); // eslint-disable-line react-hooks/exhaustive-deps

  // 改寫：算出修改前後的差異
  useEffect(() => {
    setDiff(null);
    if (it.action !== "replace" || !target || target.type === "board") return;
    let dead = false;
    Promise.all([currentMarkdown(target), proposedMarkdown(it, target)])
      .then(([a, b]) => !dead && setDiff(lineDiff(a, b)))
      .catch(() => !dead && setDiff(false));
    return () => (dead = true);
  }, [it, target]);

  // 只改某幾段：檢查每一處找不找得到原文
  useEffect(() => {
    setHunkRes(null);
    if (it.action !== "edit" || !target || !["doc", "mindmap"].includes(target.type)) return;
    let dead = false;
    previewHunks(it, target)
      .then((r) => !dead && setHunkRes(r))
      .catch(() => !dead && setHunkRes(false));
    return () => (dead = true);
  }, [it, target]);
  const okCount = hunkRes ? hunkRes.filter((r) => r.ok).length : 0;

  const label = it.action === "edit"
    ? `修改「${target ? titleOf(target) : "？"}」的 ${it.hunks.length} 處`
    : isNew
    ? `新增${TYPE_NAME[it.type] || "文件"}「${it.title}」`
    : it.action === "append"
      ? `補充到「${target ? titleOf(target) : "？"}」`
      : it.action === "replace"
        ? `改寫「${target ? titleOf(target) : "？"}」`
        : "看不懂的建議";

  const run = async (fn, text) => {
    setBusy(text);
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr(e.message || String(e));
      setBusy("");
    }
  };
  const doImport = () =>
    run(async () => {
      if (stale && !confirm(staleText + "\n\n還是要匯入嗎？")) return setBusy("");
      const manyN = it.action === "edit" && hunkRes ? hunkRes.filter((r) => r.ok && r.many).length : 0;
      if (manyN && !confirm(`有 ${manyN} 處原文在頁面上出現不只一次，會改第一個出現的地方。\n確定位置沒錯的話再匯入；不確定的話可以先按「略過」，請 AI 多抄一點原文再送一次。\n\n要匯入嗎？`)) return setBusy("");
      if (it.action === "edit" && hunkRes && okCount < it.hunks.length && !confirm(`有 ${it.hunks.length - okCount} 處找不到原文，這次只會套用找得到的 ${okCount} 處。\n找不到的部分會留在 AI 建議裡，等你處理。\n\n要匯入嗎？`)) return setBusy("");
      const page = await importItem(it, { targetId, parentId });
      if (page) onDone(page);
    }, "匯入中…");
  const doAsNew = () =>
    run(async () => {
      const page = await importItem(it, { targetId, asNew: true });
      if (page) onDone(page);
    }, "匯入中…");
  // 在頁面上審閱：打開那一頁，一處一處接受或拒絕
  const doReview = () =>
    run(async () => {
      const p = await startReview(it, targetId);
      location.hash = "#/p/" + p.id;
    }, "準備中…");
  const canReview = !isNew && ["edit", "append", "replace"].includes(it.action) && ["doc", "mindmap"].includes(target?.type) && (it.action !== "edit" || okCount > 0);
  const doSkip = () => {
    if (it.restored && !confirm("略過後這筆建議就會刪掉，不能再匯入。確定嗎？")) return;
    run(() => skipItem(it), "略過中…");
  };
  // AI 提出建議之後，你又改過那一頁 → 提醒（直接匯入可能蓋掉或重複你後來的修改）
  const since = it.basedOn || it.createdAt || 0;
  // 匯入中途頁面也會被改到，那時不要再判斷，免得提醒一閃而過
  const [frozen, setFrozen] = useState(null);
  const liveStale = (it.action === "append" || it.action === "replace") && !!target && !!since && (target.updatedAt || 0) > since + 3000;
  const stale = busy ? !!frozen : liveStale;
  useEffect(() => {
    if (!busy) setFrozen(liveStale);
  }, [busy, liveStale]);
  const staleText = !stale
    ? ""
    : `AI 提出這筆建議之後，你又改過「${titleOf(target)}」。` +
      (it.action === "replace" ? "直接改寫可能會蓋掉你後來的修改。不確定的話，可以先按「存成新頁面」對照著改。" : "補充的內容可能和你後來改的重複。");

  const added = diff ? diff.filter((d) => d.k === "+").length : 0;
  const removed = diff ? diff.filter((d) => d.k === "-").length : 0;

  return (
    <div className="card inbox-item">
      <div className="inbox-head">
        <span className="from">{it.from}</span>
        <b className="what">{label}</b>
        {!it.local && !it.main && <span className="tag">分支 {it.branch}</span>}
        {it.local && <span className="tag">{it.autoFailed ? "自動套用失敗" : it.leftover ? "上次沒套用到的部分" : it.restored ? "復原後放回" : "貼上"}</span>}
        <span className="grow" />
        <button className="ibtn xs" title={open ? "收合" : "展開"} onClick={() => setOpen(!open)}>
          {open ? "▾" : "▸"}
        </button>
      </div>
      {it.note && <p className="inbox-note">{it.note}</p>}
      {it.autoFailed && <p className="err-text">自動套用時出錯：{it.autoFailed}，請手動處理。</p>}
      {it.badAction && <p className="err-text">看不懂的動作「{it.badAction}」，只能略過。</p>}

      {!isNew && it.action && (
        <label className="inbox-pick">
          <span>{it.action === "append" ? "接在這一頁最後面：" : it.action === "edit" ? "要修改的頁面：" : "要改寫的頁面："}</span>
          <select value={targetId} onChange={(e) => setTargetId(e.target.value)}>
            <option value="">請選擇頁面…</option>
            {opts.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          {!resolvedTarget && it.target && <em className="warn-text">找不到「{it.target}」，請自己選</em>}
        </label>
      )}
      {isNew && (
        <label className="inbox-pick">
          <span>放在：</span>
          <select value={parentId} onChange={(e) => setParentId(e.target.value)}>
            <option value="">最上層（會自動同步給 AI）</option>
            {parentOpts.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          {!resolvedParent && it.parent && <em className="warn-text">找不到「{it.parent}」</em>}
        </label>
      )}

      {open && (
        <div className="inbox-preview">
          {it.action === "replace" && target && diff && (
            <>
              <div className="muted sm">
                和目前內容比較：<span className="d-add">＋{added} 行</span>　<span className="d-del">－{removed} 行</span>
              </div>
              <pre className="diff">
                {diff.map((d, i) => (
                  <div key={i} className={d.k === "+" ? "d-add" : d.k === "-" ? "d-del" : ""}>
                    {(d.k === " " ? "  " : d.k + " ") + d.t}
                  </div>
                ))}
              </pre>
            </>
          )}
          {it.action === "edit" && (
            <>
              {!target && <div className="muted sm">選好頁面後會檢查每一處找不找得到</div>}
              {target && !["doc", "mindmap"].includes(target.type) && <div className="err-text">只有文件和心智圖可以只改某幾處</div>}
              {it.hunks.map((h, i) => {
                const r = hunkRes && hunkRes[i];
                return (
                  <div key={i} className="hunk">
                    <div className="hunk-head">
                      第 {i + 1} 處：{h.kind === "replace" ? (h.put ? "修改" : "刪除") : h.kind === "after" ? "在這段後面插入" : h.kind === "under" ? "加在這個分支底下" : h.kind === "move" ? "搬到另一個分支底下" : "在這段前面插入"}
                      {r && (r.ok ? <span className={r.many ? "bad-tag" : "ok-tag"}>{r.many ? target?.type === "mindmap" ? "⚠ 有好幾個同名的分支，會用第一個" : "⚠ 頁面上有好幾處一樣，會改第一處" : r.approx ? "✓ 找到了（在一段的中間，會插在這一段的" + (h.kind === "after" ? "後面）" : "前面）") : "✓ 找到了"}</span> : <span className="bad-tag">✗ {r.why}</span>)}
                    </div>
                    <pre className="diff">
                      {h.find.split("\n").map((t, j) => (
                        <div key={"f" + j} className={h.kind === "replace" ? "d-del" : "d-ctx"}>
                          {(h.kind === "replace" ? "- " : "  ") + t}
                        </div>
                      ))}
                      {h.put.split("\n").filter((t, j, a) => h.put || a.length > 1).map((t, j) => (
                        <div key={"p" + j} className="d-add">
                          {(h.kind === "move" ? "→ " : "+ ") + t}
                        </div>
                      ))}
                    </pre>
                  </div>
                );
              })}
            </>
          )}
          {it.action !== "edit" && !(it.action === "replace" && target && diff) && (
            <>
              {it.action === "append" && <div className="muted sm">會加在最後面的內容：</div>}
              {it.action === "replace" && <div className="muted sm">{target ? "比對中…" : "選好頁面後會顯示改了哪些地方"}</div>}
              <pre className="md">{it.body}</pre>
            </>
          )}
        </div>
      )}
      {stale && (
        <p className="warn-box">
          ⚠️ AI 提出這筆建議之後，你又改過「{titleOf(target)}」（{new Date(target.updatedAt).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}）。
          {it.action === "replace"
            ? "直接改寫可能會蓋掉你後來的修改（上面紅色刪除線的行要特別看）。不確定的話，可以先「存成新頁面」對照著改。"
            : "補充的內容可能和你後來改的重複，匯入前看一下。"}
        </p>
      )}
      {target?.type === "board" && <p className="err-text">白板不能用這種方式修改。</p>}
      {target?.type === "folder" && <p className="err-text">這是資料夾，沒有內文，不能補充或修改。</p>}
      {err && <p className="err-text">{err}</p>}
      <div className="row-end">
        <button className="btn sm ghost" disabled={!!busy} onClick={doSkip}>
          略過
        </button>
        {canReview && (
          <button className="btn sm" disabled={!!busy} onClick={doReview} title="打開那一頁，像編輯建議一樣一處一處接受或拒絕">
            在頁面上審閱
          </button>
        )}
        {!isNew && it.action && it.action !== "edit" && (
          <button className="btn sm" disabled={!!busy || !target || target.type === "board" || target.type === "folder"} onClick={doAsNew} title="不改原本的頁面，把建議存成它底下的新頁面">
            存成新頁面
          </button>
        )}
        <button
          className="btn sm primary"
          disabled={!!busy || !it.action || (!isNew && (!target || target.type === "board" || target.type === "folder")) || (it.action === "edit" && (!hunkRes || !okCount))}
          onClick={doImport}
        >
          {busy || (isNew ? "匯入" : it.action === "append" ? "匯入（補充）" : it.action === "edit" ? `匯入（修改 ${hunkRes ? okCount : "…"} 處）` : "匯入（改寫）")}
        </button>
      </div>
    </div>
  );
}

function LogRow({ e, ctx }) {
  const [busy, setBusy] = useState(false);
  const p = ctx.byId[e.pageId];
  const what =
    e.action === "new" || e.asNew ? `新增「${e.title}」` : e.action === "append" ? `補充「${e.title}」` : e.action === "edit" ? `修改「${e.title}」${e.count ? ` ${e.count} 處` : ""}` : `改寫「${e.title}」`;
  const undo = async () => {
    const back = (e.raw || e.hasRaw) ? "\n\n這筆建議會放回上面，之後還可以重新匯入。" : "";
    if (!confirm((e.action === "new" || e.asNew ? `把「${e.title}」移到垃圾桶？` : `把「${e.title}」恢復成這次修改前的內容？之後在這頁做的修改也會被蓋掉。`) + back)) return;
    setBusy(true);
    try {
      await undoLog(e);
    } catch (x) {
      alert(x.message);
    }
    setBusy(false);
  };
  return (
    <div className="inbox-logrow">
      <span className="muted sm">{new Date(e.at).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
      <span className="from">{e.from}</span>
      {e.auto && <span className="tag">自動</span>}
      <span className="grow">{what}</span>
      {e.undone ? (
        <span className="muted sm">{e.putBack ? "已復原，建議放回上面" : "已復原"}</span>
      ) : (
        <>
          {p && !p.trashed && (
            <a className="btn sm ghost" href={"#/p/" + p.id}>
              開啟
            </a>
          )}
          <button className="btn sm ghost" disabled={busy} onClick={undo}>
            復原
          </button>
        </>
      )}
    </div>
  );
}
