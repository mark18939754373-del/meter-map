# 電表地圖
離線抄表地圖。`app/` 是要發布的網站內容，不含任何電表資料；電表、照片、座標只存在使用者手機。
- 修改 `app/` 後，要把 `app/sw.js` 的 `VERSION` 加一，手機才會更新。
- 測試：`node --test tests/`；本機預覽：`node tools/serve.mjs`
- 更新地圖：刪除 `raw/osm.json` 後執行 `node tools/build-map.mjs`
- 地圖資料 © OpenStreetMap 貢獻者（ODbL）；地圖元件 MapLibre GL JS（BSD）
