# 跳繩計算

繁體中文介面的跳繩次數輔助工具（純靜態網站），適合部署於 **GitHub Pages**。無後端、無建置步驟。

## 檔案

| 檔案 | 說明 |
|------|------|
| `index.html` | 頁面結構 |
| `style.css` | 樣式（含底部安全區） |
| `app.js` | 介面、相機、影片、MediaPipe |
| `judge.js` | 判定純函數（可 Node 測試） |
| `test-judge.mjs` | 合成 landmarks 單元測試 |

## 本機預覽

需透過 HTTP 提供靜態檔（相機與 ES module 需安全環境），例如：

```bash
python3 -m http.server 8080
```

瀏覽器開啟 `http://localhost:8080`。

## 測試與語法檢查

```bash
node test-judge.mjs
node --check app.js judge.js
```

## GitHub Pages 部署

1. 將本資料夾推送到 GitHub 儲存庫。
2. 儲存庫 **Settings → Pages**：Source 選 **Deploy from a branch**，分支選 `main`（或 `master`），資料夾選 **`/ (root)`**。
3. 儲存後數分鐘內可從 `https://<user>.github.io/<repo>/` 存取。

## 功能摘要

- 即時攝影機測驗（MediaPipe Pose Landmarker，模型與 WASM 自 CDN 載入）
- 上傳影片／手機錄影備援，本機分析不上傳
- **三種判定＋Muse 修訂（12/27）**：即時判定（測驗結束語音＋大字）、逐格判定（按鈕觸發慢速 30fps 取樣）、Muse 判定（下載影片＋診斷 JSON 手動傳 Muse）；若三種次數相差較大（任兩種差 ≥3 或 ≥10%），結果區會提示並可 **上傳 Muse 修訂**（打包影片、修訂 JSON、三種次數與說明文字）。Muse 修訂 `judge.js` 後請按頁面「檢查更新」，越測越準。靜態頁無法自動上傳或回傳。
- **只算右腳**：三種結果與語音皆僅右腳；左腳仍參與內部判定相位但不計分、不顯示
- 人工檢驗與診斷匯出（JSON/CSV 事件表仍可含左腳事件供分析）
- 成績存於 `localStorage`（不含影片；紀錄物件可能仍含舊版 `left` 欄，畫面不顯示）
- 匯出成績 CSV 僅含右腳欄位（`right`），不含左腳

## 隱私

不上傳影片、不寫入 API 金鑰；診斷匯出不包含姓名與影片內容。