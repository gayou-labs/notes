// 修改清單：每一條是一個段落／分支／圖形，點一下跳到頁面上並閃一下
import { jumpTo } from "./changes.js";

const KIND = { add: "新增", mod: "修改", del: "刪除" };

export function ChangeList({ page, changes, onClose, oldLabel = "改之前", newLabel = "改之後" }) {
  if (!changes) return <div className="muted">沒辦法比較這兩個版本。</div>;
  if (!changes.length) return <div className="muted">內容沒有差異。</div>;
  return (
    <div className="chg-list">
      {changes.map((c, i) => {
        const canJump = c.kind !== "del" || c.nearId;
        return (
          <button
            key={c.id + i}
            className={"chg chg-" + c.kind}
            onClick={() => canJump && jumpTo(page, c, onClose)}
            title={c.kind === "del" ? "這段已經不在頁面上了，點一下跳到它原本的位置附近" : "點一下跳到頁面上的這個位置"}
          >
            <span className="chg-kind">{KIND[c.kind]}</span>
            <span className="chg-body">
              {c.kind === "mod" && (
                <>
                  <span className="chg-old" title={oldLabel}>
                    {c.oldText}
                  </span>
                  <span className="chg-new" title={newLabel}>
                    {c.newText}
                  </span>
                </>
              )}
              {c.kind === "add" && <span className="chg-new">{c.newText}</span>}
              {c.kind === "del" && <span className="chg-old">{c.oldText}</span>}
            </span>
            {canJump && <span className="chg-go">↗</span>}
          </button>
        );
      })}
    </div>
  );
}
