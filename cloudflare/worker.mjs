// Điểm vào cho Cloudflare. Trang web trong public/ do Cloudflare phục vụ thẳng, chỉ /api/... mới tới đây (xem wrangler.jsonc).
// Phần xử lý chạy trong một Durable Object vì Workers gói miễn phí chỉ có 10 ms CPU mỗi yêu cầu, không đủ để chuyển tiếp âm thanh.
import { DurableObject } from "cloudflare:workers";
import handler from "../netlify/functions/api.mjs"; // cùng bộ chuyển Request/Response với Netlify

export class CompanionApp extends DurableObject {
  fetch(request) { return handler(request); }
}

export default {
  fetch(request, env) {
    // Một đối tượng dùng chung cho cả app: giữ sẵn kết nối, và giới hạn số lượt mỗi giờ được đếm đúng.
    // Vị trí chỉ được chọn ở lần tạo đầu tiên. Muốn đặt lại chỗ khác thì đổi tên "main".
    const id = env.APP.idFromName("main");
    return env.APP.get(id, { locationHint: "apac-se" }).fetch(request);
  },
};
