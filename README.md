# 揮桿教練 Golf Swing Coach（網頁原型）

手機瀏覽器即時高爾夫揮桿分析：鏡頭即時姿勢偵測（MediaPipe Pose，全部在手機上運算）、自動切出每一桿（準備、上桿、頂點、下桿、擊球、收桿）、語音回饋、慢動作重播、與職業選手影片或自己的最佳一桿並排比較。可選擇填入 Anthropic API key 取得 Claude 的教練建議。

## 使用
1. 用 https 網址（GitHub Pages）在手機開啟，允許相機。
2. 手機架腳架，正面拍攝看得到全身（或在設定改成側面）。
3. 按「開始即時教練」，擺好準備姿勢聽到「嗶」一聲後揮桿。

## 檔案
- `index.html`、`app.js`：介面與鏡頭流程
- `analysis.js`：揮桿偵測狀態機與動作指標（純邏輯）
- `vendor/`：@mediapipe/tasks-vision 1.3.0、@anthropic-ai/sdk（打包成瀏覽器 ESM）
- `models/`：MediaPipe pose landmarker lite / full

參考範圍為教學常用的概略值，單鏡頭估算的角度有誤差，適合看趨勢。
