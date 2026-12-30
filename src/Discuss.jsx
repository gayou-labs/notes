// 頁面旁邊的「討論」欄：幾個 AI 和你針對這一頁留言、互相回應、最後總結
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { store } from "./store.js";
import { getConfig, isConfigured } from "./aisync.js";
import { refreshInbox, isSynced, useInbox } from "./inbox.js";
import { useDiscuss, postComment, deleteComment, endDiscussion, readEnded, promptFor, preparePicture, findImage, loadImage } from "./discuss.js";
import { findByText, jumpTo } from "./changes.js";
import { titleOf, iconOf } from "./registry.js";
import { Md, MdImage } from "./Md.jsx";

const SEEN = "notes-discuss-seen";
const seenMap = () => {
  try {
    return JSON.parse(localStorage.getItem(SEEN) || "{}");
  } catch {
    return {};
  }
};
const drafts = new Map(); // 換頁時，打到一半的留言先留著
const when = (t) => (t ? new Date(t).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "");
const who = (n) => {
  const s = n.toLowerCase();
  return s === "我" ? "me" : /claude/.test(s) ? "claude" : /dot/.test(s) ? "dot" : /gpt|codex/.test(s) ? "gpt" : "other";
};
const KIND = { idea: "獨立建議", reply: "回應", summary: "總結" };
const STEPS = [
  { id: "idea", name: "各自提建議", tip: "貼給每一個 AI，它們先不看彼此的留言" },
  { id: "reply", name: "互看回應", tip: "貼給每一個 AI，請它們讀完大家的留言再回應" },
  { id: "summary", name: "總結", tip: "只貼給其中一個 AI，請它整理結論" },
];

const ChatIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5c-1.2 0-2.4-.3-3.4-.8L4 20l1.6-4.4A7.5 7.5 0 1 1 20 11.5Z" />
  </svg>
);

export function DiscussButton({ page, open, onClick }) {
  const list = useDiscuss().byPage[page.id] || [];
  const unread = !open && list.some((c) => who(c.from) !== "me" && c.at > (seenMap()[page.id] || 0));
  return (
    <button className={"ibtn dc-btn" + (open ? " on" : "")} title="討論" onClick={onClick}>
      <ChatIcon />
      {list.length > 0 && <span className="dc-count">{list.length}</span>}
      {unread && <span className="dot-badge" />}
    </button>
  );
}

// 參考範圍：可以勾選請 AI 一起看的頁面（母頁面、同一層、底下的子頁面；沒同步給 AI 的不列）
function refGroups(page, ctx) {
  const ok = (p) => p.type !== "folder" && isSynced(p);
  const item = (role, depth = 0) => (p) => ({ id: p.id, title: titleOf(p), icon: iconOf(p), role, depth });
  const parent = page.parentId ? ctx.byId[page.parentId] : null;
  const below = [];
  const walk = (id, d) => d < 6 && ctx.kids(id).forEach((c) => (ok(c) && below.push(item("子頁面", d)(c)), walk(c.id, d + 1)));
  walk(page.id, 0);
  return [
    { name: "母頁面", items: parent && ok(parent) ? [item("母頁面")(parent)] : [] },
    { name: "底下的子頁面", items: below },
    { name: "同一層的頁面", items: parent ? ctx.kids(parent.id).filter((p) => p.id !== page.id && ok(p)).map(item("同一層的頁面")) : [] },
  ].filter((g) => g.items.length);
}
function RefPicker({ page, groups, refs }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const key = (e) => e.key === "Escape" && (e.stopPropagation(), setOpen(false));
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [open]);
  const all = groups.flatMap((g) => g.items.map((i) => i.id));
  const on = new Set(refs.map((r) => r.id));
  const save = (ids) => store.putPage({ id: page.id, discussRefs: ids }).catch(() => {});
  const flip = (id) => save(all.filter((x) => (x === id ? !on.has(x) : on.has(x))));
  return (
    <div className="dc-scope">
      <span>參考範圍</span>
      <button className="dc-scopebtn" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{refs.length === 0 ? "只看這一頁" : refs.length === 1 ? `這一頁＋「${refs[0].title}」` : `這一頁＋其他 ${refs.length} 頁`}</span>
        <i aria-hidden>▾</i>
      </button>
      {open && (
        <>
          <div className="pop-scrim" onClick={() => setOpen(false)} />
          <div className="pop dc-refs">
            <div className="dc-reflist">
              <label className="dc-ref-row fixed">
                <input type="checkbox" checked disabled />
                <span className="pi">{iconOf(page)}</span>
                <span className="t">{titleOf(page)}</span>
                <small>目前這一頁</small>
              </label>
              {groups.map((g) => (
                <div key={g.name}>
                  <div className="dc-refsec">{g.name}</div>
                  {g.items.map((i) => (
                    <label key={i.id} className="dc-ref-row" style={{ paddingLeft: 8 + i.depth * 16 }}>
                      <input type="checkbox" checked={on.has(i.id)} onChange={() => flip(i.id)} />
                      <span className="pi">{i.icon}</span>
                      <span className="t">{i.title}</span>
                    </label>
                  ))}
                </div>
              ))}
            </div>
            <div className="dc-reffoot">
              <button className="btn sm ghost" disabled={on.size === all.length} onClick={() => save(all)}>全選</button>
              <button className="btn sm ghost" disabled={!on.size} onClick={() => save([])}>只看這一頁</button>
              <span className="grow" />
              <button className="btn sm" onClick={() => setOpen(false)}>完成</button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function Picture({ img, alt, name }) {
  const [url, setUrl] = useState("");
  const [bad, setBad] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!img) return;
    let live = true;
    setBad(false);
    loadImage(img).then((u) => live && setUrl(u), () => live && setBad(true));
    return () => (live = false);
  }, [img?.sha]);
  useEffect(() => {
    if (!open) return;
    const key = (e) => e.key === "Escape" && (e.stopPropagation(), setOpen(false));
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [open]);
  if (!img || bad) return <span className="dc-nopic">{bad ? "圖片讀取失敗" : "找不到圖片"}：{name.split("/").pop()}</span>;
  if (!url) return <span className="dc-nopic">圖片讀取中…</span>;
  return (
    <>
      <button className="dc-pic" title="看大圖" onClick={() => setOpen(true)}>
        <img src={url} alt={alt || "附圖"} onError={() => setBad(true)} />
      </button>
      {open &&
        createPortal(
          <div className="dc-view" role="dialog" aria-label="看大圖" onClick={() => setOpen(false)}>
            <img src={url} alt={alt || "附圖"} />
            <button className="dc-viewx" title="關閉">✕</button>
          </div>,
          document.body,
        )}
    </>
  );
}

export function DiscussPanel({ page, ctx, onClose }) {
  const dis = useDiscuss();
  const inbox = useInbox();
  const problem = dis.error || inbox.error;
  const list = dis.byPage[page.id] || [];
  const ended = dis.ended[page.id] || [];
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState("");
  const [d, setD] = useState(() => drafts.get(page.id) || { text: "", quote: "", replyTo: null, pics: [] });
  const [picked, setPicked] = useState("");
  const [flash, setFlash] = useState("");
  const [confirmEnd, setConfirmEnd] = useState(false);
  const input = useRef(null);
  const fileInput = useRef(null);
  const [over, setOver] = useState(false);
  const groups = refGroups(page, ctx);
  const refs = groups.flatMap((g) => g.items).filter((i) => (page.discussRefs || []).includes(i.id));
  const picture = (src, alt) => <Picture key={src} img={findImage(dis.images, page.id, src)} alt={alt} name={src} />;
  const body = useRef(null);
  const ready = isConfigured();
  const synced = isSynced(page);

  const put = (patch) =>
    setD((o) => {
      const n = { ...o, ...patch };
      drafts.set(page.id, n);
      return n;
    });
  const run = async (name, f) => {
    setBusy(name);
    setErr("");
    try {
      await f();
      return true;
    } catch (e) {
      setErr(e.message || String(e));
      return false;
    } finally {
      setBusy("");
    }
  };

  const MAX = 6;
  const addPics = (files) => {
    const list = [...files].filter((f) => f.type.startsWith("image/"));
    if (!list.length) return false;
    run("pic", async () => {
      for (const f of list) {
        if ((drafts.get(page.id)?.pics?.length || 0) >= MAX) throw new Error(`一則留言最多附 ${MAX} 張圖片`);
        const pic = await preparePicture(f);
        const cur = drafts.get(page.id) || { text: "", quote: "", replyTo: null, pics: [] };
        const n = { ...cur, pics: [...cur.pics, pic] };
        drafts.set(page.id, n);
        setD(n);
      }
    });
    return true;
  };
  const canSend = (d.text.trim() || d.pics.length > 0) && !busy;

  // 開著的時候每 45 秒看一次有沒有新留言
  useEffect(() => {
    if (!ready || !synced) return;
    refreshInbox();
    const iv = setInterval(() => document.visibilityState === "visible" && refreshInbox(), 45_000);
    return () => clearInterval(iv);
  }, [ready, synced]);
  // 看過就取消紅點
  useEffect(() => {
    if (!list.length) return;
    try {
      localStorage.setItem(SEEN, JSON.stringify({ ...seenMap(), [page.id]: Math.max(...list.map((c) => c.at)) }));
    } catch {}
  }, [list, page.id]);
  // 在頁面上選取文字 → 可以引用那一句
  useEffect(() => {
    const on = () => {
      const s = window.getSelection();
      const el = s?.anchorNode?.parentElement;
      if (!el?.closest?.(".bn-editor")) return;
      setPicked(s.toString().trim().split("\n")[0].slice(0, 120));
    };
    document.addEventListener("selectionchange", on);
    return () => document.removeEventListener("selectionchange", on);
  }, []);

  const copy = async (step) => {
    const text = promptFor(step, { title: titleOf(page), pageId: page.id, repo: getConfig().repo, refs });
    try {
      await navigator.clipboard.writeText(text);
      setCopied(step);
      setTimeout(() => setCopied(""), 2500);
    } catch {
      setErr("瀏覽器不讓網頁複製，請允許剪貼簿權限後再試一次");
    }
  };
  const send = () =>
    run("send", async () => {
      await postComment(page.id, d.text, { quote: d.quote, replyTo: d.replyTo?.name || "", pics: d.pics });
      put({ text: "", quote: "", replyTo: null, pics: [] });
      setTimeout(() => body.current?.scrollTo({ top: 1e9, behavior: "smooth" }), 60);
    });
  const goQuote = async (c) => {
    setErr("");
    const cur = await store.getContent(page.id).catch(() => null);
    const id = findByText(page.type, cur?.body || "", c.quote);
    if (!id) return setErr("頁面上找不到這句話，可能已經改過或刪掉了。");
    jumpTo(page, { kind: "mod", id }, onClose);
  };
  const goComment = (name) => {
    body.current?.querySelector(`[data-c="${CSS.escape(name)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    setFlash(name);
    setTimeout(() => setFlash(""), 1600);
  };

  const ai = list.filter((c) => who(c.from) !== "me");
  const next = ai.some((c) => c.kind === "summary") ? "end" : ai.some((c) => c.kind === "reply") ? "summary" : new Set(ai.map((c) => c.from)).size > 1 ? "reply" : "idea";

  return (
    <aside className="rpanel dc">
      <div className="rp-head">
        <b>討論</b>
        <span className="grow" />
        {ready && synced && (
          <button className="ibtn xs" title="看有沒有新留言" disabled={!!busy} onClick={() => run("load", refreshInbox)}>
            <span className={busy === "load" || inbox.loading ? "dc-spin" : ""}>↻</span>
          </button>
        )}
        <button className="ibtn xs" onClick={onClose} title="關閉">
          ✕
        </button>
      </div>

      {!ready || !synced ? (
        <div className="dc-empty">
          {!ready ? (
            <>
              <p>這台裝置還沒有 AI 資料夾的鑰匙，所以讀不到留言。</p>
              <a className="btn" href="#/settings">到設定貼上鑰匙</a>
            </>
          ) : (
            <>
              <p>這一頁還沒有給 AI 看。打開「同步給 AI」之後，就可以請它們在這裡留言。</p>
              <button className="btn primary" onClick={() => ctx.updatePage(page.id, page.aiExclude ? { aiExclude: false } : { aiSync: true })}>
                打開「同步給 AI」
              </button>
            </>
          )}
        </div>
      ) : (
        <>
          {groups.length > 0 && <RefPicker page={page} groups={groups} refs={refs} />}
          <div className="dc-steps">
            {STEPS.map((s, i) => (
              <button key={s.id} className={"dc-step" + (next === s.id ? " next" : "")} title={s.tip} onClick={() => copy(s.id)}>
                <span className="dc-num">{i + 1}</span>
                <span className="dc-sname">{s.name}</span>
                <span className="dc-copy">{copied === s.id ? "已複製 ✓" : "複製指令"}</span>
              </button>
            ))}
          </div>
          {copied && <p className="dc-tip">{STEPS.find((s) => s.id === copied).tip}。</p>}

          <MdImage.Provider value={picture}>
          <div className="rp-body dc-body" ref={body}>
            {list.length === 0 && !dis.checkedAt && !problem && (
              <div className="dc-empty">
                <p>正在讀取留言…</p>
              </div>
            )}
            {list.length === 0 && dis.checkedAt > 0 && (
              <div className="dc-empty">
                <p>還沒有人留言。按上面的「1 各自提建議」複製指令，貼給 Claude、GPT 或 Dot，它們的留言就會出現在這裡。</p>
              </div>
            )}
            {list.map((c) => {
              const w = who(c.from);
              const target = c.replyTo && list.find((x) => x.name === c.replyTo);
              return (
                <article key={c.key} data-c={c.name} className={`dc-c ${w} ${c.kind}` + (flash === c.name ? " flash" : "")}>
                  <header>
                    <span className="dc-av">{c.from.trim().slice(0, 1).toUpperCase()}</span>
                    <b>{c.from}</b>
                    {KIND[c.kind] && w !== "me" && <span className="dc-kind">{KIND[c.kind]}</span>}
                    <time>{when(c.at)}</time>
                  </header>
                  {c.pageVersion > 0 && page.updatedAt > c.pageVersion && (
                    <p className="dc-old">寫這則時頁面還是舊版，之後有更新過</p>
                  )}
                  {target && (
                    <button className="dc-ref" onClick={() => goComment(target.name)}>
                      ↩ 回應 {target.from}：{target.body.replace(/!\[[^\]]*\]\([^)]*\)/g, "〔圖片〕").replace(/[#*>`\n-]+/g, " ").trim().slice(0, 28)}…
                    </button>
                  )}
                  {c.quote && (
                    <button className="dc-quote" title="跳到頁面上的這一句" onClick={() => goQuote(c)}>
                      {c.quote}
                    </button>
                  )}
                  <Md text={c.body} />
                  <footer>
                    <button onClick={() => (put({ replyTo: { name: c.name, from: c.from } }), input.current?.focus())}>回覆</button>
                    <button disabled={!!busy} onClick={() => confirm(`要刪除 ${c.from} 的這則留言嗎？`) && run("del", () => deleteComment(c))}>
                      刪除
                    </button>
                  </footer>
                </article>
              );
            })}

            {list.length > 0 &&
              (confirmEnd ? (
                <div className="dc-end">
                  <p>這 {list.length} 則留言會收成一份紀錄，之後 AI 不會再讀。頁面內容不會變。</p>
                  <button className="btn sm primary" disabled={!!busy} onClick={() => run("end", () => endDiscussion(page.id, titleOf(page))).then(() => setConfirmEnd(false))}>
                    {busy === "end" ? "收起來中…" : "結束討論"}
                  </button>
                  <button className="btn sm" onClick={() => setConfirmEnd(false)}>
                    先不要
                  </button>
                </div>
              ) : (
                <button className={"btn sm dc-endbtn" + (next === "end" ? " next" : "")} disabled={!dis.checkedAt} onClick={() => setConfirmEnd(true)}>
                  結束討論
                </button>
              ))}
            {ended.length > 0 && (
              <div className="dc-ended">
                <div className="rp-sec">已結束的討論</div>
                {ended.map((f) => (
                  <Ended key={f.key} f={f} />
                ))}
              </div>
            )}
          </div>

          </MdImage.Provider>
          {(err || problem) && <p className="err-text dc-err">{err || problem}</p>}
          <div
            className={"dc-write" + (over ? " over" : "")}
            onDragOver={(e) => [...e.dataTransfer.types].includes("Files") && (e.preventDefault(), setOver(true))}
            onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget) && setOver(false)}
            onDrop={(e) => {
              setOver(false);
              if (e.dataTransfer.files.length) (e.preventDefault(), addPics(e.dataTransfer.files) || setErr("只能附圖片檔"));
            }}
          >
            {d.replyTo && (
              <div className="dc-chip">
                ↩ 回覆 {d.replyTo.from}
                <button title="取消" onClick={() => put({ replyTo: null })}>✕</button>
              </div>
            )}
            {d.quote ? (
              <div className="dc-chip">
                「{d.quote.slice(0, 30)}」
                <button title="取消" onClick={() => put({ quote: "" })}>✕</button>
              </div>
            ) : (
              picked && (
                <button className="dc-pick" onMouseDown={(e) => e.preventDefault()} onClick={() => (put({ quote: picked }), setPicked(""), input.current?.focus())}>
                  ＋ 引用「{picked.slice(0, 18)}{picked.length > 18 ? "…" : ""}」
                </button>
              )
            )}
            {(d.pics.length > 0 || busy === "pic") && (
              <div className="dc-thumbs">
                {d.pics.map((p) => (
                  <div key={p.id} className="dc-thumb">
                    <img src={p.url} alt="要附上的圖片" />
                    <button title="移除這張圖" disabled={busy === "send"} onClick={() => put({ pics: d.pics.filter((x) => x.id !== p.id) })}>✕</button>
                  </div>
                ))}
                {busy === "pic" && <span className="muted sm">處理中…</span>}
              </div>
            )}
            <textarea
              ref={input}
              rows={2}
              value={d.text}
              placeholder="寫下你的想法，也可以貼上截圖"
              onPaste={(e) => e.clipboardData.files.length && addPics(e.clipboardData.files) && e.preventDefault()}
              onChange={(e) => put({ text: e.target.value })}
              onKeyDown={(e) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing && canSend && send()}
            />
            <div className="dc-send">
            <input ref={fileInput} type="file" accept="image/*" multiple hidden onChange={(e) => (addPics(e.target.files), (e.target.value = ""))} />
            <button className="ibtn" title="附圖片" aria-label="附圖片" disabled={!!busy} onClick={() => fileInput.current.click()}>
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M4 5h16v14H4zM4 16l4.5-4.5 4 4 2.5-2.5 5 5M15.5 9.5h.01" />
              </svg>
            </button>
            <button className="btn sm primary" disabled={!canSend} onClick={send} title="Ctrl+Enter">
              {busy === "send" ? "送出中…" : "送出"}
            </button>
            </div>
          </div>
        </>
      )}
    </aside>
  );
}

function Ended({ f }) {
  const [text, setText] = useState(null);
  const [open, setOpen] = useState(false);
  const m = f.name.match(/^(\d{4})-(\d\d)-(\d\d)-(\d\d)(\d\d)/);
  const toggle = () => {
    setOpen(!open);
    if (text === null) readEnded(f).then((t) => setText(t.replace(/^# .*\n+/, "")), (e) => setText("讀取失敗：" + e.message));
  };
  return (
    <div className="dc-endrow">
      <button onClick={toggle}>
        {open ? "▾" : "▸"} {m ? `${+m[2]}/${+m[3]} ${m[4]}:${m[5]}` : f.name}
      </button>
      {open && (text === null ? <p className="muted sm">讀取中…</p> : <Md text={text} />)}
    </div>
  );
}
