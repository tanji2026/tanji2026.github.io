# TanJi 碳吉 官方網站

> 碳吉，探索永續解方的新創團隊。  
> 官方正式網址：[https://tanji.tw](https://tanji.tw)

---

## 專案架構概覽

本專案採用 **GitHub Pages 單頁式應用（SPA）** 搭配 **Firebase 雲端後端**，已收斂為 **3 支核心程式檔案**，兼顧維護簡潔度與完整的安全防護機制：

- **前台託管與網域**：GitHub Pages（儲存庫：`tanji2026/tanji2026.github.io`，透過 `CNAME` 綁定 `tanji.tw`）
- **雲端專案**：Firebase `tanji-official-1219f`（Firestore、Authentication、Storage、Cloud Functions `asia-east1`）
- **管理員帳號**：`tanji2026@gmail.com`
- **品牌視覺**：深色紫系基調（主色調 `#b5a0ff` / `#c6b6ff`），支援繁體中文與英文雙語切換

---

## 目錄與核心檔案職責

```text
tanji2026.github.io/
├── CNAME                     # GitHub Pages 自訂網域（tanji.tw）
├── index.html                # 公開前台全包（樣式、路由、雙語渲染、種子資料、訂閱與聯絡表單）
├── 404.html                  # SPA 路由重新導向備援（內容與 index.html 同步）
├── admin.html                # 管理後台全包（內容編輯、批次匯入、碳吉筆記、媒體庫、電子報管理）
├── firebase.json             # Firebase 專案與模擬器設定
├── firestore.rules           # Firestore 資料庫防火牆與欄位驗證規則
├── firestore.indexes.json    # Firestore 複合索引設定
├── storage.rules             # Cloud Storage 圖片／影片上傳權限規則
├── README.md                 # 專案說明文件
├── assets/
│   ├── images/               # 競賽作品截圖、主題插圖與碳吉寶寶圖像
│   └── vendor/               # 第三方安全套件（DOMPurify 3.4.17 與授權檔）
└── functions/
    ├── index.js              # Firebase Cloud Functions 後端全包（OG 分享預覽、電子報排程與寄送）
    ├── package.json          # 後端相依套件清單（Node.js 22）
    └── package-lock.json
```

---

## 核心功能與安全防護機制

1. **防空覆蓋機制（`mergeContent`）**：
   前端內建完整種子資料底稿，若雲端文件缺漏或尚未初始化，會自動安全合併，確保作品與競賽成果不破版；已刪除項目透過 `deletedRecords` 追蹤，不會被舊資料意外帶回。
2. **防誤發布與自動備份（`assertPublishSafe`）**：
   後台發布前會檢查各分類筆數，避免整批資料意外清空；刪除單筆資料前亦會自動下載一份本機 JSON 備份。
3. **版本控管與交易鎖定**：
   `site/draft`、`site/public` 與 `noteDrafts` 皆透過 Firestore Transaction 搭配 `revision` 版本號防併發覆蓋，每次發布自動寫入 `history` 還原點。
4. **碳吉筆記與自動週報**：
   - 筆記採獨立資料集儲存，支援富文字排版、表格、媒體庫上傳（圖片上限 25 MB、影片上限 500 MB）與瀏覽器暫存復原；發布文章不會立即群發寄信。
   - 電子報每週自動彙整該週（週一 00:00 至下週一 00:00 前，臺北時間）公開的碳吉筆記，須經管理員預覽並確認後，才於週一上午 8:00 排程寄出；無新文章或未確認則自動跳過。

---

## 日常維護與部署指令

### 1. 更新前台或後台網頁
修改 `index.html` 或 `admin.html` 後（請同步將 `index.html` 複製覆蓋至 `404.html`），推送至 `main` 分支即可自動部署：

```bash
cp index.html 404.html
git add -A
git commit -m "chore: update site"
git push
```

### 2. 部署 Firebase 後端與安全規則
若修改 `functions/index.js` 或安全規則（確認已於 `functions/.env` 或環境變數設定 `GMAIL_APP_PASS`），於專案根目錄執行：

```bash
firebase deploy --only functions
firebase deploy --only firestore:rules,storage
```