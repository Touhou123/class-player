// 部署前要換：Google Cloud Console → API 和服務 → 憑證 → OAuth 用戶端 ID（網頁應用程式）。
// 設定方式見 README.md〈OAuth 用戶端〉。
window.APP_CONFIG = {
  CLIENT_ID: '59574923202-nfjp61qdvlp5vik5a2idivp3pb8clkiu.apps.googleusercontent.com',
  DRIVE_ROOT_NAME: '教學動畫備份',   // Drive 裡放成片的資料夾名稱
  EXTRA_ROOTS: [                     // 另外要讀的資料夾，只讀 only 列的那幾個（分科的片放在這裡）
    { name: '教學動畫備份_rclone (1)', only: ['高中物理分科', '高中化學分科'] }
  ],
  HIDE_UNLISTED: ['高數乙-'],        // 檔名這樣開頭、又還沒排進目錄的片不顯示（整本還沒上架）
  MAP_MAX_AGE_HOURS: 12              // 影片清單超過幾小時、且登入還有效時，開 App 自動重掃
};
