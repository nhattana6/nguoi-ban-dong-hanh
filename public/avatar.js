// Trang /avatar: avatar nhép môi (Simli hoặc HeyGen LiveAvatar) + đúng đường giọng nói của trang /voice.
// Micro → STT ElevenLabs → /api/voice-turn (Claude + TTS trên máy chủ) → tiếng PCM gửi cho avatar phát kèm nhép môi.
// Mọi API key nằm ở máy chủ: trang chỉ nhận mã phiên dùng một lần từ /api/avatar-session và /api/voice-session.
import { SimliClient, LogLevel, Room, RoomEvent } from "/vendor/avatar-vendors.js";

const { VoiceCall } = window.VoiceCallLib || {};
const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

// ---------- Nhật ký chẩn đoán: chép các dòng "[Call]" của voice-call.js và dòng của trang này lên màn hình ----------
const logLines = [];
function addLog(level, args) {
  const text = args.map((a) => (typeof a === "string" ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(" ");
  if (!/\[(Call|Avatar)\]/.test(text)) return;
  logLines.push((level === "warn" ? "⚠ " : "") + text);
  if (logLines.length > 400) logLines.shift();
  const el = $("log"), line = document.createElement("div");
  if (level === "warn") line.className = "w";
  line.textContent = text;
  el.append(line);
  while (el.childNodes.length > 400) el.firstChild.remove();
  el.scrollTop = el.scrollHeight;
}
for (const level of ["log", "warn"]) {
  const orig = console[level].bind(console);
  console[level] = (...a) => { orig(...a); try { addLog(level, a); } catch {} };
}
const stamp = () => { const d = new Date(); return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, "0")} [Avatar]`; };
const log = (...a) => console.log(stamp(), ...a);
const warn = (...a) => console.warn(stamp(), ...a);
$("btn-copy-log").onclick = async () => {
  try { await navigator.clipboard.writeText(logLines.join("\n")); $("btn-copy-log").textContent = "Đã sao chép"; } catch { $("btn-copy-log").textContent = "Không sao chép được, hãy bôi đen để chép"; }
  setTimeout(() => ($("btn-copy-log").textContent = "Sao chép nhật ký"), 2000);
};

// ---------- Âm thanh ----------
// Đổi tần số lấy mẫu (nội suy tuyến tính), đủ tốt cho giọng nói.
function resample(pcm, from, to) {
  if (from === to) return pcm;
  const n = Math.floor((pcm.length * to) / from), out = new Int16Array(n), step = from / to;
  for (let i = 0; i < n; i++) {
    const x = i * step, j = Math.floor(x), f = x - j, a = pcm[j], b = j + 1 < pcm.length ? pcm[j + 1] : a;
    out[i] = a + (b - a) * f;
  }
  return out;
}
const bytesOf = (pcm) => new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
const concat = (a, b) => { const c = new Uint8Array(a.length + b.length); c.set(a); c.set(b, a.length); return c; };
const b64 = (a) => { let s = ""; for (let i = 0; i < a.length; i += 8192) s += String.fromCharCode(...a.subarray(i, i + 8192)); return btoa(s); };

// ---------- Avatar ----------
// Cả hai lớp có cùng giao diện cho VoiceCall: push(pcm, rate), end(), interrupt(), lead (giây avatar phát chậm hơn lúc nhận).
class SimliAvatar {
  constructor(onEnd) { this.onEnd = onEnd; this.pending = new Uint8Array(0); this.lead = 0.3; }
  get name() { return "Simli"; }
  async connect(info) {
    const client = (this.client = new SimliClient(info.sessionToken, $("video"), $("audio"), null, LogLevel.ERROR, "livekit"));
    client.on("error", (m) => this.onEnd("Simli báo lỗi: " + m));
    client.on("startup_error", (m) => this.onEnd("Simli không khởi động được: " + m));
    client.on("stop", () => this.onEnd(this.closing ? "" : "Simli đã kết thúc phiên."));
    client.on("speaking", () => log("Simli bắt đầu nói"));
    await client.start();
  }
  push(pcm, rate) {
    const a = concat(this.pending, bytesOf(resample(pcm, rate, 16000)));
    let i = 0;
    for (; i + 6000 <= a.length; i += 6000) this.client.sendAudioData(a.slice(i, i + 6000));
    this.pending = a.slice(i);
  }
  end() { const n = this.pending.length & ~1; if (n) this.client.sendAudioData(this.pending.slice(0, n)); this.pending = new Uint8Array(0); }
  interrupt() { this.pending = new Uint8Array(0); try { this.client.ClearBuffer(); } catch {} }
  close() { this.closing = true; try { this.client && this.client.stop(); } catch {} }
}

class LiveAvatar {
  constructor(onEnd, post) { this.onEnd = onEnd; this.post = post; this.pending = new Uint8Array(0); this.lead = 0.45; }
  get name() { return "LiveAvatar"; }
  async connect(info) {
    this.info = info;
    const room = (this.room = new Room({ adaptiveStream: true }));
    room.on(RoomEvent.TrackSubscribed, (track) => track.attach(track.kind === "video" ? $("video") : $("audio")));
    room.on(RoomEvent.Disconnected, () => this.onEnd(this.closing ? "" : "LiveAvatar đã ngắt phiên (hết thời gian Sandbox hoặc hết credit)."));
    await room.connect(info.livekitUrl, info.livekitToken);
    room.startAudio().catch(() => {});
    await new Promise((resolve, reject) => {
      const ws = (this.ws = new WebSocket(info.wsUrl));
      const timer = setTimeout(() => reject(new Error("LiveAvatar: quá 25 giây chưa sẵn sàng.")), 25000);
      ws.onmessage = (e) => {
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (m.type === "session.state_updated" && m.state === "connected") { clearTimeout(timer); resolve(); }
        else if (m.type === "session.state_updated" && m.state === "disconnected") this.onEnd(this.closing ? "" : "LiveAvatar đã kết thúc phiên.");
        else if (m.type === "agent.speak_started") log("LiveAvatar bắt đầu nói");
        else if (m.type === "error") warn("LiveAvatar:", m.error || m);
      };
      ws.onerror = () => { clearTimeout(timer); reject(new Error("LiveAvatar: không mở được kênh gửi âm thanh.")); };
    });
    this.keepAlive = setInterval(() => this._send({ type: "session.keep_alive" }), 60000);
  }
  _send(o) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(o)); }
  push(pcm, rate) {
    const a = concat(this.pending, bytesOf(resample(pcm, rate, 24000)));
    if (a.length >= 4800) { this._send({ type: "agent.speak", audio: b64(a) }); this.pending = new Uint8Array(0); } // gom ít nhất 0,1 giây
    else this.pending = a;
  }
  end() {
    if (this.pending.length) this._send({ type: "agent.speak", audio: b64(this.pending) });
    this.pending = new Uint8Array(0);
    this._send({ type: "agent.speak_end" });
  }
  interrupt() { this.pending = new Uint8Array(0); this._send({ type: "agent.interrupt" }); }
  close() {
    this.closing = true;
    clearInterval(this.keepAlive);
    try { this.ws && this.ws.close(); } catch {}
    try { this.room && this.room.disconnect(); } catch {}
    if (this.info) this.post("/api/avatar-stop", { sessionToken: this.info.sessionToken, sessionId: this.info.sessionId }).catch(() => {});
  }
}

// ---------- Lựa chọn ----------
const SIMLI_FACES = [
  ["Anna", "14c60d62-6ebf-424d-b626-1f4f91c33b04"], ["Sara", "f735e62c-dce7-4c0b-8e85-1c7e21774c45"],
  ["Mei", "084479bf-de7c-4df0-8d9c-5484193ecd27"], ["Claire", "5a83913c-411b-4afd-8432-b7d685e2aee6"],
  ["Kate", "c060fe44-9b14-43e8-b92c-83a0e230db11"], ["Elena", "80459b57-2d66-4ca7-8682-59e1c649bc53"],
  ["Zahra", "a6d08e06-038a-4b32-84ae-b02e0f0f1140"], ["Tina", "66d1f5af-9b9b-49e2-a97f-6f5f3d59a2d5"],
  ["Lina", "8b1a04c8-b548-452f-bf7f-04907ea9720f"], ["Sophie", "99126e69-c224-404c-9aed-80805c1c9a94"],
  ["Margaret", "1d032d8b-0cff-4156-9f0d-f001f0738d9c"], ["Lukas", "a36d66df-a23d-4569-996b-d0e990019857"],
  ["Mateo", "99767950-9d68-4783-a305-9118006d3363"], ["Jordan", "3dcb9c78-8822-4e6e-913f-b629c602524a"],
  ["Hank", "9fcd5739-bf66-49a5-b525-d02d7f0bc2fc"], ["Victor", "3bad681f-1b4a-4507-bc54-fbc675c191b7"],
];
const faceSel = $("simli-face");
SIMLI_FACES.forEach(([n, id]) => faceSel.append(new Option(n, id)));
faceSel.value = store.get("av.face", SIMLI_FACES[2][1]);
faceSel.onchange = () => store.set("av.face", faceSel.value);

function seg(id, key, def, onChange) {
  const btns = [...document.querySelectorAll(`#${id} button`)];
  let value = store.get(key, def);
  if (!btns.some((b) => b.dataset.value === value)) value = def;
  const apply = () => btns.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.value === value)));
  btns.forEach((b) => (b.onclick = () => { value = b.dataset.value; store.set(key, value); apply(); onChange && onChange(value); }));
  apply();
  return { get: () => value, btns };
}
const provider = seg("provider-seg", "av.provider", "simli", (v) => showProvider(v));
const lang = seg("lang-seg", "av.lang", "vi");
const region = seg("region-seg", "av.region", "bac", () => warmVoice());
const brain = seg("brain-seg", "av.brain", "fast");
const noise = seg("noise-seg", "av.noise", "medium");
$("address").value = store.get("av.address", "bác");
$("address").onchange = () => store.set("av.address", $("address").value);
$("user-name").value = store.get("av.name", "");
$("user-name").oninput = () => store.set("av.name", $("user-name").value.trim());
$("la-sandbox").checked = store.get("av.sandbox", "1") === "1";
$("la-sandbox").onchange = () => { store.set("av.sandbox", $("la-sandbox").checked ? "1" : "0"); $("la-avatar").disabled = $("la-sandbox").checked; };
function showProvider(v) {
  $("opt-simli").classList.toggle("hidden", v !== "simli");
  $("opt-liveavatar").classList.toggle("hidden", v !== "liveavatar");
}
showProvider(provider.get());

// ---------- Mã truy cập ----------
const urlCode = new URLSearchParams(location.search).get("code");
if (urlCode) store.set("accessCode", urlCode);
const accessCode = urlCode || store.get("accessCode", "");
const authHeaders = accessCode ? { "X-Access-Code": accessCode } : {};
if (accessCode) $("link-voice").href = "/voice?code=" + encodeURIComponent(accessCode);

function notice(text, info = false) {
  const n = $("notice");
  n.textContent = text;
  n.classList.toggle("info", info);
  n.classList.toggle("hidden", !text);
}
function warmVoice() {
  fetch("/api/voice-warm", { method: "POST", headers: { "Content-Type": "application/json", ...authHeaders }, body: JSON.stringify({ lang: "vi", region: region.get() }) }).catch(() => {});
}

(async () => {
  if (!VoiceCall) return notice("Chưa tải được thư viện giọng nói. Hãy tải lại trang.");
  try {
    const cfg = await (await fetch("/api/config", { headers: authHeaders })).json();
    if (cfg.accessOk === false) { $("btn-start").disabled = true; return notice("Đường dẫn chưa đúng. Hãy mở trang bằng đường dẫn đầy đủ có ?code=…"); }
    const missing = [cfg.hasVoiceKey === false && "ELEVENLABS_API_KEY", cfg.hasClaudeKey === false && "ANTHROPIC_API_KEY"].filter(Boolean);
    if (missing.length) { $("btn-start").disabled = true; return notice(`Máy chủ chưa có ${missing.join(" và ")}.`); }
    const off = [];
    if (cfg.hasSimliKey === false) { provider.btns[0].disabled = true; off.push("Simli (thiếu SIMLI_API_KEY)"); }
    if (cfg.hasLiveAvatarKey === false) { provider.btns[1].disabled = true; off.push("LiveAvatar (thiếu LIVEAVATAR_API_KEY)"); }
    if (off.length === 2) { $("btn-start").disabled = true; return notice("Máy chủ chưa có API key của nhà cung cấp avatar nào. Người quản lý cần thêm SIMLI_API_KEY hoặc LIVEAVATAR_API_KEY rồi deploy lại."); }
    if (off.length) {
      notice("Tạm chưa dùng được: " + off.join(", ") + ".", true);
      const ok = provider.btns.find((b) => !b.disabled);
      if (ok && provider.get() !== ok.dataset.value) ok.click();
    }
    warmVoice();
    if (cfg.hasLiveAvatarKey) loadLiveAvatars();
  } catch { /* vẫn cho thử */ }
})();

async function loadLiveAvatars() {
  const sel = $("la-avatar");
  try {
    const { avatars = [] } = await (await fetch("/api/avatar-list", { headers: authHeaders })).json();
    sel.innerHTML = "";
    avatars.forEach((a) => sel.append(new Option(a.name, a.id)));
    if (!avatars.length) sel.append(new Option("Không tải được danh sách", ""));
    sel.value = store.get("av.laAvatar", sel.value);
    sel.onchange = () => store.set("av.laAvatar", sel.value);
  } catch { sel.innerHTML = '<option value="">Không tải được danh sách</option>'; }
  sel.disabled = $("la-sandbox").checked;
}

// ---------- Cuộc trò chuyện ----------
let conv = null, avatar = null, starting = false, callNo = 0, timerId = 0, rafId = 0, micDb = -100, mode = "idle", muted = false;
const lat = [];
const sec = (ms) => (ms / 1000).toFixed(2);

function setMode(m, text) {
  mode = m;
  $("stage").dataset.mode = m;
  $("status").classList.toggle("hidden", m === "idle");
  $("status-text").textContent = text || "";
}
function refreshStatus() {
  const who = lang.get() === "en" ? "" : ` ${$("address").value}`;
  if (muted) return setMode(mode, "Đã tắt micro");
  if (mode === "speaking") setMode("speaking", "Đang nói…");
  else if (mode === "thinking") setMode("thinking", "Đang nghĩ…");
  else if (mode === "listening") setMode("listening", `Đang nghe${who} nói…`);
}
function caption(text) { $("caption").textContent = text || ""; $("caption").classList.toggle("hidden", !text); }
function addMsg(role, text) {
  if (!text) return;
  $("transcript-empty").classList.add("hidden");
  const last = $("transcript").lastElementChild;
  if (role === "ai" && last && last.classList.contains("ai") && last.dataset.open === "1") { last.lastChild.textContent += " " + text; }
  else {
    if (last) last.dataset.open = "0";
    const div = document.createElement("div"), b = document.createElement("b");
    div.className = "msg " + role; div.dataset.open = "1";
    b.textContent = role === "user" ? "Bạn" : "AI";
    div.append(b, document.createTextNode(text));
    $("transcript").append(div);
  }
  $("transcript").scrollTop = $("transcript").scrollHeight;
}
function showLatency(d) {
  if (!d) return;
  lat.push(d.total);
  $("l-total").textContent = sec(d.total);
  $("l-stt").textContent = sec(d.stt + (d.resend || 0));
  $("l-claude").textContent = sec(d.claude);
  $("l-tts").textContent = sec(d.tts);
  $("l-other").textContent = sec(d.other);
  const avg = lat.reduce((a, b) => a + b, 0) / lat.length;
  $("l-summary").textContent = `Trung bình: ${sec(avg)} s · Nhanh nhất: ${sec(Math.min(...lat))} s · Số lượt: ${lat.length}`;
}
function loop() {
  $("meter-bar").style.width = Math.max(0, Math.min(100, ((micDb + 70) / 50) * 100)) + "%";
  rafId = requestAnimationFrame(loop);
}

async function start() {
  if (starting || conv) return;
  starting = true; muted = false;
  const no = ++callNo;
  notice("");
  lat.length = 0; ["l-total", "l-stt", "l-claude", "l-tts", "l-other"].forEach((id) => ($(id).textContent = "–"));
  $("l-summary").textContent = "Trung bình: – · Nhanh nhất: – · Số lượt: 0";
  $("transcript").querySelectorAll(".msg").forEach((m) => m.remove());
  $("btn-start").classList.add("hidden"); $("call-buttons").classList.remove("hidden");
  $("btn-mic").textContent = "Tắt micro"; $("btn-mic").disabled = true;
  $("placeholder").innerHTML = "<p>Đang kết nối avatar…</p>"; $("placeholder").classList.remove("hidden");
  setMode("thinking", "Vui lòng bấm “Cho phép” để dùng micro");

  const base = { lang: lang.get(), name: $("user-name").value.trim(), address: $("address").value, region: region.get(), brain: brain.get() };
  const post = (path, extra, signal) => fetch(path, {
    method: "POST", signal, keepalive: path === "/api/voice-metric" || path === "/api/avatar-stop",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({ ...base, ...extra }),
  });
  const json = async (r) => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.message || `Máy chủ trả lỗi ${r.status}`); return j; };

  // AudioContext phải tạo ngay trong lúc bấm nút, nếu không iPhone sẽ chặn tiếng.
  let ctx = null, stream = null;
  try {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    ctx.resume();
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: noise.get() !== "strong" } });
  } catch {
    if (ctx) ctx.close().catch(() => {});
    if (no === callNo) finish("Trình duyệt đang chặn micro. Bấm biểu tượng ổ khóa cạnh địa chỉ trang, cho phép micro rồi thử lại.");
    return;
  }
  const abandon = () => { stream.getTracks().forEach((t) => t.stop()); ctx.close().catch(() => {}); };
  if (no !== callNo) return abandon();

  setMode("thinking", "Đang kết nối…");
  const which = provider.get();
  const t0 = performance.now(), ms = () => Math.round(performance.now() - t0) + " ms";
  try {
    // Mở phiên giọng nói và phiên avatar cùng lúc để đỡ chờ.
    const sandbox = $("la-sandbox").checked;
    const [session, info] = await Promise.all([
      post("/api/voice-session").then(json).then((s) => { log(`Phiên giọng nói sẵn sàng sau ${ms()}`); return s; }),
      post("/api/avatar-session", { provider: which, faceId: faceSel.value, sandbox, avatarId: $("la-avatar").value }).then(json),
    ]);
    if (no !== callNo) return abandon();
    log(`Có mã phiên ${which} sau ${ms()}`);
    const onEnd = (why) => { if (avatar && avatar.closing) return; if (no === callNo) { warn("Avatar dừng:", why || "không rõ lý do"); finish(why || "Avatar đã dừng."); } };
    avatar = which === "liveavatar" ? new LiveAvatar(onEnd, post) : new SimliAvatar(onEnd);
    await avatar.connect(info);
    if (no !== callNo) { avatar.close(); return abandon(); }
    log(`Avatar ${avatar.name} đã lên hình sau ${ms()}`);
    $("placeholder").classList.add("hidden");
    $("badge").textContent = avatar.name + (session.voiceFallback ? " · giọng tạm thay thế" : "");
    $("badge").classList.remove("hidden"); $("timer").classList.remove("hidden"); $("meter").classList.remove("hidden");

    const maxSeconds = Math.min(session.maxSeconds || 600, info.maxSeconds || 300);
    let turnNo = 0;
    conv = new VoiceCall({
      ctx, stream, session, post, noise: noise.get(), sink: avatar,
      on: {
        ready() {
          const startAt = Date.now();
          timerId = setInterval(() => {
            const s = Math.floor((Date.now() - startAt) / 1000);
            $("timer").textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
            if (s >= maxSeconds) finish("Đã hết thời gian của phiên avatar. Bấm Bắt đầu để trò chuyện tiếp.", true);
          }, 500);
          $("btn-mic").disabled = false;
          mode = "listening"; refreshStatus();
        },
        mode(m) { mode = m; if (m === "listening") caption(""); refreshStatus(); },
        message(role, text) { addMsg(role === "user" ? "user" : "ai", text); caption(role === "user" ? "" : text); },
        caption(text) { if (mode !== "speaking") caption(text); },
        latency: showLatency,
        metric(m) { post("/api/voice-metric", { callId: session.callId, turn: ++turnNo, metric: m }).catch(() => {}); },
        level(db) { micDb = db; },
        fail(message) { finish((message ? message + " " : "") + "Kết nối bị gián đoạn, hãy thử lại."); },
      },
    });
    if (brain.get() === "smart") conv.silentMs = 8000;
    rafId = requestAnimationFrame(loop);
    await conv.start();
  } catch (e) {
    if (no !== callNo) return;
    warn("Không bắt đầu được:", e.message || e);
    if (!conv) abandon();
    finish(String((e && e.message) || e));
  } finally {
    if (no === callNo) starting = false;
  }
}

function finish(message, info = false) {
  callNo++; starting = false;
  clearInterval(timerId); cancelAnimationFrame(rafId);
  const c = conv, a = avatar;
  conv = null; avatar = null;
  if (c) c.stop();
  if (a) a.close();
  $("video").srcObject = null;
  setMode("idle"); caption("");
  $("placeholder").innerHTML = "<p>Bấm <b>Bắt đầu trò chuyện</b> để gọi lại.</p>"; $("placeholder").classList.remove("hidden");
  $("badge").classList.add("hidden"); $("timer").classList.add("hidden"); $("meter").classList.add("hidden");
  $("btn-start").classList.remove("hidden"); $("call-buttons").classList.add("hidden");
  if (message) notice(message, info);
}

$("btn-start").onclick = start;
$("btn-stop").onclick = () => finish("");
$("btn-mic").onclick = () => {
  if (!conv) return;
  muted = !muted;
  conv.setMuted(muted);
  $("btn-mic").setAttribute("aria-pressed", String(muted));
  $("btn-mic").textContent = muted ? "Bật micro" : "Tắt micro";
  refreshStatus();
};
window.addEventListener("pagehide", () => finish(""));
