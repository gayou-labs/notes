// 把留言裡的 Markdown 畫出來。只產生固定的幾種元素、不塞 HTML，AI 寫什麼都不會變成程式執行。
import { createContext, useContext } from "react";
export const MdImage = createContext(null); // (src, alt) => 圖片元件
const URLS = /^https?:\/\//i;
export function Inline({ text }) {
  const image = useContext(MdImage);
  const out = [];
  const re = /(`[^`\n]+`)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()（）「」，。、；]+)|(?<![\w*])\*([^*\s][^*\n]*)\*(?!\w)|!\[([^\]\n]*)\]\(<?([^)>\n]+?)>?\)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = m.index;
    if (m[1]) out.push(<code key={k}>{m[1].slice(1, -1)}</code>);
    else if (m[2]) out.push(<b key={k}>{m[2]}</b>);
    else if (m[3]) out.push(<s key={k}>{m[3]}</s>);
    else if (m[4]) out.push(URLS.test(m[5]) ? <a key={k} href={m[5]} target="_blank" rel="noreferrer noopener">{m[4]}</a> : m[4]);
    else if (m[6]) out.push(<a key={k} href={m[6]} target="_blank" rel="noreferrer noopener">{m[6]}</a>);
    else if (m[9]) {
      // 外部圖片不自動載入（載入就會讓對方網站知道你打開了），只給連結
      if (URLS.test(m[9])) out.push(<a key={k} href={m[9]} target="_blank" rel="noreferrer noopener">🖼 {m[8] || "圖片連結"}</a>);
      else out.push(<span key={k}>{image ? image(m[9], m[8]) : `〔圖片${m[8] ? "：" + m[8] : ""}〕`}</span>);
    } else out.push(<i key={k}>{m[7]}</i>);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
const LI = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
const isSep = (l) => !!l && l.includes("-") && l.includes("|") && /^[\s|:-]+$/.test(l);

export function Md({ text }) {
  const L = String(text || "").split("\n");
  const out = [];
  let i = 0;
  while (i < L.length) {
    const l = L[i];
    const key = i;
    if (!l.trim()) i++;
    else if (/^\s*```/.test(l)) {
      const buf = [];
      for (i++; i < L.length && !/^\s*```/.test(L[i]); i++) buf.push(L[i]);
      i++;
      out.push(<pre key={key}>{buf.join("\n")}</pre>);
    } else if (/^#{1,6}\s/.test(l)) {
      out.push(<h4 key={key}><Inline text={l.replace(/^#+\s+/, "")} /></h4>);
      i++;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) {
      out.push(<hr key={key} />);
      i++;
    } else if (/^\s*>/.test(l)) {
      const buf = [];
      for (; i < L.length && /^\s*>/.test(L[i]); i++) buf.push(L[i].replace(/^\s*>\s?/, ""));
      out.push(<blockquote key={key}><Md text={buf.join("\n")} /></blockquote>);
    } else if (l.includes("|") && isSep(L[i + 1])) {
      const head = cells(l);
      const rows = [];
      for (i += 2; i < L.length && L[i].includes("|") && L[i].trim(); i++) rows.push(cells(L[i]));
      out.push(
        <div className="md-table" key={key}>
          <table>
            <thead><tr>{head.map((c, x) => <th key={x}><Inline text={c} /></th>)}</tr></thead>
            <tbody>{rows.map((r, y) => <tr key={y}>{r.map((c, x) => <td key={x}><Inline text={c} /></td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
    } else if (LI.test(l)) {
      const items = [];
      for (; i < L.length && L[i].trim(); i++) {
        const m = L[i].match(LI);
        if (m) items.push({ d: Math.min(4, Math.floor(m[1].replace(/\t/g, "  ").length / 2)), n: /\d/.test(m[2]) ? m[2].replace(")", ".") : "•", t: m[3].replace(/^\[ \]\s/, "☐ ").replace(/^\[x\]\s/i, "☑ ") });
        else if (/^\s+\S/.test(L[i])) items[items.length - 1].t += " " + L[i].trim();
        else break;
      }
      out.push(
        <div className="md-list" key={key}>
          {items.map((it, x) => (
            <div className="md-li" key={x} style={{ marginLeft: it.d * 16 }}><span>{it.n}</span><div><Inline text={it.t} /></div></div>
          ))}
        </div>,
      );
    } else {
      const buf = [l];
      for (i++; i < L.length && L[i].trim() && !/^(\s*```|#{1,6}\s|\s*>)/.test(L[i]) && !LI.test(L[i]); i++) buf.push(L[i]);
      out.push(<p key={key}>{buf.map((t, x) => [x > 0 && <br key={x} />, <Inline key={"t" + x} text={t} />])}</p>);
    }
  }
  return <div className="md">{out}</div>;
}
