import { createPortal } from "react-dom";
import { Component, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  store,
  CHANNEL,
  cloudConfigured,
  uid16,
  onSyncStatus,
  exportAll,
  pendingWrites,
  importAll,
  readLocalData,
  clearLocalData,
} from "./store.js";
import Editor from "./Editor.jsx";
import { setPageIndex, actions, touchPage } from "./registry.js";
import { BacklinksPanel } from "./Links.jsx";
import { HistoryPanel, usePageHistory } from "./History.jsx";
import { VersionsPanel } from "./Versions.jsx";
import { duplicatePage } from "./duplicate.js";
import { DiscussPanel, DiscussButton } from "./Discuss.jsx";
import { linesOf } from "./lines.js";
import { pageToMarkdown, pageToZip, planTemplate } from "./md.js";
import * as ai from "./aisync.js";
import { useInbox, refreshInbox, clearAutoNote, autoScope, retryAuto, isSynced, endReview, startReview, resolvePage } from "./inbox.js";
import { newVer } from "./merge.js";
import { reloadOnce } from "./reload.js";

// 某個部分出錯時只顯示提示，不要整個畫面變白
class ErrorBoundary extends Component {
  constructor(p) {
    super(p);
    this.state = { err: null };
  }
  static getDerivedStateFromError(err) {
    return { err };
  }
  componentDidUpdate(prev) {
    if (prev.resetKey !== this.props.resetKey && this.state.err) this.setState({ err: null });
  }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div className="empty">
        <p>這個畫面載入失敗了（可能是網站剛更新）。</p>
        <button className="btn" onClick={() => location.reload()}>
          重新整理
        </button>
        <p className="muted sm">{String(this.state.err?.message || this.state.err).slice(0, 200)}</p>
      </div>
    );
  }
}

// 載入失敗（多半是網站剛更新）→ 自動重新整理一次
const lazyRetry = (f) => lazy(() => f().catch((e) => (reloadOnce() ? new Promise(() => {}) : Promise.reject(e))));
const Board = lazyRetry(() => import("./Board.jsx"));
const MindMap = lazyRetry(() => import("./MindMap.jsx"));
const InboxView = lazyRetry(() => import("./Inbox.jsx"));
const ReviewView = lazyRetry(() => import("./Review.jsx"));
const MapReview = lazyRetry(() => import("./MapReview.jsx"));
const GraphView = lazyRetry(() => import("./Links.jsx").then((m) => ({ default: m.GraphView })));

const EMOJIS = "📝 📒 📓 📔 📕 📗 📘 📙 📚 📄 📋 📌 📎 🗂️ 🗓️ 📅 ⏰ ✅ ☑️ ⭐ 💡 🔖 🏷️ 🧠 💬 🎯 🚀 🛠️ 🔧 ⚙️ 💻 🖥️ 📱 🎨 🖌️ ✏️ 🖍️ 📷 🎬 🎵 🍀 🌱 🌸 🔥 💧 ☀️ 🌙 ❤️ 🧡 💛 💚 💙 💜 🖤 🏠 ✈️ 🍳 ☕ 🐱 🐶".split(" ");

/* ---------------- 小工具 ---------------- */
const now = () => Date.now();
const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0);
const titleOf = (p) => p?.title?.trim() || (p?.type === "board" ? "未命名白板" : p?.type === "mindmap" ? "未命名心智圖" : p?.type === "folder" ? "未命名資料夾" : "未命名");
const iconOf = (p) => p?.icon || (p?.type === "board" ? "🖼️" : p?.type === "mindmap" ? "🧠" : p?.type === "folder" ? "📁" : "📄");

function useHashRoute() {
  const get = () => {
    const h = location.hash.replace(/^#\/?/, "");
    const [view, id] = h.split("/");
    return { view: view || "home", id: id || null };
  };
  const [r, setR] = useState(get);
  useEffect(() => {
    const on = () => setR(get());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return r;
}
const go = (path) => (location.hash = "#/" + path);

function useTheme() {
  const [pref, setPref] = useState(() => {
    try {
      return localStorage.getItem("notes-theme") || "system";
    } catch {
      return "system";
    }
  });
  const [sysDark, setSysDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const m = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setSysDark(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  const theme = pref === "system" ? (sysDark ? "dark" : "light") : pref;
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#191919" : "#ffffff");
  }, [theme]);
  const set = (v) => {
    setPref(v);
    try {
      localStorage.setItem("notes-theme", v);
    } catch {}
  };
  return [theme, pref, set];
}

const isMobile = () => matchMedia("(max-width: 820px)").matches;

/* ---------------- App ---------------- */
export default function App() {
  const [user, setUser] = useState(undefined);
  const [pages, setPages] = useState(null);
  const [sync, setSync] = useState({ inflight: 0, online: true, error: null });
  const [sideOpen, setSideOpen] = useState(() => !isMobile());
  const [searchOpen, setSearchOpen] = useState(false);
  const [blOpen, setBlOpenRaw] = useState(() => {
    try {
      return localStorage.getItem("notes-rpanel") === "1" && !isMobile();
    } catch {
      return false;
    }
  });
  const [histOpen, setHistOpenRaw] = useState(false);
  const [verOpen, setVerOpenRaw] = useState(false);
  const [disOpen, setDisOpenRaw] = useState(false);
  const setDisOpen = (v) => {
    setDisOpenRaw(v);
    if (v) (setBlOpen(false), setHistOpenRaw(false), setVerOpenRaw(false));
  };
  const setHistOpen = (v) => {
    setHistOpenRaw(v);
    if (v) (setBlOpen(false), setVerOpenRaw(false), setDisOpenRaw(false));
  };
  const setVerOpen = (v) => {
    setVerOpenRaw(v);
    if (v) (setBlOpen(false), setHistOpenRaw(false), setDisOpenRaw(false));
  };
  const setBlOpen = (v) => {
    setBlOpenRaw(v);
    if (v) (setHistOpenRaw(false), setVerOpenRaw(false), setDisOpenRaw(false));
    try {
      localStorage.setItem("notes-rpanel", v ? "1" : "0");
    } catch {}
  };
  const [theme, themePref, setTheme] = useTheme();
  const route = useHashRoute();

  useEffect(() => store.init(setUser), []);
  useEffect(() => onSyncStatus(setSync), []);
  // 關閉或重新整理時：先把還沒存的內容存起來；如果還有內容沒上傳到雲端，跳出提醒
  useEffect(() => {
    const on = (e) => {
      window.dispatchEvent(new Event("flush-now"));
      if (cloudConfigured && pendingWrites() > 0) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", on);
    return () => window.removeEventListener("beforeunload", on);
  }, []);
  useEffect(() => {
    if (!user) return;
    return store.subscribePages(setPages);
  }, [user]);

  // 手機：換頁後收起側邊欄
  useEffect(() => {
    if (isMobile()) setSideOpen(false);
  }, [route.view, route.id]);

  useEffect(() => {
    const on = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "\\") {
        e.preventDefault();
        setSideOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  const byId = useMemo(() => Object.fromEntries((pages || []).map((p) => [p.id, p])), [pages]);
  const isGone = useCallback(
    (p) => {
      for (let i = 0, q = p; q && i < 50; i++, q = byId[q.parentId]) if (q.trashed) return true;
      return false;
    },
    [byId],
  );
  const kids = useCallback(
    (parentId) => (pages || []).filter((p) => (p.parentId || null) === parentId && !p.trashed).sort(byOrder),
    [pages],
  );

  const createPage = async ({ parentId = null, type = "doc", open = true, title = "", blocks = null } = {}) => {
    const siblings = kids(parentId);
    const p = {
      id: uid16(),
      title,
      icon: "",
      type,
      parentId,
      order: (siblings.at(-1)?.order ?? 0) + 1,
      createdAt: now(),
      updatedAt: now(),
      trashed: false,
      favorite: false,
      fullWidth: type !== "doc",
    };
    // 建立時就寫入內容：之後離線打開也知道「這頁本來就是空的」，不會跟「還沒讀到」搞混
    const nid = () => uid16();
    const body = blocks
      ? JSON.stringify(blocks)
      : type === "mindmap"
        ? JSON.stringify({ root: { id: "root", text: "", children: ["想法 1", "想法 2", "想法 3"].map((t) => ({ id: nid(), text: t, children: [] })) } })
        : "";
    if (type !== "folder") store.putContent(p.id, { body, clientId: "template", savedAt: now(), ver: newVer(), base: null }).catch(() => {});
    store.putPage(p).catch(() => {});
    if (parentId) setExpanded(parentId, true);
    if (open) go("p/" + p.id);
    return p;
  };
  const updatePage = (id, patch) => store.putPage({ id, ...patch, updatedAt: now() }).catch(() => {});
  useEffect(() => setPageIndex(pages), [pages]);
  // AI 資料夾：標記的頁面有改動時，過一會兒自動同步到 GitHub（只有設定了鑰匙的裝置會做）
  const aiSig = useRef(null);
  const aiTimer = useRef(null);
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  useEffect(() => {
    if (!pages || !ai.isConfigured()) return;
    const byIdNow = Object.fromEntries(pages.map((p) => [p.id, p]));
    const kidsNow = (pid) => pages.filter((p) => (p.parentId || null) === pid && !p.trashed).sort(byOrder);
    const kidsSig = (pid) => kidsNow(pid).filter((c) => !c.aiExclude);
    const roots = ai.syncedRoots(pages, byIdNow);
    const sig = roots.map((r) => r.id).join(",") + "#" + ai.signature(roots, kidsSig, byIdNow);
    // 只有同步範圍內的內容有變才重新計時；改了別的頁面不會把已經排好的同步取消
    if (sig === aiSig.current) return;
    const first = aiSig.current === null;
    aiSig.current = sig;
    clearTimeout(aiTimer.current);
    aiTimer.current = setTimeout(() => {
      aiTimer.current = null;
      const ps = pagesRef.current; // 用同步當下最新的頁面資料
      const b = Object.fromEntries(ps.map((p) => [p.id, p]));
      const k = (pid) => ps.filter((p) => (p.parentId || null) === pid && !p.trashed).sort(byOrder);
      ai.syncNow({ pages: ps, byId: b, kids: k }).catch(() => {});
    }, first ? 5000 : 15000);
  }, [pages]);
  useEffect(() => () => clearTimeout(aiTimer.current), []);
  // AI 建議收件匣：開啟後、回到畫面時、每 10 分鐘看一次 GitHub 有沒有新建議
  const inbox = useInbox();
  useEffect(() => {
    if (!user) return;
    let last = 0;
    const run = () => {
      if (Date.now() - last < 60_000) return;
      last = Date.now();
      refreshInbox();
    };
    const t = setTimeout(run, 4000);
    const iv = setInterval(run, 10 * 60_000);
    const vis = () => document.visibilityState === "visible" && run();
    document.addEventListener("visibilitychange", vis);
    return () => (clearTimeout(t), clearInterval(iv), document.removeEventListener("visibilitychange", vis));
  }, [user]);
  const routeKey = route.view + ":" + (route.id || "");
  useEffect(() => {
    const t = setTimeout(retryAuto, 1500);
    return () => clearTimeout(t);
  }, [routeKey]);
  actions.createPage = createPage;
  actions.updatePage = updatePage;
  actions.theme = theme;
  const touch = (id) => updatePage(id, {});

  const [expandedSet, setExpandedSet] = useState(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem("notes-expanded") || "[]"));
    } catch {
      return new Set();
    }
  });
  const setExpanded = (id, v) =>
    setExpandedSet((s) => {
      const n = new Set(s);
      v ? n.add(id) : n.delete(id);
      try {
        localStorage.setItem("notes-expanded", JSON.stringify([...n]));
      } catch {}
      return n;
    });

  if (user === undefined) return <Splash text="載入中…" />;
  if (user === null) return <Login />;
  if (pages === null) return <Splash text={sync.error ? "讀取失敗：" + sync.error : "讀取筆記中…"} />;

  const page = route.view === "p" ? byId[route.id] : null;
  const ctx = { pages, byId, kids, isGone, createPage, updatePage, touch, expandedSet, setExpanded, user, theme, blOpen, setBlOpen, histOpen, setHistOpen, verOpen, setVerOpen };

  let main;
  if (route.view === "p") {
    main = page ? <PageView key={page.id} page={page} ctx={ctx} /> : <Empty text="找不到這一頁，可能已被永久刪除。" />;
  } else if (route.view === "trash") main = <TrashView ctx={ctx} />;
  else if (route.view === "graph")
    main = (
      <Suspense fallback={<div className="loading">載入關聯圖…</div>}>
        <GraphView ctx={ctx} />
      </Suspense>
    );
  else if (route.view === "inbox")
    main = (
      <Suspense fallback={<div className="loading">載入中…</div>}>
        <InboxView ctx={ctx} />
      </Suspense>
    );
  else if (route.view === "settings")
    main = <SettingsView ctx={ctx} themePref={themePref} setTheme={setTheme} sync={sync} />;
  else main = <HomeView ctx={ctx} />;

  const crumbs = page ? breadcrumb(page, byId) : [];
  const fullBleed = route.view === "graph" || page?.type === "board" || page?.type === "mindmap";

  return (
    <div className={"app" + (sideOpen ? " side-open" : "")}>
      <Sidebar ctx={ctx} route={route} sync={sync} onSearch={() => setSearchOpen(true)} onClose={() => setSideOpen(false)} />
      <div className="scrim" onClick={() => setSideOpen(false)} />
      <main className="main">
        <header className="topbar">
          <button className="ibtn menu-btn" title="側邊欄 (Ctrl+\)" onClick={() => setSideOpen((v) => !v)}>
            <Icon name="menu" />
            {inbox.items.length > 0 && <span className="dot-badge" />}
          </button>
          <nav className="crumbs">
            {route.view === "p" &&
              crumbs.map((c, i) => (
                <span key={c.id} className="crumb">
                  {i > 0 && <span className="sep">/</span>}
                  <a href={"#/p/" + c.id}>
                    <span className="ci">{iconOf(c)}</span>
                    {titleOf(c)}
                  </a>
                </span>
              ))}
            {route.view === "trash" && <span className="crumb">垃圾桶</span>}
            {route.view === "settings" && <span className="crumb">設定</span>}
            {route.view === "graph" && <span className="crumb">🕸️ 關聯圖</span>}
            {route.view === "inbox" && <span className="crumb">🤖 AI 建議</span>}
          </nav>
          <SyncDot sync={sync} />
          {page && page.type !== "folder" && !isGone(page) && <DiscussButton page={page} open={disOpen} onClick={() => setDisOpen(!disOpen)} />}
          {page && (
            <button className={"ibtn" + (blOpen ? " on" : "")} title="反向連結" onClick={() => setBlOpen(!blOpen)}>
              <Icon name="link" />
            </button>
          )}
          {page && <PageMenu page={page} ctx={ctx} />}
        </header>
        {sync.error && /permission|權限|insufficient/i.test(sync.error) && (
          <div className="banner err">
            這個 Google 帳號沒有讀寫權限。請確認登入的是設定在資料庫規則裡的帳號。
            <button className="btn sm" onClick={() => store.signOut()}>
              換帳號
            </button>
          </div>
        )}
        {CHANNEL === "preview" && (
          <div className="banner preview">
            預覽版：這裡用的是獨立的測試資料，怎麼改都不會影響正式版。
            <a className="btn sm" href="../">回正式版</a>
          </div>
        )}
        {!cloudConfigured && route.view !== "settings" && (
          <div className="banner">本機試用模式：資料只存在這台裝置。設定好 Firebase 後就會改成雲端同步。</div>
        )}
        <div className="content-row">
          <div className={"content" + (fullBleed ? " bleed" : "")}><ErrorBoundary resetKey={location.hash}>{main}</ErrorBoundary>
          {inbox.autoNote && (
            <div className="toast" role="status">
              <span>
                🤖 AI 自動更新了{" "}
                {inbox.autoNote.pages.map((p, i) => (
                  <span key={p.id}>
                    {i > 0 && "、"}
                    <a href={"#/p/" + p.id} onClick={() => (clearAutoNote(), setHistOpen(true))}>
                      「{p.title}」
                    </a>
                  </span>
                ))}
              </span>
              <button className="ibtn xs" title="關閉" onClick={clearAutoNote}>
                ✕
              </button>
            </div>
          )}</div>
          {page && (blOpen || histOpen || verOpen || (disOpen && page.type !== "folder" && !isGone(page))) && <PanelResizer />}
          {page && blOpen && <BacklinksPanel page={page} ctx={ctx} onClose={() => setBlOpen(false)} />}
          {page && histOpen && <HistoryPanel page={page} onClose={() => setHistOpen(false)} />}
          {page && disOpen && page.type !== "folder" && !isGone(page) && <DiscussPanel key={page.id} page={page} ctx={ctx} onClose={() => setDisOpen(false)} />}
          {page && verOpen && <VersionsPanel page={page} onClose={() => setVerOpen(false)} />}
        </div>
      </main>
      {searchOpen && <SearchDialog ctx={ctx} onClose={() => setSearchOpen(false)} />}
    </div>
  );
}

function breadcrumb(page, byId) {
  const out = [];
  for (let q = page, i = 0; q && i < 50; q = byId[q.parentId], i++) out.unshift(q);
  return out;
}

function InboxRow({ route }) {
  const inbox = useInbox();
  const n = inbox.items.length;
  return (
    <a className={"srow" + (route.view === "inbox" ? " on" : "")} href="#/inbox">
      <Icon name="inbox" /> AI 建議
      {n > 0 && <span className="count-badge">{n}</span>}
    </a>
  );
}

/* ---------------- 頁面的右鍵選單 ---------------- */
async function copyPage(page, ctx) {
  try {
    await duplicatePage(page, { kids: ctx.kids, title: titleOf(page) + "（副本）" });
  } catch (e) {
    alert(e.message || String(e));
  }
}
const Row = ({ icon, onClick, children, danger }) => (
  <button className={"mrow ctx-row" + (danger ? " danger" : "")} role="menuitem" onClick={onClick}>
    <Icon name={icon} />
    <span>{children}</span>
  </button>
);
function PageContextMenu({ menu, ctx, route, onClose }) {
  const { page, x, y } = menu;
  const [mode, setMode] = useState("menu");
  const [title, setTitle] = useState(page.title || "");
  const [pos, setPos] = useState({ left: x, top: y });
  const ref = useRef(null);
  const { updatePage, createPage } = ctx;
  // 超出畫面就往內收
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setPos({ left: Math.max(8, Math.min(x, window.innerWidth - el.offsetWidth - 8)), top: Math.max(8, Math.min(y, window.innerHeight - el.offsetHeight - 8)) });
    if (mode === "menu") el.querySelector("button")?.focus({ preventScroll: true });
  }, [x, y, mode]);
  const act = (f) => () => (onClose(), f());
  const trash = () => {
    if (page.type === "folder" && ctx.kids(page.id).length) return setMode("trash");
    // 正在看的就是這一頁（或它底下的頁面）才跳走
    let here = false;
    for (let q = ctx.byId[route.id], i = 0; q && i < 50; q = ctx.byId[q.parentId], i++) if (q.id === page.id) here = true;
    updatePage(page.id, { trashed: true, trashedAt: now() });
    onClose();
    if (here) go(page.parentId ? "p/" + page.parentId : "");
  };
  const rename = () => {
    const t = title.trim();
    if (t !== (page.title || "")) updatePage(page.id, { title: t });
    onClose();
  };
  const key = (e) => {
    if (e.key === "Escape") return e.preventDefault(), onClose();
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const bs = [...ref.current.querySelectorAll("button")];
    const i = bs.indexOf(document.activeElement);
    bs[(i + (e.key === "ArrowDown" ? 1 : -1) + bs.length) % bs.length]?.focus();
  };
  if (mode === "move") return createPortal(<MoveDialog page={page} ctx={ctx} onClose={onClose} />, document.body);
  if (mode === "trash") return createPortal(<FolderTrashDialog page={page} ctx={ctx} stay={route.id !== page.id} onClose={onClose} />, document.body);
  return createPortal(
    <>
      <div className="pop-scrim ctx-scrim" onPointerDown={() => (mode === "rename" ? rename() : onClose())} onContextMenu={(e) => (e.preventDefault(), onClose())} />
      {mode === "rename" ? (
        <div ref={ref} className="pop ctx-menu ctx-rename" style={pos}>
          <input
            className="field"
            autoFocus
            aria-label="頁面名稱"
            placeholder="未命名"
            value={title}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") rename();
              if (e.key === "Escape") onClose();
            }}
          />
        </div>
      ) : (
        <div ref={ref} className="pop ctx-menu" role="menu" style={pos} onKeyDown={key} onContextMenu={(e) => e.preventDefault()}>
          <Row icon={page.favorite ? "star-on" : "star"} onClick={act(() => updatePage(page.id, { favorite: !page.favorite }))}>
            {page.favorite ? "取消收藏" : "加入收藏"}
          </Row>
          <hr />
          <Row icon="mind" onClick={act(() => createPage({ parentId: page.id, type: "mindmap" }))}>
            新增子心智圖
          </Row>
          <Row icon="board" onClick={act(() => createPage({ parentId: page.id, type: "board" }))}>
            新增子白板
          </Row>
          <hr />
          <Row icon="copy" onClick={act(() => copyPage(page, ctx))}>
            建立複本
          </Row>
          <Row icon="edit" onClick={() => setMode("rename")}>
            重新命名
          </Row>
          <Row icon="move" onClick={() => setMode("move")}>
            移動到…
          </Row>
          <Row icon="trash" danger onClick={trash}>
            移到垃圾桶
          </Row>
        </div>
      )}
    </>,
    document.body,
  );
}

/* ---------------- 側邊欄 ---------------- */
function Sidebar({ ctx, route, sync, onSearch, onClose }) {
  const { kids, pages, createPage, isGone } = ctx;
  const favs = pages.filter((p) => p.favorite && !isGone(p)).sort((a, b) => titleOf(a).localeCompare(titleOf(b)));
  const roots = kids(null);
  const [menu, setMenu] = useState(null); // { page, x, y }
  const onMenu = (e, page) => {
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    // 鍵盤的選單鍵沒有滑鼠位置，改放在那一列下面
    setMenu({ page, x: e.clientX || r.left + 24, y: e.clientY || r.bottom });
  };
  return (
    <aside className="side">
      {menu && <PageContextMenu key={menu.page.id + menu.x + menu.y} menu={menu} ctx={ctx} route={route} onClose={() => setMenu(null)} />}
      <div className="side-head">
        <div className="brand">筆記{CHANNEL === "preview" && <span className="tag-preview">預覽</span>}</div>
        <button className="ibtn" title="關閉側邊欄" onClick={onClose}>
          <Icon name="left" />
        </button>
      </div>
      <div className="side-actions">
        <button className="srow" onClick={onSearch}>
          <Icon name="search" /> 搜尋 <kbd>Ctrl K</kbd>
        </button>
        <a className={"srow" + (route.view === "home" ? " on" : "")} href="#/">
          <Icon name="home" /> 首頁
        </a>
        <a className={"srow" + (route.view === "graph" ? " on" : "")} href="#/graph">
          <Icon name="graph" /> 關聯圖
        </a>
        <InboxRow route={route} />
      </div>
      <div className="side-scroll">
        {favs.length > 0 && (
          <>
            <div className="sec">收藏</div>
            {favs.map((p) => (
              <a key={p.id} className={"srow" + (route.id === p.id ? " on" : "") + (menu?.page.id === p.id ? " ctx" : "")} href={"#/p/" + p.id} onContextMenu={(e) => onMenu(e, p)}>
                <span className="pi">{iconOf(p)}</span>
                <span className="pt">{titleOf(p)}</span>
              </a>
            ))}
          </>
        )}
        <div className="sec">
          頁面
          <span className="sec-actions">
            <button className="ibtn xs" title="新增資料夾" onClick={() => createPage({ type: "folder" })}>
              <Icon name="folder" />
            </button>
            <button className="ibtn xs" title="新增心智圖" onClick={() => createPage({ type: "mindmap" })}>
              <Icon name="mind" />
            </button>
            <button className="ibtn xs" title="新增白板" onClick={() => createPage({ type: "board" })}>
              <Icon name="board" />
            </button>
            <button className="ibtn xs" title="新增頁面" onClick={() => createPage()}>
              <Icon name="plus" />
            </button>
          </span>
        </div>
        <Tree parentId={null} depth={0} ctx={ctx} route={route} onMenu={onMenu} menuId={menu?.page.id} />
        {roots.length === 0 && <div className="side-empty">還沒有頁面，按上面的 ＋ 新增</div>}
      </div>
      <div className="side-foot">
        <a className={"srow" + (route.view === "trash" ? " on" : "")} href="#/trash">
          <Icon name="trash" /> 垃圾桶
        </a>
        <a className={"srow" + (route.view === "settings" ? " on" : "")} href="#/settings">
          <Icon name="gear" /> 設定
        </a>
        <button className="srow new" onClick={() => createPage()}>
          <Icon name="plus" /> 新頁面
        </button>
      </div>
    </aside>
  );
}

let dragId = null;
function Tree({ parentId, depth, ctx, route, onMenu, menuId }) {
  const { kids, expandedSet, setExpanded, createPage, updatePage, byId } = ctx;
  const [drop, setDrop] = useState(null); // {id, pos}
  const list = kids(parentId);

  const isAncestor = (aId, bId) => {
    for (let q = byId[bId], i = 0; q && i < 50; q = byId[q.parentId], i++) if (q.id === aId) return true;
    return false;
  };
  const onDrop = (target, pos) => {
    const id = dragId;
    dragId = null;
    setDrop(null);
    if (!id || id === target.id || isAncestor(id, target.id)) return;
    if (pos === "in") {
      const sib = kids(target.id);
      updatePage(id, { parentId: target.id, order: (sib.at(-1)?.order ?? 0) + 1 });
      setExpanded(target.id, true);
    } else {
      const sib = kids(target.parentId || null).filter((p) => p.id !== id);
      const i = sib.findIndex((p) => p.id === target.id);
      const before = pos === "before" ? sib[i - 1] : sib[i];
      const after = pos === "before" ? sib[i] : sib[i + 1];
      const lo = before?.order ?? (after?.order ?? 1) - 1;
      const hi = after?.order ?? lo + 2;
      updatePage(id, { parentId: target.parentId || null, order: (lo + hi) / 2 });
    }
  };

  return list.map((p) => {
    const open = expandedSet.has(p.id);
    const hasKids = kids(p.id).length > 0;
    const d = drop?.id === p.id ? drop.pos : null;
    return (
      <div key={p.id}>
        <div
          className={"trow" + (route.id === p.id ? " on" : "") + (menuId === p.id ? " ctx" : "") + (d ? " drop-" + d : "")}
          onContextMenu={(e) => onMenu(e, p)}
          style={{ paddingLeft: 6 + depth * 14 }}
          draggable
          onDragStart={(e) => {
            dragId = p.id;
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", p.id);
          }}
          onDragOver={(e) => {
            if (!dragId) return;
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            const y = (e.clientY - r.top) / r.height;
            setDrop({ id: p.id, pos: y < 0.28 ? "before" : y > 0.72 ? "after" : "in" });
          }}
          onDragLeave={() => setDrop((v) => (v?.id === p.id ? null : v))}
          onDrop={(e) => {
            e.preventDefault();
            onDrop(p, d || "in");
          }}
        >
          <button className={"tog" + (open ? " open" : "")} onClick={() => setExpanded(p.id, !open)} aria-label="展開">
            {hasKids ? <Icon name="chev" /> : <span className="dot" />}
          </button>
          <a className="tlink" href={"#/p/" + p.id}>
            <span className="pi">{iconOf(p)}</span>
            <span className="pt">{titleOf(p)}</span>
            {(p.aiSync || (p.aiAuto && autoScope(p)?.id === p.id)) && (
              <span className="ai-tag" title={p.aiAuto && autoScope(p) ? "同步給 AI，而且 AI 可以自動更新" : "同步給 AI"}>
                {p.aiAuto && autoScope(p) ? "AI 自動" : "AI"}
              </span>
            )}
          </a>
          <button className="ibtn xs hov" title="新增子頁面" onClick={() => createPage({ parentId: p.id })}>
            <Icon name="plus" />
          </button>
        </div>
        {open && <Tree parentId={p.id} depth={depth + 1} ctx={ctx} route={route} onMenu={onMenu} menuId={menuId} />}
      </div>
    );
  });
}

/* ---------------- 頁面 ---------------- */
// 兩台裝置同時改到同一處時的提示
function ConflictBanner({ page, ctx }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    setShow(false);
    const on = (e) => e.detail === page.id && setShow(true);
    window.addEventListener("page-conflict", on);
    return () => window.removeEventListener("page-conflict", on);
  }, [page.id]);
  if (!show) return null;
  return (
    <div className="conflict-banner" role="status">
      <span>另一台裝置也改了這一頁。不同的地方已經合併；同一處兩邊都改的，畫面保留這台的內容，另一台的版本已存到版本紀錄。</span>
      <button className="btn sm" onClick={() => (ctx.setVerOpen(true), setShow(false))}>
        看版本紀錄
      </button>
      <button className="ibtn xs" title="關閉" onClick={() => setShow(false)}>
        ✕
      </button>
    </div>
  );
}

function PageView({ page, ctx }) {
  if (page.type === "folder") return <FolderView page={page} ctx={ctx} />;
  return <PageViewInner page={page} ctx={ctx} />;
}

/* ---------------- 資料夾 ---------------- */
const TYPE_NAME = { doc: "文件", board: "白板", mindmap: "心智圖", folder: "資料夾" };
const whenStr = (t) => {
  if (!t) return "";
  const d = new Date(t);
  const diff = Date.now() - t;
  if (diff < 60_000) return "剛剛";
  if (diff < 3600_000) return Math.floor(diff / 60_000) + " 分鐘前";
  if (diff < 86400_000 && d.getDate() === new Date().getDate()) return d.toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleString("zh-TW", { year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
};
function FolderView({ page, ctx }) {
  const sub = ctx.kids(page.id);
  const lastOf = (p) => Math.max(p.updatedAt || p.createdAt || 0, ...(p.type === "folder" ? ctx.kids(p.id).map((c) => c.updatedAt || 0) : []));
  return (
    <div className="page folder-page">
      <div className="page-head">
        <IconPicker page={page} ctx={ctx} />
        <TitleInput page={page} ctx={ctx} />
      </div>
      <p className="muted sm folder-note">
        📁 資料夾：沒有內文，只放底下的頁面。
        {page.prevType && "（轉成資料夾前的內文還保留著，從右上角「⋯」轉回頁面就會恢復。）"}
      </p>
      {sub.length === 0 ? (
        <p className="muted folder-empty">這個資料夾還是空的。</p>
      ) : (
        <div className="folder-list">
          {sub.map((p) => {
            const n = p.type === "folder" ? ctx.kids(p.id).length : 0;
            return (
              <a key={p.id} className="folder-row" href={"#/p/" + p.id}>
                <span className="pi">{iconOf(p)}</span>
                <span className="fr-title">{titleOf(p)}</span>
                <span className="fr-type">{p.type === "folder" ? `資料夾・${n} 頁` : TYPE_NAME[p.type || "doc"]}</span>
                <span className="fr-time">{whenStr(lastOf(p))}</span>
              </a>
            );
          })}
        </div>
      )}
      <div className="sub-add">
        <button className="btn ghost sm" onClick={() => ctx.createPage({ parentId: page.id })}>
          ＋ 頁面
        </button>
        <button className="btn ghost sm" onClick={() => ctx.createPage({ parentId: page.id, type: "board" })}>
          ＋ 白板
        </button>
        <button className="btn ghost sm" onClick={() => ctx.createPage({ parentId: page.id, type: "mindmap" })}>
          ＋ 心智圖
        </button>
        <button className="btn ghost sm" onClick={() => ctx.createPage({ parentId: page.id, type: "folder" })}>
          ＋ 資料夾
        </button>
      </div>
    </div>
  );
}

// 頁面 ↔ 資料夾：底下的頁面、ID、同步設定都不動；原本的內文不刪，只是先藏起來
async function hasContent(page) {
  const d = await store.getContent(page.id).catch(() => null);
  if (!d?.body) return false;
  try {
    const v = JSON.parse(d.body);
    if (page.type === "board") return (v.elements || []).some((e) => !e.isDeleted);
    if (page.type === "mindmap") {
      const texts = [];
      const walk = (n) => (n.children || []).forEach((c) => (texts.push(c.text || ""), walk(c)));
      walk(v.root || {});
      return !(texts.length === 3 && texts.every((t, i) => t === `想法 ${i + 1}`)) && texts.some((t) => t.trim());
    }
    return linesOf(page, d, {}).some((l) => String(l).trim());
  } catch {
    return true;
  }
}
async function toFolder(page, ctx) {
  if (await hasContent(page)) {
    const what = TYPE_NAME[page.type || "doc"];
    if (
      !confirm(
        `「${titleOf(page)}」這個${what}裡面有內容。\n\n轉成資料夾後，這些內容會先藏起來（不會刪除），畫面上只會列出底下的頁面；之後從「⋯」選「轉回${what}」就會恢復。\n\n要轉成資料夾嗎？`,
      )
    )
      return;
  }
  ctx.updatePage(page.id, { type: "folder", prevType: page.type || "doc", prevLinks: page.links || [], links: [], fullWidth: false });
}
function toPage(page, ctx) {
  const type = page.prevType || "doc";
  ctx.updatePage(page.id, { type, prevType: null, links: page.prevLinks || [], prevLinks: null, fullWidth: type !== "doc" });
}

// 刪資料夾：問要連底下的頁面一起刪，還是把頁面移出來
function FolderTrashDialog({ page, ctx, onClose, stay = false }) {
  const sub = ctx.kids(page.id);
  const parent = page.parentId ? ctx.byId[page.parentId] : null;
  const trashFolder = () => {
    ctx.updatePage(page.id, { trashed: true, trashedAt: now() });
    if (!stay) go(page.parentId ? "p/" + page.parentId : "");
  };
  const moveOut = () => {
    // 移出來的頁面維持原本的同步設定（原本是跟著資料夾同步的，改成自己打開）
    const sibs = ctx.kids(page.parentId || null);
    const base = page.order ?? (sibs.at(-1)?.order || 0);
    sub.forEach((c, i) => {
      const patch = { parentId: page.parentId || null, order: base + (i + 1) / (sub.length + 1) };
      if (page.aiSync && !c.aiExclude) patch.aiSync = true;
      if (page.aiAuto && !c.aiExclude) patch.aiAuto = true;
      ctx.updatePage(c.id, patch);
    });
    trashFolder();
  };
  return (
    <div className="modal-scrim" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">刪除資料夾「{titleOf(page)}」</div>
        <p style={{ padding: "0 10px", margin: "4px 0 12px" }}>底下還有 {sub.length} 個頁面，要怎麼處理？</p>
        <div className="folder-del">
          <button className="btn" onClick={() => (moveOut(), onClose())}>
            只刪資料夾，把頁面移出來
            <span className="muted sm">頁面會移到{parent ? `「${titleOf(parent)}」` : "最上層"}，同步給 AI 的設定不變</span>
          </button>
          <button className="btn danger" onClick={() => (trashFolder(), onClose())}>
            連同底下的頁面一起移到垃圾桶
            <span className="muted sm">之後可以從垃圾桶整個還原</span>
          </button>
        </div>
        <div className="row-end" style={{ padding: "0 8px 6px" }}>
          <button className="btn sm ghost" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

function PageViewInner({ page, ctx }) {
  const { updatePage, kids, touch, theme, pages, isGone } = ctx;
  // 正在審閱 AI 建議：用審閱畫面取代編輯器
  const inbox = useInbox();
  const rv = inbox.review?.pageId === page.id ? inbox.review : null;
  const rvItem = rv && inbox.items.find((x) => x.key === rv.key);
  useEffect(() => {
    if (rv && !rvItem) endReview();
  }, [rv, rvItem]);
  // 這一頁有等著審閱的 AI 建議
  const waiting = inbox.items.filter((it) => ["edit", "append", "replace"].includes(it.action) && (it.targetId || resolvePage(it.target)?.id) === page.id);
  const [rvErr, setRvErr] = useState("");
  const reviewFirst = async () => {
    setRvErr("");
    window.dispatchEvent(new Event("flush-now"));
    try {
      await startReview(waiting[0], page.id);
    } catch (e) {
      setRvErr(e.message || String(e));
    }
  };
  const sub = kids(page.id);
  const backlinks = pages.filter((p) => p.id !== page.id && (p.links || []).includes(page.id) && !isGone(p));
  const onTextChange = () => touchPage(page.id);
  const history = usePageHistory(page.id);

  if (page.type === "mindmap") {
    return (
      <div className="board-page">
        <div className="board-title">
          <IconPicker page={page} ctx={ctx} small />
          <TitleInput page={page} ctx={ctx} small />
        </div>
        {!rv && (waiting.length > 0 || history.length > 0) && (
          <div className="mm-chips">
            {waiting.length > 0 && (
              <button className="bl-chip rv-chip-btn" onClick={reviewFirst} title="在心智圖上一處一處接受或拒絕">
                🤖 {waiting.length} 筆 AI 建議待審閱
              </button>
            )}
            {history.length > 0 && (
              <button className={"bl-chip" + (ctx.histOpen ? " on" : "")} onClick={() => ctx.setHistOpen(!ctx.histOpen)} title="這一頁的 AI 修改紀錄">
                🤖 AI 修改 {history.length} 次
              </button>
            )}
          </div>
        )}
        {rvErr && <p className="err-text mm-rverr">{rvErr}</p>}
        <Suspense fallback={<div className="loading">載入心智圖中…</div>}>
          {rv && rvItem ? <MapReview page={page} item={rvItem} review={rv} /> : <MindMap page={page} theme={theme} />}
        </Suspense>
        <ConflictBanner page={page} ctx={ctx} />
      </div>
    );
  }

  if (page.type === "board") {
    return (
      <div className="board-page">
        <div className="board-title">
          <IconPicker page={page} ctx={ctx} small />
          <TitleInput page={page} ctx={ctx} small />
        </div>
        <Suspense fallback={<div className="loading">載入白板中…</div>}>
          <Board pageId={page.id} theme={theme} />
        </Suspense>
        <ConflictBanner page={page} ctx={ctx} />
      </div>
    );
  }

  return (
    <div className={"page" + (page.fullWidth ? " full" : "") + (page.small ? " small" : "")}>
      <div className="page-head">
        <IconPicker page={page} ctx={ctx} />
        <TitleInput page={page} ctx={ctx} />
      </div>
      <ConflictBanner page={page} ctx={ctx} />
      {rv && rvItem ? (
        <Suspense fallback={<div className="loading">載入中…</div>}>
          <ReviewView page={page} item={rvItem} review={rv} />
        </Suspense>
      ) : (
        <Editor pageId={page.id} theme={theme} onTextChange={onTextChange} />
      )}
      {rvErr && <p className="err-text">{rvErr}</p>}
      <div className="page-chips">
        {!rv && waiting.length > 0 && (
          <button className="bl-chip rv-chip-btn" onClick={reviewFirst} title="在這一頁上一處一處接受或拒絕">
            🤖 {waiting.length} 筆 AI 建議待審閱
          </button>
        )}
        {history.length > 0 && (
          <button className={"bl-chip" + (ctx.histOpen ? " on" : "")} onClick={() => ctx.setHistOpen(!ctx.histOpen)} title="這一頁的 AI 修改紀錄">
            🤖 AI 修改 {history.length} 次
          </button>
        )}
        <button className={"bl-chip" + (ctx.blOpen ? " on" : "")} onClick={() => ctx.setBlOpen(!ctx.blOpen)} title="顯示反向連結">
          {backlinks.length} 個反向連結
        </button>
      </div>
      <div className="subpages">
        {sub.length > 0 && <div className="sub-label">子頁面</div>}
        {sub.map((p) => (
          <a key={p.id} className="subrow" href={"#/p/" + p.id}>
            <span className="pi">{iconOf(p)}</span> {titleOf(p)}
          </a>
        ))}
        <div className="sub-add">
          <button className="btn ghost sm" onClick={() => ctx.createPage({ parentId: page.id })}>
            ＋ 子頁面
          </button>
          <button className="btn ghost sm" onClick={() => ctx.createPage({ parentId: page.id, type: "board" })}>
            ＋ 子白板
          </button>
        </div>
      </div>
    </div>
  );
}

function TitleInput({ page, ctx, small }) {
  const [v, setV] = useState(page.title || "");
  const ref = useRef(null);
  const editing = useRef(false);
  const t = useRef(null);
  useEffect(() => {
    if (!editing.current) setV(page.title || "");
  }, [page.title]);
  useEffect(() => {
    if (!page.title && ref.current && now() - (page.createdAt || 0) < 5000) ref.current.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (el && !small) {
      el.style.height = "auto";
      el.style.height = el.scrollHeight + "px";
    }
  }, [v, small]);
  const commit = (val) => {
    clearTimeout(t.current);
    if (val !== (page.title || "")) ctx.updatePage(page.id, { title: val });
  };
  const props = {
    ref,
    className: small ? "title-sm" : "title",
    value: v,
    placeholder: page.type === "board" ? "未命名白板" : page.type === "mindmap" ? "未命名心智圖（也就是中心主題）" : page.type === "folder" ? "未命名資料夾" : "未命名",
    onFocus: () => (editing.current = true),
    onBlur: () => {
      editing.current = false;
      commit(v);
    },
    onChange: (e) => {
      const val = e.target.value.replace(/\n/g, "");
      setV(val);
      clearTimeout(t.current);
      t.current = setTimeout(() => commit(val), 600);
    },
    onKeyDown: (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit(v);
        if (small) e.currentTarget.blur();
        else document.querySelector(".bn-editor")?.focus();
      }
    },
  };
  return small ? <input {...props} /> : <textarea rows={1} {...props} />;
}

function IconPicker({ page, ctx, small }) {
  const [open, setOpen] = useState(false);
  const pick = (icon) => {
    ctx.updatePage(page.id, { icon });
    setOpen(false);
  };
  return (
    <div className="iconpick">
      {small || page.icon ? (
        <button className={small ? "picon sm" : "picon"} onClick={() => setOpen((v) => !v)} title="更換圖示">
          {iconOf(page)}
        </button>
      ) : (
        <button className="add-icon" onClick={() => setOpen((v) => !v)}>
          ☺ 新增圖示
        </button>
      )}
      {open && (
        <>
          <div className="pop-scrim" onClick={() => setOpen(false)} />
          <div className="pop emoji">
            {EMOJIS.map((e) => (
              <button key={e} onClick={() => pick(e)}>
                {e}
              </button>
            ))}
            <button className="wide" onClick={() => pick("")}>
              移除圖示
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function PageMenu({ page, ctx }) {
  const [open, setOpen] = useState(false);
  const [moving, setMoving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [trashing, setTrashing] = useState(false);
  const { updatePage, createPage } = ctx;
  const close = () => setOpen(false);
  const isFolder = page.type === "folder";
  return (
    <div className="menuwrap">
      <button className={"ibtn" + (page.favorite ? " fav" : "")} title={page.favorite ? "取消收藏" : "收藏"} onClick={() => updatePage(page.id, { favorite: !page.favorite })}>
        <Icon name={page.favorite ? "star-on" : "star"} />
      </button>
      <button className="ibtn" title="更多" onClick={() => setOpen((v) => !v)}>
        <Icon name="more" />
      </button>
      {open && (
        <>
          <div className="pop-scrim" onClick={close} />
          <div className="pop menu">
            {(page.type || "doc") === "doc" && (
              <>
                <label className="mrow">
                  <span>全寬版面</span>
                  <Toggle on={!!page.fullWidth} onChange={(v) => updatePage(page.id, { fullWidth: v })} />
                </label>
                <label className="mrow">
                  <span>小字</span>
                  <Toggle on={!!page.small} onChange={(v) => updatePage(page.id, { small: v })} />
                </label>
                <hr />
              </>
            )}
            <button className="mrow" onClick={() => (close(), createPage({ parentId: page.id }))}>
              新增子頁面
            </button>
            <button className="mrow" onClick={() => (close(), createPage({ parentId: page.id, type: "board" }))}>
              新增子白板
            </button>
            <button className="mrow" onClick={() => (close(), createPage({ parentId: page.id, type: "mindmap" }))}>
              新增子心智圖
            </button>
            <button className="mrow" onClick={() => (close(), createPage({ parentId: page.id, type: "folder" }))}>
              新增子資料夾
            </button>
            <button className="mrow" onClick={() => (close(), copyPage(page, ctx))}>
              建立複本
            </button>
            <button className="mrow" onClick={() => (close(), setMoving(true))}>
              移動到…
            </button>
            <button className="mrow" onClick={() => (close(), setExporting(true))}>
              複製給 AI…
            </button>
            {!isFolder && (
              <>
                <button className="mrow" onClick={() => (close(), ctx.setVerOpen(true))}>
                  版本紀錄
                </button>
                <button className="mrow" onClick={() => (close(), ctx.setHistOpen(true))}>
                  AI 修改紀錄
                </button>
              </>
            )}
            <button className="mrow" onClick={() => (close(), isFolder ? toPage(page, ctx) : toFolder(page, ctx))}>
              {isFolder ? `轉回${TYPE_NAME[page.prevType || "doc"]}` : "轉成資料夾"}
            </button>
            <AiSyncRow page={page} ctx={ctx} />
            <AiAutoRow page={page} ctx={ctx} />
            <hr />
            <button
              className="mrow danger"
              onClick={() => {
                close();
                if (isFolder && ctx.kids(page.id).length) return setTrashing(true);
                updatePage(page.id, { trashed: true, trashedAt: now() });
                go(page.parentId ? "p/" + page.parentId : "");
              }}
            >
              移到垃圾桶
            </button>
            <div className="mmeta">最後編輯：{new Date(page.updatedAt || page.createdAt).toLocaleString("zh-TW")}</div>
          </div>
        </>
      )}
      {moving && <MoveDialog page={page} ctx={ctx} onClose={() => setMoving(false)} />}
      {exporting && <AiExportDialog page={page} ctx={ctx} onClose={() => setExporting(false)} />}
      {trashing && <FolderTrashDialog page={page} ctx={ctx} onClose={() => setTrashing(false)} />}
    </div>
  );
}

// 把這一頁（和子頁面）整理成 Markdown，貼給 Claude、Codex 等 AI
function AiExportDialog({ page, ctx, onClose }) {
  const [withChildren, setWithChildren] = useState(true);
  const [withLinked, setWithLinked] = useState(false);
  const [md, setMd] = useState("");
  const [msg, setMsg] = useState("");
  const hasKids = ctx.kids(page.id).length > 0;
  const hasLinks = (page.links || []).length > 0;
  useEffect(() => {
    let alive = true;
    setMd("");
    pageToMarkdown(page, { byId: ctx.byId, kids: ctx.kids, withChildren, withLinked }).then((t) => alive && setMd(t));
    return () => {
      alive = false;
    };
  }, [page.id, withChildren, withLinked]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(md);
      setMsg("已複製，可以直接貼給 Claude 或 Codex。");
    } catch {
      setMsg("瀏覽器不允許自動複製，請在下方文字框全選後手動複製。");
    }
  };
  const [zipping, setZipping] = useState(false);
  const downloadZip = async () => {
    setZipping(true);
    setMsg("打包中…（白板會轉成圖片，可能要幾秒）");
    try {
      const { blob, name, images } = await pageToZip(page, { byId: ctx.byId, kids: ctx.kids, withChildren, withLinked });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      setMsg(`已下載（含 ${images} 張圖片）。解壓縮後：給 Claude 就把 .md 和圖片一起拖進對話；給 Codex 就把整個資料夾放進專案的 docs/。`);
    } catch (e) {
      setMsg("打包失敗：" + e.message);
    } finally {
      setZipping(false);
    }
  };
  const download = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([md], { type: "text/markdown;charset=utf-8" }));
    a.download = (titleOf(page).replace(/[\\/:*?"<>|]/g, "_") || "筆記") + ".md";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    setMsg("已下載。給 Codex 用的話，可以放進專案資料夾（例如 docs/），它每次都會讀到。");
  };
  return (
    <Modal onClose={onClose} title={`把「${titleOf(page)}」複製給 AI`}>
      <div className="ai-opts">
        {hasKids && (
          <label className="ck">
            <input type="checkbox" checked={withChildren} onChange={(e) => setWithChildren(e.target.checked)} />
            包含子頁面
          </label>
        )}
        {hasLinks && (
          <label className="ck">
            <input type="checkbox" checked={withLinked} onChange={(e) => setWithLinked(e.target.checked)} />
            附上這頁連到的頁面
          </label>
        )}
        <span className="muted sm">{md ? `${md.length.toLocaleString()} 字元` : "整理中…"}</span>
      </div>
      <textarea className="ai-md" readOnly value={md} onFocus={(e) => e.target.select()} />
      <div className="row">
        <button className="btn primary" disabled={!md} onClick={copy}>
          複製
        </button>
        <button className="btn" disabled={!md} onClick={download}>
          下載 .md
        </button>
        <button className="btn" disabled={!md || zipping} onClick={downloadZip} title="文字＋筆記裡的圖片＋白板截圖，打包成一個壓縮檔">
          下載（含圖片）
        </button>
      </div>
      {msg && <p className="ok sm">{msg}</p>}
      <p className="muted sm">只會交出你選的這幾頁，AI 讀不到其他筆記。白板會轉成流程圖文字；要附上圖片和白板截圖，請用「下載（含圖片）」。</p>
    </Modal>
  );
}

function AiSyncRow({ page, ctx }) {
  const anc = ai.syncedAncestor(page, ctx.byId);
  if (anc)
    return (
      <label className="mrow" title={`這一頁包含在「${titleOf(anc)}」的同步裡；關掉就不會給 AI 看到（連同它的子頁面）`}>
        <span>
          同步給 AI <span className="muted sm">（跟著「{titleOf(anc)}」）</span>
        </span>
        <Toggle on={!page.aiExclude} onChange={(v) => ctx.updatePage(page.id, v ? { aiExclude: false } : { aiExclude: true, aiAuto: false })} />
      </label>
    );
  return (
    <label className="mrow" title="自動整理這一頁和子頁面，放進你私人的 GitHub AI 資料夾，讓 Claude、Codex 直接讀">
      <span>
        同步給 AI
        {!ai.isConfigured() && <span className="muted sm">（要先到設定填鑰匙）</span>}
      </span>
      <Toggle on={!!page.aiSync} onChange={(v) => ctx.updatePage(page.id, v ? { aiSync: true } : { aiSync: false, aiAuto: false })} />
    </label>
  );
}

// 讓 AI 自動更新：AI 對這一頁（和子頁面）的新增、補充、修改直接套用，不用按匯入
function AiAutoRow({ page, ctx }) {
  const scope = autoScope(page);
  if (scope && scope.id !== page.id)
    return (
      <label className="mrow" title={`跟著「${titleOf(scope)}」：AI 對這一頁的新增、補充、修改會自動套用`}>
        <span>
          讓 AI 自動更新 <span className="muted sm">（跟著「{titleOf(scope)}」）</span>
        </span>
        <Toggle on={true} onChange={() => alert(`要關掉的話，請到「${titleOf(scope)}」的選單關閉。`)} />
      </label>
    );
  const turn = (v) => {
    if (
      v &&
      !confirm(
        "打開後，AI 對這一頁和底下子頁面提出的「新增頁面、加在後面、只改某幾段」會自動套用，不用你按匯入。\n\n" +
          "・整頁改寫、找不到原文的修改，還是會等你確認\n" +
          "・你正開著這一頁時先不動，等你離開再套用\n" +
          "・每次自動修改都記在「AI 建議 → 最近處理」，可以復原\n\n要打開嗎？",
      )
    )
      return;
    if (!v) return ctx.updatePage(page.id, { aiAuto: false });
    // AI 要看得到才能改：一起打開「同步給 AI」
    const patch = { aiAuto: true };
    if (page.aiExclude) patch.aiExclude = false;
    if (!ai.syncedAncestor(page, ctx.byId)) patch.aiSync = true;
    ctx.updatePage(page.id, patch);
  };
  const on = !!page.aiAuto && !!scope;
  return (
    <label className="mrow" title="AI 的新增、補充、修改直接套用，不用你按匯入（整頁改寫除外）">
      <span>
        讓 AI 自動更新
        {!on && !isSynced(page) && <span className="muted sm">（會一起打開同步給 AI）</span>}
      </span>
      <Toggle on={on} onChange={turn} />
    </label>
  );
}

function MoveDialog({ page, ctx, onClose }) {
  const { pages, byId, isGone, kids, updatePage } = ctx;
  const [q, setQ] = useState("");
  const isDesc = (id) => {
    for (let x = byId[id], i = 0; x && i < 50; x = byId[x.parentId], i++) if (x.id === page.id) return true;
    return false;
  };
  const targets = pages
    .filter((p) => ["doc", "folder"].includes(p.type || "doc") && !isGone(p) && !isDesc(p.id))
    .filter((p) => titleOf(p).toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => titleOf(a).localeCompare(titleOf(b)));
  const move = (parentId) => {
    const sib = kids(parentId);
    updatePage(page.id, { parentId, order: (sib.at(-1)?.order ?? 0) + 1 });
    if (parentId) ctx.setExpanded(parentId, true);
    onClose();
  };
  return (
    <Modal onClose={onClose} title={`把「${titleOf(page)}」移動到`}>
      <input className="field" autoFocus placeholder="搜尋頁面…" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="list">
        <button className="lrow" onClick={() => move(null)}>
          <span className="pi">🏠</span> 最上層
        </button>
        {targets.map((p) => (
          <button key={p.id} className="lrow" onClick={() => move(p.id)} disabled={p.id === page.parentId}>
            <span className="pi">{iconOf(p)}</span> {titleOf(p)}
          </button>
        ))}
      </div>
    </Modal>
  );
}

/* ---------------- 首頁 / 垃圾桶 / 設定 ---------------- */
function HomeView({ ctx }) {
  const { pages, isGone, createPage, byId } = ctx;
  const recent = pages
    .filter((p) => !isGone(p))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 12);
  const hour = new Date().getHours();
  const hi = hour < 5 ? "夜深了" : hour < 12 ? "早安" : hour < 18 ? "午安" : "晚安";
  return (
    <div className="page home">
      <h1 className="home-hi">{hi}</h1>
      <div className="quick">
        <button className="qcard" onClick={() => createPage()}>
          <span>📄</span>新頁面
        </button>
        <button className="qcard" onClick={() => createPage({ type: "board" })}>
          <span>🖼️</span>新白板
        </button>
        <button className="qcard" onClick={() => createPage({ type: "mindmap" })} title="發散思考用：Tab 長出子分支、Enter 長出同層">
          <span>🧠</span>心智圖
        </button>
        <button className="qcard" onClick={() => createPage({ blocks: planTemplate() })} title="預留目標、不做的事、已決定、待決定、變更紀錄等欄位">
          <span>📋</span>專案規劃
        </button>
        <button className="qcard" onClick={() => createPage({ type: "folder" })} title="只用來整理頁面，沒有內文">
          <span>📁</span>資料夾
        </button>
      </div>
      <h2 className="h2">最近編輯</h2>
      {recent.length === 0 && <p className="muted">還沒有任何頁面。</p>}
      <div className="recent">
        {recent.map((p) => (
          <a key={p.id} className="rcard" href={"#/p/" + p.id}>
            <span className="ri">{iconOf(p)}</span>
            <span className="rt">{titleOf(p)}</span>
            <span className="rm">
              {p.parentId && byId[p.parentId] ? titleOf(byId[p.parentId]) + " · " : ""}
              {timeAgo(p.updatedAt || p.createdAt)}
            </span>
          </a>
        ))}
      </div>
    </div>
  );
}

function timeAgo(t) {
  const s = (now() - t) / 1000;
  if (s < 60) return "剛剛";
  if (s < 3600) return Math.floor(s / 60) + " 分鐘前";
  if (s < 86400) return Math.floor(s / 3600) + " 小時前";
  if (s < 86400 * 7) return Math.floor(s / 86400) + " 天前";
  return new Date(t).toLocaleDateString("zh-TW");
}

function TrashView({ ctx }) {
  const { pages, byId, updatePage } = ctx;
  const trashed = pages.filter((p) => p.trashed).sort((a, b) => (b.trashedAt || 0) - (a.trashedAt || 0));
  const [sel, setSel] = useState(() => new Set());
  const [busy, setBusy] = useState("");
  const live = new Set(trashed.map((p) => p.id));
  const picked = [...sel].filter((id) => live.has(id));
  const allOn = trashed.length > 0 && picked.length === trashed.length;
  const toggle = (id) =>
    setSel((s) => {
      const n = new Set(s);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  const descendants = (id) => {
    const out = [];
    const walk = (pid) =>
      pages.filter((p) => p.parentId === pid).forEach((p) => {
        out.push(p.id);
        walk(p.id);
      });
    walk(id);
    return out;
  };
  const purge = async (list) => {
    if (!list.length) return;
    const ids = [...new Set(list.flatMap((p) => [p.id, ...descendants(p.id)]))];
    const extra = ids.length - list.length;
    const what = list.length === 1 ? `「${titleOf(list[0])}」` : `${list.length} 個頁面`;
    const aiNote = ai.isConfigured()
      ? "\n\n如果這些頁面曾經同步給 AI：下次同步時會從 AI 資料夾拿掉，但 GitHub 的修改歷史裡還找得到。要連歷史一起清掉，需要另外處理（可以請 Claude 幫忙）。"
      : "";
    if (!confirm(`永久刪除${what}${extra > 0 ? `（連同底下 ${extra} 個子頁面）` : ""}？\n\n頁面裡的圖片、版本紀錄、AI 修改紀錄也會一起刪掉，刪除後無法復原。${aiNote}`)) return;
    setBusy("刪除中…");
    const { purgePages } = await import("./purge.js");
    await purgePages(ids, (i, t) => setBusy(`刪除中…（${i}/${t}）`));
    setSel(new Set());
    setBusy("");
  };
  const restore = (list) => {
    for (const p of list) {
      const parentOk = !p.parentId || (byId[p.parentId] && !byId[p.parentId].trashed && !list.some((x) => x.id === p.parentId));
      updatePage(p.id, { trashed: false, ...(parentOk ? {} : { parentId: null }) });
    }
    setSel(new Set());
  };
  const pickedPages = trashed.filter((p) => sel.has(p.id));
  return (
    <div className="page">
      <h1 className="h1">垃圾桶</h1>
      <p className="muted">刪除的頁面會先放在這裡，可以還原。永久刪除後就救不回來了。</p>
      {trashed.length === 0 && <p className="muted">垃圾桶是空的。</p>}
      {trashed.length > 0 && (
        <div className="trash-bar">
          <label className="ck">
            <input type="checkbox" checked={allOn} onChange={() => setSel(allOn ? new Set() : new Set(trashed.map((p) => p.id)))} />
            全選
          </label>
          <span className="muted sm">{picked.length ? `已選 ${picked.length} 個` : ""}</span>
          <span className="grow" />
          <button className="btn sm" disabled={!picked.length} onClick={() => restore(pickedPages)}>
            還原選取
          </button>
          <button className="btn sm danger" disabled={!picked.length || !!busy} onClick={() => purge(pickedPages)}>
            永久刪除選取
          </button>
          <button className="btn sm danger" disabled={!!busy} onClick={() => purge(trashed)}>
            清空垃圾桶
          </button>
        </div>
      )}
      {busy && <p className="muted sm">{busy}</p>}
      <div className="list">
        {trashed.map((p) => (
          <div key={p.id} className={"lrow static" + (sel.has(p.id) ? " sel" : "")}>
            <input type="checkbox" checked={sel.has(p.id)} onChange={() => toggle(p.id)} aria-label={"選取 " + titleOf(p)} />
            <span className="pi">{iconOf(p)}</span>
            <span className="grow">{titleOf(p)}</span>
            <span className="muted sm">{timeAgo(p.trashedAt || p.updatedAt)}</span>
            <button className="btn sm" onClick={() => restore([p])}>
              還原
            </button>
            <button className="btn sm danger" onClick={() => purge([p])}>
              永久刪除
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function SettingsView({ tab, theme, ...props }) {
  return (
    <div className="settings-wrap">
      <GeneralSettings {...props} />
    </div>
  );
}

// 登出：可以選擇一起清掉這台裝置上的資料（在公司或別人的電腦上用過時）
function LogoutButton() {
  const [open, setOpen] = useState(false);
  const [clear, setClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = pendingWrites();
  const go = async () => {
    setBusy(true);
    try {
      window.dispatchEvent(new Event("flush-now"));
      await store.signOut({ clear });
    } finally {
      if (clear) location.reload();
      setBusy(false);
      setOpen(false);
    }
  };
  return (
    <>
      <button className="btn" onClick={() => (setClear(false), setOpen(true))}>
        登出
      </button>
      {open && (
        <div className="modal-scrim" onClick={() => !busy && setOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">登出</div>
            <div style={{ padding: "0 8px 8px" }}>
              <label className="ck" style={{ alignItems: "flex-start" }}>
                <input type="checkbox" checked={clear} disabled={pending > 0} onChange={(e) => setClear(e.target.checked)} style={{ marginTop: 4 }} />
                <span>
                  同時清除這台裝置上的資料
                  <span className="muted sm" style={{ display: "block" }}>
                    包括筆記的離線副本、GitHub 鑰匙和這台裝置的設定。在公司或別人的電腦上用過時建議勾選；你的筆記都還在雲端，下次登入會重新下載。
                  </span>
                </span>
              </label>
              {pending > 0 && (
                <p className="warn-text" style={{ marginTop: 8 }}>
                  還有 {pending} 筆修改沒有傳到雲端（可能沒有網路），現在清除會弄丟它們。請等同步完成再清除。
                </p>
              )}
            </div>
            <div className="row-end" style={{ padding: "0 8px 6px" }}>
              <button className="btn sm ghost" disabled={busy} onClick={() => setOpen(false)}>
                取消
              </button>
              <button className="btn sm primary" disabled={busy} onClick={go}>
                {busy ? "登出中…" : clear ? "清除並登出" : "登出"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function GeneralSettings({ ctx, themePref, setTheme, sync }) {
  const { pages, user } = ctx;
  const [msg, setMsg] = useState("");
  const [localData, setLocalData] = useState(null);
  const fileRef = useRef(null);

  useEffect(() => {
    if (cloudConfigured) readLocalData().then((d) => d && d.pages.length && setLocalData(d));
  }, []);

  const doExport = async () => {
    setMsg("匯出中…");
    try {
      const data = await exportAll(pages);
      const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `筆記備份-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      setMsg("已下載備份檔。");
    } catch (e) {
      setMsg("匯出失敗：" + e.message);
    }
  };
  const doImport = async (file) => {
    if (!file) return;
    if (!confirm("匯入會把備份裡的頁面加進來，同一頁會用備份的版本覆蓋。確定要匯入嗎？")) return;
    setMsg("匯入中…");
    try {
      await importAll(JSON.parse(await file.text()));
      setMsg("匯入完成。");
    } catch (e) {
      setMsg("匯入失敗：" + e.message);
    }
  };
  const migrate = async () => {
    setMsg("上傳中…");
    try {
      await importAll(localData);
      await clearLocalData();
      setLocalData(null);
      setMsg(`已把本機試用的 ${localData.pages.length} 個頁面上傳到雲端。`);
    } catch (e) {
      setMsg("上傳失敗：" + e.message);
    }
  };

  return (
    <div className="page settings-page">
      <section className="card">
        <h3>帳號與同步</h3>
        {cloudConfigured ? (
          <>
            <p>
              雲端模式 · 已登入 <b>{user.email}</b>
            </p>
            <p className="muted sm">資料存在你的 Firebase，只有這個帳號能讀寫。沒網路時也能編輯，連線後自動同步。</p>
            <p className="muted sm">
              同步狀態：{!sync.online ? "離線中（改動會在連線後上傳）" : sync.inflight ? `同步中（${sync.inflight}）` : "已同步"}
              {sync.error ? `；最近錯誤：${sync.error}` : ""}
            </p>
            <LogoutButton />
          </>
        ) : (
          <>
            <p>
              <b>本機試用模式</b>：資料只存在這台裝置的瀏覽器。
            </p>
            <p className="muted sm">
              設定好 Firebase 之後會改成雲端同步，到時可以在這裡把試用期間的資料一鍵上傳。清除瀏覽器資料會讓本機資料消失，重要內容請先匯出備份。
            </p>
          </>
        )}
        {localData && (
          <div className="banner">
            這台裝置上有 {localData.pages.length} 個本機試用時建立的頁面。
            <button className="btn sm primary" onClick={migrate}>
              上傳到雲端
            </button>
          </div>
        )}
      </section>

      {CHANNEL === "preview" && cloudConfigured && (
        <section className="card">
          <h3>預覽版測試資料</h3>
          <p className="muted sm">把正式版目前的筆記、白板複製一份到預覽版，方便用真實資料測試新功能。正式資料不會被修改。</p>
          <button
            className="btn"
            onClick={async () => {
              if (!confirm("用正式版的資料覆蓋預覽版的測試資料？")) return;
              setMsg("複製中…");
              try {
                const n = await store.copyFromMain((k) => setMsg(`複製中…（${k}）`));
                setMsg(`已複製 ${n} 筆資料。`);
              } catch (e) {
                setMsg("複製失敗：" + e.message);
              }
            }}
          >
            複製正式資料到預覽版
          </button>
        </section>
      )}

      <AiFolderSettings ctx={ctx} />

      <OldScheduleData setMsg={setMsg} />

      <section className="card">
        <h3>外觀</h3>
        <div className="seg">
          {[
            ["system", "跟隨系統"],
            ["light", "淺色"],
            ["dark", "深色"],
          ].map(([k, l]) => (
            <button key={k} className={themePref === k ? "on" : ""} onClick={() => setTheme(k)}>
              {l}
            </button>
          ))}
        </div>
      </section>

      <section className="card">
        <h3>備份</h3>
        <p className="muted sm">免費方案沒有自動備份。建議每隔一段時間匯出一次，備份檔包含所有頁面、白板和圖片。</p>
        <div className="row">
          <button className="btn" onClick={doExport}>
            匯出備份
          </button>
          <button className="btn" onClick={() => fileRef.current.click()}>
            從備份匯入
          </button>
          <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={(e) => doImport(e.target.files[0])} />
        </div>
      </section>

      <section className="card">
        <h3>安裝到手機主畫面</h3>
        <p className="muted sm">
          Android：用 Chrome 開啟這個網址 → 右上角「⋮」→「加到主畫面」或「安裝應用程式」。之後就能像 App 一樣從桌面開啟。
        </p>
      </section>
      {msg && <p className="ok">{msg}</p>}
    </div>
  );
}

// AI 資料夾設定：GitHub 儲存庫與鑰匙（鑰匙只存在這台裝置）
function AiFolderSettings({ ctx }) {
  const cfg = ai.getConfig();
  const [repo, setRepo] = useState(cfg.repo);
  const [token, setToken] = useState("");
  const [has, setHas] = useState(!!cfg.token);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [st, setSt] = useState({});
  useEffect(() => ai.onAiStatus(setSt), []);
  const roots = ai.syncedRoots(ctx.pages, ctx.byId);
  const save = async () => {
    setBusy(true);
    setMsg("測試連線中…");
    const prev = ai.getConfig();
    ai.setConfig({ repo, ...(token ? { token } : {}) });
    try {
      const r = await ai.testConnection();
      setHas(true);
      setToken("");
      setMsg("連線成功，已儲存。" + (r.warn ? " " + r.warn : ""));
    } catch (e) {
      ai.setConfig(prev);
      setMsg("連線失敗：" + e.message);
    } finally {
      setBusy(false);
    }
  };
  const syncAll = async () => {
    setBusy(true);
    try {
      const r = await ai.syncNow({ pages: ctx.pages, byId: ctx.byId, kids: ctx.kids }, { onStatus: (t) => t && setMsg(t) });
      setMsg(r.changed ? `同步完成，更新了 ${r.changed} 個檔案。` : "已經是最新的，不需要更新。");
    } catch (e) {
      setMsg("同步失敗：" + e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card">
      <h3>AI 資料夾（讓 Claude、Codex 讀你的規劃）</h3>
      <p className="muted sm">
        在頁面右上角「⋯」打開「同步給 AI」，那一頁和子頁面會自動整理成文字和圖片，放進你私人的 GitHub 儲存庫。沒有打開的頁面不會出去。
      </p>
      <div className="form-row">
        <label>儲存庫</label>
        <input className="field" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="帳號/儲存庫名稱" />
      </div>
      <div className="form-row">
        <label>鑰匙</label>
        <input
          className="field"
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder={has ? "已設定（要換新鑰匙才需要再貼）" : "貼上 github_pat_ 開頭的鑰匙"}
        />
      </div>
      <p className="muted sm">鑰匙只存在這台裝置的瀏覽器裡，不會上傳到雲端。每台想自動同步的裝置都要各貼一次；只要有一台會開著，就夠用了。</p>
      <div className="row">
        <button className="btn primary" disabled={busy || (!token && !has)} onClick={save}>
          儲存並測試連線
        </button>
        <button className="btn" disabled={busy || !has} onClick={syncAll}>
          立即同步
        </button>
        {has && (
          <button
            className="btn ghost"
            disabled={busy}
            onClick={() => {
              ai.setConfig({ token: "" });
              setHas(false);
              setMsg("已從這台裝置移除鑰匙。");
            }}
          >
            移除這台裝置的鑰匙
          </button>
        )}
      </div>
      <p className="muted sm">
        目前同步 {roots.length} 份規劃{roots.length ? "：" + roots.map((r) => titleOf(r)).join("、") : ""}。
        {st.at ? ` 上次同步：${new Date(st.at).toLocaleString("zh-TW")}。` : ""}
        {st.error ? ` 最近一次失敗：${st.error}` : ""}
      </p>
      {msg && <p className="ok sm">{msg}</p>}
    </section>
  );
}

// 排程已移出筆記工具：之前匯入的排程資料可以在這裡刪除
function OldScheduleData({ setMsg }) {
  const [has, setHas] = useState(false);
  useEffect(() => store.subscribeKV("schedule-main", (v) => setHas(!!v)), []);
  if (!has) return null;
  return (
    <section className="card">
      <h3>之前匯入的排程資料</h3>
      <p className="muted sm">
        排程已經移回獨立的排程表，筆記工具裡還留著一份之前匯入的排程資料。刪除後只會刪掉這一份，雲端硬碟裡排程表自己的同步檔不受影響。
      </p>
      <button
        className="btn danger"
        onClick={async () => {
          if (!confirm("刪除筆記工具裡的排程資料？刪除後無法復原（雲端硬碟裡的排程表不受影響）。")) return;
          try {
            await store.removeKV("schedule-main");
            setMsg("已刪除筆記工具裡的排程資料。");
          } catch (e) {
            setMsg("刪除失敗：" + e.message);
          }
        }}
      >
        刪除這份排程資料
      </button>
    </section>
  );
}

/* ---------------- 搜尋 ---------------- */
let contentCache = null;
function textOf(body) {
  if (!body) return "";
  const out = [];
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      if (typeof v.text === "string") out.push(v.text);
      for (const k in v) if (k !== "props") walk(v[k]);
    }
  };
  try {
    walk(JSON.parse(body));
  } catch {}
  return out.join(" ");
}

function SearchDialog({ ctx, onClose }) {
  const { pages, isGone, byId } = ctx;
  const [q, setQ] = useState("");
  const [texts, setTexts] = useState(contentCache);
  const [sel, setSel] = useState(0);
  useEffect(() => {
    store.getAllContent().then((all) => {
      contentCache = Object.fromEntries(Object.entries(all).map(([id, v]) => [id, textOf(v?.body)]));
      setTexts(contentCache);
    });
  }, []);
  const term = q.trim().toLowerCase();
  const live = pages.filter((p) => !isGone(p));
  let results;
  if (!term) results = live.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 10).map((p) => ({ p }));
  else {
    results = [];
    for (const p of live) {
      const inTitle = titleOf(p).toLowerCase().includes(term);
      const t = texts?.[p.id] || "";
      const i = t.toLowerCase().indexOf(term);
      if (inTitle || i >= 0) results.push({ p, inTitle, snip: i >= 0 ? t.slice(Math.max(0, i - 20), i + 60) : "" });
    }
    results.sort((a, b) => (b.inTitle ? 1 : 0) - (a.inTitle ? 1 : 0) || (b.p.updatedAt || 0) - (a.p.updatedAt || 0));
    results = results.slice(0, 30);
  }
  const open = (p) => {
    go("p/" + p.id);
    onClose();
  };
  return (
    <Modal onClose={onClose} top>
      <input
        className="field big"
        autoFocus
        placeholder="搜尋標題和內容…"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setSel(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") (e.preventDefault(), setSel((s) => Math.min(s + 1, results.length - 1)));
          if (e.key === "ArrowUp") (e.preventDefault(), setSel((s) => Math.max(s - 1, 0)));
          if (e.key === "Enter" && results[sel]) open(results[sel].p);
        }}
      />
      {!term && <div className="sub-label">最近</div>}
      <div className="list">
        {results.map(({ p, snip }, i) => (
          <button key={p.id} className={"lrow col" + (i === sel ? " sel" : "")} onClick={() => open(p)} onMouseEnter={() => setSel(i)}>
            <span>
              <span className="pi">{iconOf(p)}</span> {titleOf(p)}
              {p.parentId && byId[p.parentId] && <span className="muted sm"> · {titleOf(byId[p.parentId])}</span>}
            </span>
            {snip && <span className="snip">…{snip}…</span>}
          </button>
        ))}
        {term && results.length === 0 && <p className="muted">{texts ? "找不到符合的頁面" : "讀取內容中…"}</p>}
      </div>
    </Modal>
  );
}

/* ---------------- 共用元件 ---------------- */
function Modal({ children, onClose, title, top }) {
  useEffect(() => {
    const on = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [onClose]);
  return (
    <div className="modal-scrim" onClick={onClose}>
      <div className={"modal" + (top ? " top" : "")} onClick={(e) => e.stopPropagation()}>
        {title && <div className="modal-title">{title}</div>}
        {children}
      </div>
    </div>
  );
}

function Toggle({ on, onChange }) {
  return (
    <button type="button" className={"toggle" + (on ? " on" : "")} onClick={() => onChange(!on)} role="switch" aria-checked={on}>
      <span />
    </button>
  );
}

function SyncDot({ sync }) {
  const state = sync.error ? "err" : !sync.online ? "off" : sync.inflight ? "busy" : "ok";
  const label = { err: "同步發生錯誤", off: "離線中，連線後會自動同步", busy: "同步中…", ok: cloudConfigured ? "已同步" : "本機模式" }[state];
  return (
    <span className={"sync " + state} title={label}>
      <i />
      <span className="sync-l">{label}</span>
    </span>
  );
}

function Splash({ text }) {
  return (
    <div className="splash">
      <div className="brand big">筆記</div>
      <p className="muted">{text}</p>
    </div>
  );
}
function Empty({ text }) {
  return <div className="empty muted">{text}</div>;
}

function Login() {
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div className="splash">
      <div className="brand big">筆記</div>
      <p className="muted">用你的 Google 帳號登入，筆記會在每台裝置同步。</p>
      <button
        className="btn primary big"
        disabled={busy}
        onClick={async () => {
          setErr("");
          setBusy(true);
          try {
            await store.signIn();
          } catch (e) {
            const c = e.code || "";
            setErr(
              c.includes("unauthorized-domain")
                ? "這個網址還沒加進 Firebase 的授權網域（Authentication → Settings → Authorized domains）。"
                : c.includes("popup-blocked")
                  ? "登入視窗被瀏覽器擋住了，請允許彈出視窗後再試一次。"
                  : c.includes("popup-closed") || c.includes("cancelled")
                    ? ""
                    : "登入失敗：" + (e.message || c),
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        用 Google 登入
      </button>
      {err && <p className="err-t">{err}</p>}
    </div>
  );
}

const PATHS = {
  copy: "M9 9h11v11H9zM15 9V4H4v11h5",
  edit: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
  move: "M14 5l6 6-6 6M20 11H9a5 5 0 0 0-5 5v3",
  menu: "M3 6h18M3 12h18M3 18h18",
  inbox: "M4 13h4.5l1.5 3h4l1.5-3H20M4 13l2.5-7h11L20 13v6H4z",
  left: "M15 18l-6-6 6-6M20 18l-6-6 6-6",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3",
  home: "M3 11l9-8 9 8M5 10v10h14V10",
  cal: "M4 6h16v14H4zM4 10h16M9 3v4M15 3v4",
  plus: "M12 5v14M5 12h14",
  board: "M3 5h18v12H3zM8 21l4-4 4 4",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
  chev: "M9 6l6 6-6 6",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0",
  mind: "M10 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0M14 12h3M17 6h3M17 18h3M17 6v12M10 12H7M7 7v10M7 7H4M7 17H4",
  link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
  graph: "M4 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0M16 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0M10 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0M8 6.3l8 .5M7 8l4 8M17 9l-4 7",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  star: "M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z",
  "star-on": "M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z",
};
function Icon({ name }) {
  return (
    <svg className={"ic ic-" + name} viewBox="0 0 24 24" fill={name === "star-on" ? "currentColor" : "none"} stroke="currentColor" strokeWidth={name === "more" ? 3 : 1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={PATHS[name]} />
    </svg>
  );
}

// 右側欄（討論、反向連結、版本紀錄…）的寬度：拖左邊界調整，雙擊恢復預設；記在這台裝置
const RPW = "notes-rpw";
const setPanelWidth = (w) => (w ? document.documentElement.style.setProperty("--rpw", w + "px") : document.documentElement.style.removeProperty("--rpw"));
const clampPanel = (w) => Math.round(Math.max(280, Math.min(w, 760, window.innerWidth * 0.6)));
function PanelResizer() {
  const ref = useRef(null);
  useEffect(() => {
    const fit = () => {
      const w = Number(localStorage.getItem(RPW)) || 0;
      setPanelWidth(w && clampPanel(w));
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  const save = (w) => {
    try {
      w ? localStorage.setItem(RPW, w) : localStorage.removeItem(RPW);
    } catch {}
    setPanelWidth(w);
  };
  const widthNow = () => ref.current.parentElement.querySelector(".rpanel").getBoundingClientRect().width;
  const down = (e) => {
    e.preventDefault();
    const el = e.currentTarget;
    const x = e.clientX;
    const start = widthNow();
    let w = 0;
    el.setPointerCapture(e.pointerId);
    el.classList.add("on");
    const move = (ev) => setPanelWidth((w = clampPanel(start + x - ev.clientX)));
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.classList.remove("on");
      if (w) save(w);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("lostpointercapture", up, { once: true });
  };
  const key = (e) => {
    const d = e.key === "ArrowLeft" ? 24 : e.key === "ArrowRight" ? -24 : 0;
    if (d) (e.preventDefault(), save(clampPanel(widthNow() + d)));
  };
  return (
    <div ref={ref} className="rp-resize" role="separator" aria-orientation="vertical" aria-label="調整側邊欄寬度" tabIndex={0} title="拖曳調整寬度，雙擊恢復預設" onPointerDown={down} onDoubleClick={() => save(0)} onKeyDown={key} />
  );
}
