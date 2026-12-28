// Thay cho thư viện undici khi chạy trên Cloudflare: ở đó fetch có sẵn đã tự giữ kết nối, không có Agent.
export class Agent {}
export const fetch = (url, { dispatcher, ...init } = {}) => globalThis.fetch(url, init);
