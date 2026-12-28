// Địa chỉ ngắn https://nguoi-ban-dong-hanh.pages.dev: chuyển nguyên mọi yêu cầu về app chính (wrangler.jsonc ở thư mục gốc).
// App chính deploy lại thì địa chỉ này tự có bản mới, không phải deploy ở đây.
export const onRequest = ({ request, env }) => env.APP.fetch(request);
