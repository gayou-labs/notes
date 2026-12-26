// 每頁的版本紀錄：自動備份（每 3 分鐘最多一次）、兩台裝置衝突時另一份的內容、還原前的內容
import { store, CLIENT_ID } from "./store.js";

const KEEP = 20;
const AUTO_GAP = 3 * 60_000;
const lastAuto = new Map(); // pageId → 這台裝置上次自動備份（或查到的最新版本）時間

export async function saveVersion(pageId, body, reason, type, ver = null) {
  if (!body || body.length < 3) return;
  if (new Blob([body]).size > 1_000_000) return; // 超過單筆上限，存不進去
  const at = Date.now();
  await store.putVersion(pageId, { at, body, reason, type: type || "", device: CLIENT_ID, ver: ver || null });
  lastAuto.set(pageId, at);
  // 只留最近 20 個
  const list = await store.listVersions(pageId).catch(() => []);
  for (const v of list.slice(KEEP)) store.removeVersion(v.id).catch(() => {});
  window.dispatchEvent(new CustomEvent("page-versions", { detail: pageId }));
}

// 開始一段新的編輯前，把「改之前的樣子」留一份（距離上一份超過 3 分鐘才存）
const checking = new Set();
export async function autoVersion(pageId, prevBody, type, prevVer = null) {
  if (!prevBody || checking.has(pageId)) return;
  checking.add(pageId);
  try {
    if (!lastAuto.has(pageId)) {
      const list = await store.listVersions(pageId).catch(() => []);
      lastAuto.set(pageId, list[0]?.at || 0);
    }
    if (Date.now() - lastAuto.get(pageId) < AUTO_GAP) return;
    await saveVersion(pageId, prevBody, "自動備份", type, prevVer);
  } finally {
    checking.delete(pageId);
  }
}

export const listVersions = (pageId) => store.listVersions(pageId);

// 合併時兩邊改到同一處：另一份存進版本紀錄，並在頁面上提示
export function noteConflict(pageId, theirsBody, type) {
  saveVersion(pageId, theirsBody, "另一台裝置的版本（和你同時改到同一處）", type).catch(() => {});
  window.dispatchEvent(new CustomEvent("page-conflict", { detail: pageId }));
}

// 合併時找共同起點：這台沒看過的版本，可能在版本紀錄裡有一份
export async function findVersionBody(pageId, ver) {
  if (!ver) return null;
  const list = await store.listVersions(pageId).catch(() => []);
  return list.find((v) => v.ver === ver)?.body ?? null;
}
