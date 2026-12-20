import {
  COLORS,
  MAX_NAME_LENGTH,
  MAX_TEXT_LENGTH,
  POSITIONS,
  type CommentColor,
  type CommentPosition,
  type EventRoom,
} from "./room";

export { EventRoom } from "./room";

export interface Env {
  EVENT_ROOM: DurableObjectNamespace<EventRoom>;
  ASSETS: Fetcher;
}

const EVENT_ID_RE = /^\d{6}$/;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS, ...extra },
  });
}

/** 改行やタブを空白にまとめ、前後の空白を除き、上限の文字数で切る */
function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const oneLine = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return Array.from(oneLine).slice(0, max).join("");
}

function newEventId(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(100000 + (buf[0] % 900000));
}

function room(env: Env, id: string) {
  return env.EVENT_ROOM.get(env.EVENT_ROOM.idFromName(id));
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);

    // 投稿ページ: /e/123456
    if (parts[0] === "e") {
      return env.ASSETS.fetch(new Request(new URL("/post", url), request));
    }

    if (parts[0] !== "api") return new Response("Not Found", { status: 404 });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });

    // POST /api/events  イベントを作る
    if (parts.length === 2 && parts[1] === "events" && request.method === "POST") {
      const body = await readJson(request);
      const name = cleanText(body?.name, MAX_NAME_LENGTH);
      if (!name) return json({ error: "イベント名を入力してください" }, 400);
      for (let i = 0; i < 10; i++) {
        const id = newEventId();
        if (await room(env, id).init(name)) return json({ id, name }, 201);
      }
      return json({ error: "ID を発行できませんでした。もう一度試してください" }, 503);
    }

    if (parts[1] !== "events" || !parts[2] || !EVENT_ID_RE.test(parts[2])) {
      return json({ error: "Not Found" }, 404);
    }
    const id = parts[2];

    // GET /api/events/:id  イベント名を確かめる
    if (parts.length === 3 && request.method === "GET") {
      const meta = await room(env, id).info();
      return meta ? json({ id, name: meta.name }) : json({ error: "イベントが見つかりません" }, 404);
    }

    // POST /api/events/:id/comments  コメントを投稿する
    if (parts.length === 4 && parts[3] === "comments" && request.method === "POST") {
      const body = await readJson(request);
      const text = cleanText(body?.text, MAX_TEXT_LENGTH);
      if (!text) return json({ error: "コメントを入力してください" }, 400);
      const color: CommentColor = COLORS.includes(body?.color as CommentColor) ? (body!.color as CommentColor) : "white";
      const position: CommentPosition = POSITIONS.includes(body?.position as CommentPosition)
        ? (body!.position as CommentPosition)
        : "scroll";
      const clientId = typeof body?.clientId === "string" ? body.clientId.slice(0, 64) : "";
      const ip = request.headers.get("CF-Connecting-IP") ?? "local";
      const result = await room(env, id).post({ text, color, position, clientId: clientId || `ip:${ip}`, ip });
      if (result.ok) return json({ ok: true }, 201);
      const extra: Record<string, string> = result.retryAfterMs
        ? { "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) }
        : {};
      return json({ error: result.error, retryAfterMs: result.retryAfterMs }, result.status, extra);
    }

    // GET /api/events/:id/ws  オーバーレイアプリの WebSocket
    if (parts.length === 4 && parts[3] === "ws" && request.method === "GET") {
      return room(env, id).fetch(request);
    }

    return json({ error: "Not Found" }, 404);
  },
} satisfies ExportedHandler<Env>;
