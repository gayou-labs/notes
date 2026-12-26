import { useEffect, useRef, useState } from "react";
import {
  combineByGroup,
  filterSuggestionItems,
  insertOrUpdateBlockForSlashMenu,
} from "@blocknote/core";
import * as locales from "@blocknote/core/locales";
import { useCreateBlockNote, SuggestionMenuController, getDefaultReactSlashMenuItems } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { multiColumnDropCursor, getMultiColumnSlashMenuItems } from "@blocknote/xl-multi-column";
import "@blocknote/core/fonts/inter.css";
import "@blocknote/mantine/style.css";
import { store, CLIENT_ID, uploadImage, resolveFile, warnIfLarge } from "./store.js";
import { actions, getPage, getPages, linkedIds, titleOf, iconOf } from "./registry.js";

import { schema } from "./schema.js";
import { mergeBlocks, newVer } from "./merge.js";
import { autoVersion, noteConflict, findVersionBody } from "./versions.js";
import { flashBlock } from "./changes.js";

const embedItems = (editor) => [
  {
    title: "嵌入白板",
    subtext: "在筆記裡顯示白板，按「編輯」直接畫",
    aliases: ["白板", "board", "whiteboard", "baiban", "畫"],
    group: "嵌入",
    icon: <span className="slash-ic">🖼️</span>,
    onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "boardEmbed" }),
  },
  {
    title: "HTML／網頁",
    subtext: "貼上 HTML 程式碼或網址，可以直接在筆記裡操作",
    aliases: ["html", "embed", "iframe", "網頁", "嵌入", "網址"],
    group: "嵌入",
    icon: <span className="slash-ic">🧩</span>,
    onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: "htmlEmbed" }),
  },
];

// 輸入 [[ 或 @ 連結到其他頁面
function pageItems(editor, query, selfId) {
  const q = query.trim().toLowerCase();
  const list = getPages()
    .filter((p) => !p.trashed && p.id !== selfId && titleOf(p).toLowerCase().includes(q))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 12)
    .map((p) => ({
      title: titleOf(p),
      icon: <span className="slash-ic">{iconOf(p)}</span>,
      subtext: p.parentId && getPage(p.parentId) ? "在「" + titleOf(getPage(p.parentId)) + "」裡" : undefined,
      onItemClick: () => editor.insertInlineContent([{ type: "pageLink", props: { pageId: p.id } }, " "]),
    }));
  if (q)
    list.push({
      title: `新增頁面「${query.trim()}」並連結`,
      icon: <span className="slash-ic">＋</span>,
      onItemClick: async () => {
        const p = await actions.createPage({ parentId: selfId, title: query.trim(), open: false });
        if (p) editor.insertInlineContent([{ type: "pageLink", props: { pageId: p.id } }, " "]);
      },
    });
  return list;
}
const g = "基本區塊";
const dictionary = {
  ...locales.zhTW,
  placeholders: { ...locales.zhTW.placeholders, default: "輸入文字；按「/」插入標題、清單、分欄、白板…；輸入 [[ 連結其他頁面" },
  multi_column: {
    slash_menu: {
      two_columns: { title: "兩欄", subtext: "左右兩欄並排", aliases: ["欄", "分欄", "columns", "lan"], group: g },
      three_columns: { title: "三欄", subtext: "三欄並排", aliases: ["欄", "分欄", "columns"], group: g },
    },
  },
};

async function uploadFile(file) {
  if (!file.type.startsWith("image/")) {
    alert("目前只能放圖片。PDF、影片等大檔案建議放 Google 雲端，再把連結貼進筆記。");
    throw new Error("unsupported");
  }
  try {
    return await uploadImage(file);
  } catch (e) {
    alert(e.message);
    throw e;
  }
}

/** 先讀到內容再建立編輯器（避免空白閃一下又被覆蓋） */
export default function Editor({ pageId, theme, onTextChange }) {
  const [initial, setInitial] = useState(undefined);
  const latest = useRef(null);

  useEffect(() => {
    setInitial(undefined);
    let first = true;
    const unsub = store.subscribeContent(pageId, (data, meta) => {
      latest.current = { data, meta };
      if (first) {
        // 離線、這台裝置又沒讀過這一頁：先等，不要當成空白頁（不然之後可能蓋掉雲端的內容）
        if (!data && meta?.fromCache) return setInitial("waiting");
        first = false;
        setInitial({ data });
        return;
      }
      // 之後的遠端變更交給 EditorInner 處理
      window.dispatchEvent(new CustomEvent("remote-content", { detail: { pageId, data, meta } }));
    });
    return unsub;
  }, [pageId]);

  if (initial === undefined) return <div className="loading">載入中…</div>;
  if (initial === "waiting") return <div className="loading">離線中：這台裝置還沒有這一頁的內容，連上網路後會自動載入。</div>;
  return <EditorInner key={pageId} pageId={pageId} initialData={initial.data} theme={theme} onTextChange={onTextChange} />;
}

function parse(data) {
  if (!data?.body) return null;
  try {
    const b = JSON.parse(data.body);
    return Array.isArray(b) && b.length ? b : null;
  } catch {
    return null;
  }
}

// 套用新內容：只更新有變的段落，游標所在的段落沒變就不會跳走
function applyBlocks(editor, blocks) {
  const cur = editor.document;
  const sameShape = cur.length === blocks.length && cur.every((b, i) => b.id === blocks[i].id);
  if (!sameShape) return editor.replaceBlocks(editor.document, blocks);
  blocks.forEach((b, i) => {
    if (JSON.stringify(cur[i]) === JSON.stringify(b)) return;
    const { id, ...rest } = b;
    editor.updateBlock(id, rest);
  });
}

function EditorInner({ pageId, initialData, theme, onTextChange }) {
  const initial = parse(initialData);
  const editor = useCreateBlockNote({
    schema,
    dictionary,
    dropCursor: multiColumnDropCursor,
    initialContent: initial || undefined,
    uploadFile,
    resolveFileUrl: resolveFile,
    tables: { splitCells: true, cellBackgroundColor: true, cellTextColor: true, headers: true },
  });

  const dirty = useRef(false);
  const lastLocalEdit = useRef(0);
  const lastSavedBody = useRef(initial ? JSON.stringify(initial) : "");
  const timer = useRef(null);
  // 版本標記：myVer＝編輯器現在這份內容是從哪個版本來的；known＝看過的版本內容（合併時找共同起點用）
  const myVer = useRef(initialData?.ver || null);
  const known = useRef(new Map(initialData?.ver ? [[initialData.ver, initialData.body]] : []));
  const pendingRemote = useRef(null);
  const remember = (ver, body) => {
    if (!ver) return;
    known.current.set(ver, body);
    if (known.current.size > 30) known.current.delete(known.current.keys().next().value);
  };

  const save = () => {
    clearTimeout(timer.current);
    timer.current = null;
    dirty.current = false;
    let body = JSON.stringify(editor.document);
    let base = myVer.current;
    // 另一台裝置也改了：先合併再存，不整頁覆蓋
    const remote = pendingRemote.current;
    pendingRemote.current = null;
    if (remote) {
      const baseBody = remote.base == null || remote.base === myVer.current ? lastSavedBody.current : known.current.get(remote.base) ?? null;
      const theirs = parse(remote) || [];
      const r = mergeBlocks(baseBody ? parse({ body: baseBody }) || [] : null, editor.document, theirs);
      if (r.conflicts) noteConflict(pageId, remote.body, "doc");
      applyingRemote.current = true;
      try {
        applyBlocks(editor, r.blocks);
      } finally {
        setTimeout(() => (applyingRemote.current = false), 0);
      }
      body = JSON.stringify(editor.document);
      base = remote.ver || null;
      remember(remote.ver, remote.body);
      if (body === remote.body) {
        lastSavedBody.current = body;
        myVer.current = remote.ver || myVer.current;
        return;
      }
    } else if (body === lastSavedBody.current) return;
    autoVersion(pageId, lastSavedBody.current, "doc", myVer.current);
    const ver = newVer();
    lastSavedBody.current = body;
    myVer.current = ver;
    remember(ver, body);
    warnIfLarge(pageId, body, "這一頁");
    store.putContent(pageId, { body, clientId: CLIENT_ID, savedAt: Date.now(), ver, base }).catch(() => {});
    onTextChange?.(pageId);
    // 記下這頁連到哪些頁面，用來顯示「反向連結」
    const links = linkedIds(editor.document);
    const before = getPage(pageId)?.links || [];
    if (links.join() !== before.join()) actions.updatePage(pageId, { links });
  };

  const applyingRemote = useRef(false);
  const onChange = () => {
    if (applyingRemote.current) return;
    dirty.current = true;
    lastLocalEdit.current = Date.now();
    clearTimeout(timer.current);
    timer.current = setTimeout(save, 700);
  };

  // 從修改紀錄點過來：跳到那一段並閃一下
  useEffect(() => {
    const on = (e) => e.detail.pageId === pageId && flashBlock(e.detail.id);
    window.addEventListener("focus-block", on);
    return () => window.removeEventListener("focus-block", on);
  }, [pageId]);

  // 離開頁面、切到背景時立刻存
  useEffect(() => {
    const flush = () => dirty.current && save();
    const vis = () => document.visibilityState === "hidden" && flush();
    window.addEventListener("pagehide", flush);
    window.addEventListener("flush-now", flush);
    document.addEventListener("visibilitychange", vis);
    return () => {
      flush();
      window.removeEventListener("flush-now", flush);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", vis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 其他裝置改了這一頁 → 套用（自己正在打字時先不覆蓋）
  useEffect(() => {
    const onRemote = async (e) => {
      const { pageId: pid, data, meta } = e.detail;
      if (pid !== pageId || !data?.body) return; // 同一個分頁裡別的地方寫的（AI 匯入、還原）也要套用；自己存的用版本標記排除
      // 對方的起點這台沒看過：先到版本紀錄找找看（合併得比較準）
      if (data.base && data.base !== myVer.current && !known.current.has(data.base)) {
        const b = await findVersionBody(pageId, data.base);
        if (b) remember(data.base, b);
      }
      if (data.ver && data.ver === myVer.current) return;
      if (!data.ver && data.clientId === CLIENT_ID) return;
      if (data.body === lastSavedBody.current) {
        if (data.ver) myVer.current = data.ver;
        remember(data.ver, data.body);
        return;
      }
      const blocks = parse(data);
      if (!blocks) return;
      remember(data.ver, data.body);
      // 正在打字：先記著，存檔時合併
      if (dirty.current || Date.now() - lastLocalEdit.current < 1500) {
        pendingRemote.current = data;
        if (!timer.current) timer.current = setTimeout(save, 700);
        return;
      }
      // 對方是接著這台的版本改的（或舊資料沒有版本標記）→ 直接套用
      if (!data.base || !myVer.current || data.base === myVer.current) {
        myVer.current = data.ver || null;
        applyingRemote.current = true;
        try {
          applyBlocks(editor, blocks);
        } finally {
          setTimeout(() => (applyingRemote.current = false), 0);
        }
        lastSavedBody.current = JSON.stringify(editor.document);
        return;
      }
      // 對方沒看到這台存過的版本（例如離線時各改各的）→ 合併
      pendingRemote.current = data;
      save();
    };
    window.addEventListener("remote-content", onRemote);
    return () => window.removeEventListener("remote-content", onRemote);
  }, [editor, pageId]);

  return (
    <BlockNoteView editor={editor} theme={theme} onChange={onChange} slashMenu={false}>
      <SuggestionMenuController
        triggerCharacter="/"
        getItems={async (query) =>
          filterSuggestionItems(
            combineByGroup(getDefaultReactSlashMenuItems(editor), getMultiColumnSlashMenuItems(editor), embedItems(editor)),
            query,
          )
        }
      />
      <SuggestionMenuController triggerCharacter="[[" getItems={async (q) => pageItems(editor, q, pageId)} />
      <SuggestionMenuController triggerCharacter="@" getItems={async (q) => pageItems(editor, q, pageId)} />
    </BlockNoteView>
  );
}
