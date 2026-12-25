# webdav-hyperdrive（MySQL 版）

一個「假的」WebDAV 伺服器：對外講標準 WebDAV 協定（PROPFIND / GET / PUT / MKCOL / MOVE / COPY / DELETE / LOCK / UNLOCK），對內把所有檔案存進 **MySQL 8.0+**，連線走 Cloudflare Hyperdrive，binding 名稱是 `db`，driver 是 mysql2（`disableEval: true`，Workers 必需）。

## 架構

```
WebDAV client ──HTTPS──> Worker (src/index.ts)
                           │  auth → path 解析 → handler
                           │  Hyperdrive (binding: db, 關閉 query cache)
                           ▼
                         MySQL (InnoDB, utf8mb4_bin)
                           dav_nodes   檔案/目錄/staging 的 metadata，小檔 inline
                           dav_chunks  大檔分片，一片一列
                           dav_locks   虛擬鎖，key 是路徑
                           dav_mutex   每路徑一列的寫入互斥鎖
```

## 你要的功能，對應到哪裡

| 需求 | 實作 |
|---|---|
| 1. 檔案分片 | 大於 `INLINE_MAX_BYTES`（預設 256 KiB）強制分片，每片 `CHUNK_SIZE_BYTES`（預設 4 MiB）一列存 `dav_chunks`，每片有自己的 SHA-256。小文字檔直接 inline 在 `dav_nodes.inline_data`，一次查詢搞定。 |
| 2. 交易保護與原子寫入 | PUT 先串流寫進不可見的 staging 節點，全部完成後在**一個短交易**裡把 staging 翻成正式檔案、舊版退到垃圾桶。讀者永遠看到舊檔或新檔，不會看到寫一半的。MOVE/COPY/DELETE/MKCOL 也都是單一交易；同路徑寫入用 `dav_mutex` 的 row lock（`SELECT ... FOR UPDATE`）序列化。刻意不用 MySQL 的 `GET_LOCK`：它是 session 級的，漏放一次就會卡在 Hyperdrive 連線池裡。 |
| 3. 串流讀寫防爆記憶體 | 寫入：逐段讀 request body，緩衝上限就是一片（4 MiB），滿了就 flush 進 DB。讀取：`ReadableStream` 逐片 pull，Range 請求只抓涵蓋到的片。COPY 用 `INSERT ... SELECT` 在 DB 內複製，內容不進 Worker 記憶體。 |
| 4. 階層式路徑解析與防呆 | `src/path.ts`：逐 segment 解碼，拒絕 `..`、`%2F`、`%5C`、NUL/控制字元、超長檔名、過深路徑；收合重複斜線。PUT/MKCOL 父目錄不存在回 409，MOVE 不能搬進自己裡面，Destination 必須同源，根目錄不能刪/搬/覆寫。 |
| 5. 內容雜湊與變更偵測 | 上傳時串流算 SHA-256（同時算 MD5），存成強 ETag。支援 `If-Match` / `If-None-Match`（樂觀鎖）、條件 GET 回 304、驗證 client 送的 `X-Content-Sha256` / `Content-MD5`。內容沒變的 PUT 會偵測出來，保留舊節點（mtime/version 不動）直接回 204。 |
| 6. 虛擬鎖定與安全認證 | LOCK/UNLOCK/refresh，鎖存在 `dav_locks` 以路徑為 key，目標還不存在也能鎖（lock-null）；depth 0/infinity、timeout 上限 1 小時、寫入時檢查 `If` header 的 token，衝突回 423。認證：Basic Auth（密碼可存 SHA-256 而非明文）+ 可選唯讀帳號 + 可選 Bearer token；常數時間比對；沒設定帳密就全拒（fail closed）；非 HTTPS（localhost 除外）直接拒絕。 |
| 7. 自動清理過期無用檔案 | Cron 每小時（`src/cleanup.ts`）：過期鎖、超過 `STAGING_TTL_HOURS` 的殘留 staging 上傳、過期檔案（PUT 時帶 `X-Expires-At` 或 `X-Expire-After-Seconds`）、超過 `TRASH_RETENTION_DAYS` 的垃圾桶、孤兒 chunk。分批刪除，不會長時間鎖表。也可以手動 `POST /.well-known/webdav-cleanup` 立刻跑。 |
| 基本小文字檔 | inline 儲存，GET/PUT/PROPFIND 都是單次查詢；目錄用瀏覽器開會看到簡單 HTML 清單。 |

## MySQL 特別要注意的四件事

1. **`max_allowed_packet`**：mysql2 的 `query()` 是 client 端插值，4 MiB 的 chunk 在線上是約 8 MiB 的 hex。MySQL 8 預設 `max_allowed_packet=64M` 沒問題；如果你的 server 調小過，或你把 `CHUNK_SIZE_BYTES` 調大，確保 `max_allowed_packet` 至少是 chunk 的 3 倍，否則大檔 PUT 會直接斷。
2. **collation**：schema 全部用 `utf8mb4_bin`。MySQL 預設 collation 大小寫不敏感，不改的話 `A.txt` 和 `a.txt` 會被當成同一個檔案。
3. **沒有 partial index**：live 路徑的唯一性靠 `path_hash`（SHA-256）的 UNIQUE 索引，staging 和垃圾桶的 `path_hash` 是 NULL，NULL 之間不衝突，效果等同 partial index。查詢也走 `path_hash`，因為 TEXT 路徑本身建不了完整索引。
4. **時區**：連線會 `SET SESSION time_zone='+00:00'`，DB 裡的時間一律 UTC，和 JS 的 Date 對齊，不受 server 時區影響。

## 部署步驟

1. **準備 MySQL 8.0+**，跑 schema：
   ```bash
   mysql -h HOST -u USER -p DBNAME < migrations/0001_init.sql
   ```
2. **建 Hyperdrive，務必關閉 query cache**。WebDAV 的讀取（PROPFIND、鎖檢查）必須是即時的，Hyperdrive 預設會 cache SELECT 約 60 秒且寫入不會失效它，開著會看到過期目錄、鎖判斷錯誤：
   ```bash
   npx wrangler hyperdrive create webdav-db \
     --connection-string="mysql://user:pass@host:3306/dbname" \
     --caching-disabled
   ```
   把印出來的 id 填進 `wrangler.toml` 的 `[[hyperdrive]]`（binding 保持 `db`）。
3. **設定帳密**（密碼用 secret，不要寫進 toml）：
   ```bash
   npm install
   npx wrangler secret put WEBDAV_PASSWORD
   # 唯讀帳號（可選）：WEBDAV_READONLY_USERNAME 寫在 [vars]，密碼用 secret
   npx wrangler secret put WEBDAV_READONLY_PASSWORD
   ```
4. **部署**：
   ```bash
   npm run typecheck && npm test
   npm run deploy
   ```

本機開發：複製 `.dev.vars.example` 成 `.dev.vars`，在 `wrangler.toml` 取消註解 `local_connection_string` 指向本機 MySQL，然後 `npm run dev`。

## 快速驗證

```bash
export DAV=https://webdav-hyperdrive.<你的子網域>.workers.dev
export AUTH='webdav:你的密碼'

curl -u "$AUTH" -X PROPFIND -H 'Depth: 1' "$DAV/"
echo 'hello' | curl -u "$AUTH" -T - "$DAV/hello.txt"          # 小檔 inline
curl -u "$AUTH" "$DAV/hello.txt"
dd if=/dev/urandom bs=1M count=20 | curl -u "$AUTH" -T - "$DAV/big.bin"  # 自動分片
curl -u "$AUTH" -H 'Range: bytes=0-1023' "$DAV/big.bin" -o part.bin       # 串流 Range
curl -u "$AUTH" -X MKCOL "$DAV/docs"
curl -u "$AUTH" -X MOVE -H "Destination: $DAV/docs/hello.txt" "$DAV/hello.txt"
curl -u "$AUTH" -X POST "$DAV/.well-known/webdav-cleanup"      # 手動清理
curl -u "$AUTH" "$DAV/.well-known/webdav-health"
```

掛載成磁碟：Windows「連線網路磁碟機」、macOS Finder「連接伺服器」填 `https://...workers.dev/`，或用 rclone：

```bash
rclone config create mydav webdav url=https://...workers.dev vendor=other user=webdav pass=<obscured>
rclone ls mydav:
```

## 設定（wrangler.toml [vars]）

| 變數 | 預設 | 說明 |
|---|---|---|
| `CHUNK_SIZE_BYTES` | 4194304 | 分片大小，也是串流時記憶體緩衝上限（64 KiB–8 MiB） |
| `INLINE_MAX_BYTES` | 262144 | 小於等於此值 inline 存，大於強制分片 |
| `MAX_FILE_SIZE_BYTES` | 0 | 單檔上限，0 = 不限 |
| `STAGING_TTL_HOURS` | 6 | 殘留上傳清理門檻 |
| `TRASH_RETENTION_DAYS` | 7 | 刪除後保留天數，0 = 立刻硬刪 |
| `LOCK_DEFAULT_SECONDS` | 600 | LOCK 預設逾時 |
| `VERIFY_CHUNKS_ON_READ` | （未設） | 設 `1` 時讀取逐片驗 SHA-256，抓 DB 損壞，代價是 CPU |

## 誠實的限制

- **把檔案塞進 MySQL 本來就貴**：`LONGBLOB` 讓備份、複寫、buffer pool 都變重。這適合小到中型檔案、或「就是想用 DB 當檔案系統」的場景；大量大檔請用 R2，這支程式的價值在協定層和一致性，不在儲存成本。
- 刪除預設進垃圾桶保留 7 天，空間不會立刻釋放；要立刻釋放設 `TRASH_RETENTION_DAYS=0`。
- `dav_mutex` 每個寫過的路徑留一列，永遠不刪（刪了會破壞互斥保證）。一列很小，但路徑數量極多時它會跟著長。
- `PROPPATCH` 是 no-op（回 207 成功但不存自訂屬性），為了讓 Windows Explorer 之類的 client 不報錯；需要存自訂屬性要自己加表。
- 沒有 ACL / DeltaV / 版本歷史（只有 version 計數器和垃圾桶）。LOCK 是 advisory 性質：不守規矩的 client 帶著正確帳密還是能寫，鎖防的是正常 client 互相踩。
- COPY 一次最多 10000 個節點、PROPFIND infinity 最多回 5000 個，超過會截斷/報錯，避免單一請求無上限。
- Basic Auth 沒有內建 rate limit，請在 Cloudflare 儀表板對這個 Worker 的路由加一條 Rate Limiting rule 擋密碼爆破。
- Worker 的 request body 大小和執行時間受你的 Cloudflare 方案限制；超大檔上傳若被平台切斷，staging 會被 cleanup 清掉，舊檔不受影響。
