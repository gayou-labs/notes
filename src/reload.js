// 網站更新後，還開著的舊分頁要載入的程式檔已經換掉了 → 自動重新整理一次（30 秒內不重複，避免一直重整）
export function reloadOnce() {
  try {
    const last = +sessionStorage.getItem("notes-reloaded-at") || 0;
    if (Date.now() - last < 30_000) return false;
    sessionStorage.setItem("notes-reloaded-at", String(Date.now()));
  } catch {}
  window.dispatchEvent(new Event("flush-now")); // 先存還沒存的修改
  setTimeout(() => location.reload(), 300);
  return true;
}
