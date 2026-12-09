// 潜水艦人狼 通信サーバー（Cloudflare Worker + Durable Object）
// ルーム1つ = Durable Object 1つ。WebSocketで presence（位置・名前など）とイベントを中継します。
import { DurableObject } from "cloudflare:workers";

const ROOM_PATH = /^\/ws\/([a-z0-9]{4,12})$/;
const MAX_PEERS = 24;   // 1ルームの同時接続数（ゲーム側の上限は20人）
const MAX_MSG = 16384;  // 受信1通の最大バイト数
const MAX_PRES = 8192;  // 1人分の presence の最大サイズ
const RESUME_MS = 3000; // 切断後、この時間内なら同じ人として復帰できる
const IDLE_MS = 25000;  // この時間まったく通信がなければ切断扱い
const RATE_MAX = 150;   // 1接続あたり1秒間の受信上限

const same = (a, b) => {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
};
const newId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => (b % 36).toString(36)).join("");

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const m = ROOM_PATH.exec(url.pathname);
    if (!m) return new Response("Not found", { status: 404 });
    if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    // 他サイトのページからの接続を拒否（同じホスト名からのみ許可）
    const origin = req.headers.get("Origin");
    if (origin) {
      let host = "";
      try { host = new URL(origin).host; } catch {}
      if (host !== url.host) return new Response("Forbidden", { status: 403 });
    }
    return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req);
  },
};

export class Room extends DurableObject {
  sessions = new Map(); // peerId -> { id, token, ws|null, pres, last, gone }
  sweepTimer = 0;

  fetch() {
    const pair = new WebSocketPair();
    const server = pair[1];
    server.accept();
    this.attach(server);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  attach(ws) {
    const st = { s: null, n: 0, t: Date.now() };
    const timer = setTimeout(() => { if (!st.s) { try { ws.close(4400, "hello"); } catch {} } }, 5000);
    ws.addEventListener("message", (e) => this.onMsg(ws, st, e.data));
    ws.addEventListener("close", (e) => {
      clearTimeout(timer);
      if (st.s) this.drop(st.s, ws);
      // 相手のcloseに返事をして接続を完全に閉じる（予約コードは1000に置き換え）
      const c = e && e.code;
      try { ws.close(c >= 1000 && c <= 4999 && c !== 1005 && c !== 1006 && c !== 1015 ? c : 1000); } catch {}
    });
    ws.addEventListener("error", () => { try { ws.close(1011); } catch {} });
  }

  tx(ws, msg) { try { ws.send(JSON.stringify(msg)); } catch {} }

  bcast(msg, except) {
    const text = JSON.stringify(msg);
    for (const o of this.sessions.values()) {
      if (o !== except && o.ws) { try { o.ws.send(text); } catch {} }
    }
  }

  live() { let n = 0; for (const o of this.sessions.values()) if (o.ws) n++; return n; }

  drop(s, ws) {
    if (s.ws !== ws) return;
    s.ws = null;
    s.gone = Date.now();
    this.bcast({ t: "leave", p: s.id }, s);
  }

  onMsg(ws, st, raw) {
    const now = Date.now();
    if (now - st.t > 1000) { st.t = now; st.n = 0; }
    if (++st.n > RATE_MAX) { try { ws.close(4429, "rate"); } catch {} return; }
    if (typeof raw !== "string" || raw.length > MAX_MSG) { try { ws.close(1009, "size"); } catch {} return; }
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object") return;

    if (!st.s) {
      if (m.t === "hello") this.hello(ws, st, m);
      else { try { ws.close(4400, "hello"); } catch {} }
      return;
    }
    const s = st.s;
    if (s.ws !== ws) return; // 置き換えられた古い接続からのメッセージは無視
    s.last = now;

    if (m.t === "ping") return this.tx(ws, { t: "pong" });

    if (m.t === "pres") {
      const d = m.d;
      if (!d || typeof d !== "object" || Array.isArray(d)) return;
      // ホスト（h:1）は同時に1人だけ。すでに別の接続中のホストがいれば拒否する
      if (d.h === 1) {
        for (const o of this.sessions.values()) {
          if (o !== s && o.ws && o.pres.h === 1) { delete d.h; this.tx(ws, { t: "deny", k: "h" }); break; }
        }
      }
      const next = Object.assign({}, s.pres, d);
      if (Object.keys(next).length > 24 || JSON.stringify(next).length > MAX_PRES) return;
      s.pres = next;
      this.bcast({ t: "pres", p: s.id, d }, s);
      return;
    }

    if (m.t === "emit") {
      if (typeof m.topic !== "string" || m.topic.length > 24) return;
      this.bcast({ t: "ev", topic: m.topic, p: s.id, d: m.d }, null); // 送信者本人にも返す
    }
  }

  hello(ws, st, m) {
    const key = this.env.PASSPHRASE; // 設定されていれば合言葉を要求
    if (key && !same(typeof m.k === "string" ? m.k : "", String(key))) {
      this.tx(ws, { t: "err", code: "auth" });
      try { ws.close(4401, "auth"); } catch {}
      return;
    }
    const now = Date.now();
    this.sweep();

    let s = typeof m.peer === "string" ? this.sessions.get(m.peer) : undefined;
    if (s && !(typeof m.token === "string" && same(m.token, s.token) && (s.ws || now - s.gone <= RESUME_MS))) s = undefined;

    let announce = true;
    if (s) {
      if (s.ws && s.ws !== ws) { // 古い接続が残っていたら置き換える（他の人には「退出」を見せない）
        const old = s.ws;
        s.ws = null;
        announce = false;
        try { old.close(4000, "replaced"); } catch {}
      }
    } else {
      if (this.live() >= MAX_PEERS) {
        this.tx(ws, { t: "err", code: "full" });
        try { ws.close(4403, "full"); } catch {}
        return;
      }
      let id;
      do { id = newId(); } while (this.sessions.has(id));
      s = { id, token: crypto.randomUUID(), ws: null, pres: {}, last: now, gone: 0 };
      this.sessions.set(id, s);
    }
    s.ws = ws;
    s.last = now;
    s.gone = 0;
    st.s = s;

    const peers = [];
    for (const o of this.sessions.values()) if (o !== s && o.ws) peers.push({ peer: o.id, presence: o.pres });
    this.tx(ws, { t: "welcome", peer: s.id, token: s.token, peers });
    if (announce) this.bcast({ t: "join", p: s.id, d: s.pres }, s);

    if (!this.sweepTimer) this.sweepTimer = setInterval(() => this.sweep(), 5000);
  }

  sweep() {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (s.ws) {
        if (now - s.last > IDLE_MS) { const ws = s.ws; try { ws.close(4408, "idle"); } catch {} this.drop(s, ws); }
      } else if (now - s.gone > RESUME_MS) {
        this.sessions.delete(id);
      }
    }
    if (!this.sessions.size && this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = 0; }
  }
}
