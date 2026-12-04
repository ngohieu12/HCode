# Auto Model Gateway (`model-gateway`)

Plugin gateway tích hợp trực tiếp trong **HCode** (không cần ứng dụng độc lập, pure Node.js ESM, không thêm dependency ngoài).

## Tính năng

- Khởi chạy HTTP gateway cục bộ trên `127.0.0.1` khi plugin được bật trong HCode (bảo vệ bằng bearer token theo phiên).
- Tự động đọc danh sách provider và model bạn đã cấu hình trong `~/.hcode/v2/provider_config.json`.
- Tự động đăng ký provider **`Auto Gateway`** (`hcode-gateway`) với model **`auto`** để chọn ngay trong khung chat HCode.
- Tự động chọn model theo 3 chiến lược:
  - **`smart` (mặc định):** phân loại nhanh ngữ cảnh/độ phức tạp (`vision`, `strong`, `balanced`, `fast`) và chọn model phù hợp nhất (hỗ trợ ghim model riêng cho từng nhóm hoặc tự suy luận).
  - **`priority`:** ưu tiên đúng thứ tự `providerOrder` / `modelOrder` trong `provider_config.json`, tự chuyển dự phòng khi lỗi.
  - **`round-robin`:** luân phiên đều qua các model khả dụng.
- Tự động **failover + cooldown** khi upstream trả lỗi `401`/`402`/`403`/`404`/`408`/`429`/`5xx`/`529` hoặc lỗi mạng trước khi bắt đầu stream.
- Hỗ trợ chuyển tiếp đa giao thức: `openai-chat-completions` (pass-through nguyên bản), `anthropic-messages`, và `openai-responses` (JSON & SSE streaming, gồm `text`, `thinking`/`reasoning_content`, và `tool_calls`).
- Cung cấp lệnh `/model-gateway:gateway` và các MCP tool:
  - `gateway_status` — xem cổng, trạng thái đăng ký provider, model khả dụng, cooldown & lịch sử định tuyến.
  - `gateway_set_strategy` — đổi chiến lược (`smart` / `priority` / `round-robin`), ghim model từng nhóm (`fastModel`, `balancedModel`, `strongModel`, `visionModel`) hoặc cooldown.
  - `gateway_preview_route` — kiểm tra thử `auto` sẽ chọn model nào cho một prompt (không tốn token).
  - `gateway_sync_provider` — đồng bộ lại provider `hcode-gateway` (`auto`) vào `provider_config.json` (tùy chọn đặt làm mặc định).
  - `gateway_remove_provider` — gỡ `hcode-gateway` khỏi `provider_config.json`.
  - `gateway_clear_cooldowns` — xóa trạng thái cooldown tạm thời của các model.
