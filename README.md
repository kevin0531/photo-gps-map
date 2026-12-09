# 足跡地圖 (Photo GPS Map)

**線上直接體驗（免安裝・零上傳）**：https://kevin0531.github.io/photo-gps-map/

一款**零上傳、純本機運作**的照片與影片全地圖 GPS 足跡工具。透過僅讀取檔案標頭（EXIF / QuickTime）中的 GPS 座標與拍攝時間，將硬碟或外接磁碟中的海量旅行照片與影片自動聚類為景點，支援全地圖拖放讀取、批次 JSON 離線彙整、自訂展示格數、單張換圖與沉浸式國家路線全螢幕輪播。

> **線上版與本機版差異**
> - **GitHub Pages 線上版**：內建 3 張義大利示範足跡（威尼斯、五漁村、羅馬）方便立即試玩全地圖檢視與路線播放；拖曳或選取自己的照片（JPG / PNG / WebP，Safari 另支援 HEIC）、影片（MP4 / MOV）、資料夾或批次 JSON 後會自動切換為您的足跡，所有資料皆僅在瀏覽器本機處理（`0 B` 上傳）。
> - **本機伺服器版（`node server.mjs`）**：額外支援 Chrome 端 HEIC 自動解碼、外接硬碟海量掃描快取，以及匯入批次 JSON 後自動連回原資料夾啟用「換一張」。

## 主要功能

- **零上傳（0 B 上傳）**：所有掃描與預覽皆於本機完成，不搬移、不修改、不上傳任何照片與影片原檔。
- **多元讀取方式**：
  - 本機／外接硬碟目錄與子資料夾快速掃描（含本機 EXIF 快取，重複掃描毫秒級完成）。
  - 支援直接將照片（JPG / HEIC / PNG / WebP）、影片（MOV / MP4 / WebM）、資料夾或批次 JSON **拖曳至全地圖**累加讀取。
- **智慧景點聚類與編排**：
  - 依距離（`0.5 km` / `15 km` / `60 km`）自動分群為景點，支援自訂景點名稱、歸入國家、拖曳合併景點／變更國家、以及兩段式安全移除（不影響硬碟原檔）。
  - 支援每景點自訂展示格數、`保留 1 張自拍` 鎖定、單張「換一張」與「隨機換一批」。
- **海量分批 JSON 匯出與原路徑重連**：
  - 可將大型外接硬碟分批精選並匯出輕量批次 JSON（同時內嵌 `360 px` 縮圖與 `1280 px` 離線燈箱大圖，拔除硬碟也能清晰播放），並保留候選原檔路徑。
  - 多份 JSON 可勾選累加合併至同一張世界地圖；已匯入的 JSON 會保留勾選並顯示「已匯入」標記，亦可一鍵連接回原資料夾啟用「換一張」。
- **沉浸式國家路線播放**：
  - 依時間順序沿著地圖路線自動移動並聚焦景點名稱，抵達後開啟全螢幕照片燈箱自動輪播（預設每張 `2` 秒，可自訂 `0.3 – 15` 秒）。
  - 播放期間自動閉合前景工具列與操作面板，桌機、平板與手機畫面皆無遮擋。

## 環境需求

- **Node.js `>= 18`**（零 npm 外部依賴，直接啟動即可）
- **選配（用於 HEIC 解碼與影片縮圖／轉檔）**：
  - [ImageMagick](https://imagemagick.org/)（建議含 `libheif` 支援；macOS 無 ImageMagick 時會自動改用內建 `sips`）
  - [FFmpeg / ffprobe](https://ffmpeg.org/)（用於影片封面與相容格式播放）

### 安裝選配工具範例

- **macOS (Homebrew)**：`brew install imagemagick ffmpeg`
- **Windows (winget)**：`winget install ImageMagick.ImageMagick Gyan.FFmpeg`
- **Ubuntu / Debian**：`sudo apt install imagemagick libheif-examples ffmpeg`

## 快速啟動

```bash
git clone https://github.com/kevin0531/photo-gps-map.git
cd photo-gps-map
node server.mjs
```

啟動後在瀏覽器開啟：

```text
http://127.0.0.1:3456
```

如需指定其他連接埠：

```bash
PORT=4000 node server.mjs
```

## 隱私與本機安全設計

- **僅監聽本機迴路**：伺服器固定綁定 `127.0.0.1`，不對外網開放。
- **防 DNS Rebinding 與 CSRF**：驗證 `Host`、`Origin`、`Sec-Fetch-Site` 與 `Content-Type`，阻擋外部網站跨站存取或操作本機 API。
- **檔案存取與刪除白名單**：媒體端點僅允許支援的圖片／影片副檔名；批次 JSON 刪除功能會驗證檔案標頭確實為足跡批次格式，避免誤刪其他檔案；前端全面停用 inline `onerror` 腳本並驗證內嵌 Data URL 格式。
- **`.gitignore` 隔離**：所有本機快取（`.footprint-cache/`）、狀態檔（`.footprint-state.json`）、匯出批次（`footprint-batches/`）與個人照片／影片均預設排除於版控之外。

## 第三方圖資與套件聲明

- 地圖引擎：[Leaflet](https://leafletjs.com/)（BSD-2-Clause）
- 圖示套件：[Lucide](https://lucide.dev/)（ISC）
- 輿圖、衛星與夜航底圖圖磚由 Esri 提供；街道圖磚與地名反查（已內建節流與本機快取）由 OpenStreetMap / Nominatim 提供。使用本工具時請遵循各圖資服務之使用條款。

## 授權

本專案採用 [MIT License](LICENSE) 授權。
