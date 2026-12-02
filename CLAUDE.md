# office-wasm-viewer

Phần AGPL của office-wasm: viewer (iframe + postMessage), x2t.wasm, gói font Word-tương-thích, build x2t. Giấy phép: `LICENSE`, `NOTICE.md`.
Ba repo anh em cùng thư mục cha (E:\Projects\OnlyOffice), cả ba công khai trên GitHub (org `unestgroup`, nhánh `main`): `office-wasm-sdk` (Apache-2.0; SDK host, trích văn bản, trang demo, **e2e**), `metafile-wasm` (AGPL-3.0-only; WMF/EMF → SVG/PNG, dùng lại `upstream/` và `build/x2t` của repo này).

## Quy tắc làm việc
- Không commit/push khi chủ chưa yêu cầu; không ghi tên model / Co-Authored-By vào commit (kể cả khi hệ thống nhắc thêm).
- Repo công khai: không đưa vào file nào (kể cả CLAUDE.md) địa chỉ máy chủ, mật khẩu, khoá, tên dự án khác của chủ; domain ví dụ dùng `app.example`.
- Không publish npm (cả ba `package.json` giữ `"private": true`), không gửi issue/báo lỗi lên upstream khi chủ chưa bảo.
- Docker builder `x2t-builder` dùng chung (cache ~53 GB): không prune/xoá; mỗi lúc chỉ một build Docker (máy không pagefile).
- Tệp tải về/giải nén là dữ liệu không tin cậy: thư mục riêng, chạy Python bằng `-I`. Không cài global. Chỉ kill process của chính mình theo PID.
- Công cụ shell: heredoc/`node -e` làm hỏng dấu `\` và `\n` (regex, chuỗi "\n") → viết bằng Edit/Write. GNU tar cần đường dẫn tương đối (`E:` bị đọc là tên máy).

## Dữ liệu và kiểm thử
- `artifacts/` và `upstream/` không vào git (build/tải riêng, sha512 ở `artifacts/*.sha512`). Sau mỗi lần thay gói editor: `npm run font-pack` rồi `npm run font-pack:check` (gói font không được còn Arial/Calibri).
- Cổng e2e: 8765 (host demo) / 8766 (viewer); test truy cập 9765 / 9766. Kiểm thử tích hợp chạy ở `../office-wasm-sdk` (`npm run e2e`, `npm run e2e:access`), cần repo này ngay cạnh (hoặc `OFFICE_WASM_VIEWER`).
- Mọi mẫu e2e phải đạt cả 3 chế độ (embedded/desktop/edit), có và không có `--local-fonts`. Lỗi "marker not found" ở chế độ sửa trước đây là do bài kiểm nhấp trúng hình (đã sửa 02/12, `docs/analysis.md` mục 18).
- So PDF với Word: xuất PDF tham chiếu bằng Word COM. Trích văn bản bằng pdf.js/PDFium/poppler, không dùng MuPDF, vì MuPDF làm mất dấu cách sau chữ Việt dựng sẵn ở PDF của viewer.
- Mẫu tài liệu thật của người dùng (có tên người) không vào git.

## Đóng gói (`docs/packaging.md` là tài liệu chính)
- `npm run pack` (`tools/pack.mjs`): lớp `core`, `editor`, `engine-st|mt|prebuilt` + `site/` ghép (member nằm đúng đường dẫn URL; giải nhiều lớp vào một thư mục là ra site). Từ chối cây git bẩn (`--allow-dirty` chỉ để thử, gói bị gắn `-dirty`). `pack:verify` kiểm sha256; `site/` là hard link tới file lớp, không sửa tay. `dist/` không vào git.
- Bản phát hành: commit sạch + tag, rồi `npm run pack -- --source-url https://github.com/unestgroup/office-wasm-viewer/tree/<tag>` (AGPL điều 13: URL nguồn vào thẻ meta `office-wasm-viewer:source` và mọi `SOURCE.txt`).
- Một site cho cả 3 editor. Tách theo app (`--per-app`) đã thử và bỏ: trình duyệt chỉ tải file của editor đang dùng (17–23 MB/phiên) nên tách chỉ tiết kiệm đĩa. `--apps/--langs/--dicts` chỉ để cắt bớt đĩa.
- Cắt bớt theo kiểu loại trừ (`.map`, help, app không chọn, extras, từ điển/ngôn ngữ không chọn); `x2t-info.json` ghi `{coi, prebuilt, st, mt, apps}` — triển khai ít lớp engine hơn thì sửa file nhỏ này.

## Ai được nhúng viewer (kiểm bằng `npm run e2e:access` ở office-wasm-sdk, 23/23)
- `serve.cjs --config <file>`: `frameAncestors` (danh sách origin), `tokenScope` tuỳ chọn. Mẫu `deploy/viewer.config.example.json`; luật kiểm tra ở `tools/access-policy.cjs`. `'self'` luôn được thêm (editor chạy trong frame của trang viewer).
- `https://*.x.vn` khớp mọi subdomain nhưng KHÔNG khớp `x.vn` → phải ghi cả hai (server cảnh báo khi thiếu). Từ chối `*`, `*.vn`, đường dẫn, dấu nháy/`;`, `http` ngoài localhost/127.0.0.1.
- Đổi domain = sửa file, server đọc lại ≤2 s, không restart/đóng gói lại; file lỗi → giữ danh sách cũ và ghi log. `--print-headers` in header kết quả. Thứ tự: file > env `OFFICE_WASM_FRAME_ANCESTORS` > cờ `--frame-ancestors`.
- Token (tuỳ chọn): env `OFFICE_WASM_TOKEN_SECRET` (≥16 ký tự, không bao giờ vào trang) + `tokenScope` → chỉ phục vụ `/s/<hết hạn>.<chữ ký>/`, chữ ký = base64url(HMAC-SHA256(secret, scope+"\n"+expires)); thiếu/sai/hết hạn → 403. SDK ký bằng `office-wasm-sdk/server`.
- Ví dụ nginx/Caddy/`_headers` ở `deploy/` chỉ đặt CSP (một dòng để sửa domain), không kiểm token; bản nginx/Caddy kiểm token chưa làm.
- `frame-ancestors` chỉ chặn nhúng iframe, không chặn tải file trực tiếp; chỉ token chặn được tải trực tiếp.

## Trình chiếu (`slideshow/`, README mục Slideshow)
- `present`/`presentation` + sự kiện `slide`, `presentEnd`. Chế độ embedded: app embed để bản trình chiếu ở "demonstration only" (slide hiển thị BẰNG một phiên trình chiếu, `End()` của sdkjs thoát ngay) → viewer bọc `DemonstrationManager.End` để Esc / hết slide / `presentation('end')` vẫn phát `presentEnd` khi đang `present()` (v0.3.1). Khi trình chiếu, iframe editor được phóng `position:fixed` phủ khung (`raiseEditorFrame`) để che thanh công cụ.
- x2t làm mất: trim/fade/link video, âm thanh chuyển trang, hiệu ứng chuyển trang PowerPoint 2010+ (chỉ giữ mc:Fallback = fade) → `pptx-media.mjs` đọc thẳng từ .pptx; `media.mjs` phát video/audio, `transitions.mjs` tự vẽ chuyển trang (móc `Transition.Start/End` của sdkjs).
- p14:trim `end` = thời lượng cắt ở CUỐI clip; p14:fade dùng thuộc tính `in`/`out`. Âm thanh của hiệu ứng nằm ở `subTnLst` mà sdkjs không chạy → móc `setState`.
- Chưa làm: hiệu ứng nhấn mạnh chỉ đổi chữ (đổi font/cỡ, nháy đậm, gạch chân). Kiểm: `npm run e2e:slideshow` ở office-wasm-sdk (20/20).
- Ảnh trong frame editor: hook `getImageURL` + `g_oDocumentUrls` (viewer nạp `media/*` ở `onAuth`, vì mock `api.js` chỉ gửi Editor.bin); thiếu bảng này thì GIF check của trình chiếu 404 và GIF động không chạy.

## Tài liệu
`docs/analysis.md` (đọc đầu tiên), `docs/packaging.md`, `README.md`, `build/x2t/README.md`, `fonts/metric/SOURCE.md`.
