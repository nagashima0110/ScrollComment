import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";

/** 投稿1件の文字数上限（コードポイント単位） */
export const MAX_TEXT_LENGTH = 180;
/** イベント名の文字数上限 */
export const MAX_NAME_LENGTH = 40;
/** 同じ端末から連続投稿できる最短間隔 */
const CLIENT_MIN_INTERVAL_MS = 2000;
/** 同じ IP からの投稿上限（会場 Wi-Fi は多人数で1つの IP を共有するので緩めにする） */
const IP_WINDOW_MS = 10_000;
const IP_MAX_IN_WINDOW = 600;
/** イベントのデータを自動で消すまでの日数 */
const EVENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 投稿で選べる色。投稿ページとオーバーレイも同じキーを使う */
export const COLORS = ["white", "red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"] as const;
export type CommentColor = (typeof COLORS)[number];

/** 表示位置：流れる（ニコニコの naka）／上に固定（ue）／下に固定（shita） */
export const POSITIONS = ["scroll", "top", "bottom"] as const;
export type CommentPosition = (typeof POSITIONS)[number];

export interface EventMeta {
  name: string;
  createdAt: number;
}

export type PostResult =
  | { ok: true }
  | { ok: false; status: number; error: string; retryAfterMs?: number };

/**
 * 1イベント = 1インスタンス。
 * 投稿を受け付け、つながっているオーバーレイアプリ全部へ WebSocket で配る。
 * WebSocket はハイバネーション API を使うので、投稿がない間は処理時間の枠をほとんど使わない。
 */
export class EventRoom extends DurableObject<Env> {
  private meta: EventMeta | null = null;
  private lastPostByClient = new Map<string, number>();
  private ipWindows = new Map<string, { start: number; count: number }>();
  private seq = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // アプリからの ping には、インスタンスを起こさずに自動で pong を返す
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      this.meta = (await ctx.storage.get<EventMeta>("meta")) ?? null;
    });
  }

  /** イベントを作る。同じ ID がすでに使われていたら false */
  async init(name: string): Promise<boolean> {
    if (this.meta) return false;
    this.meta = { name, createdAt: Date.now() };
    await this.ctx.storage.put("meta", this.meta);
    await this.ctx.storage.setAlarm(Date.now() + EVENT_TTL_MS);
    return true;
  }

  async info(): Promise<EventMeta | null> {
    return this.meta;
  }

  async post(input: {
    text: string;
    color: CommentColor;
    position: CommentPosition;
    clientId: string;
    ip: string;
  }): Promise<PostResult> {
    if (!this.meta) return { ok: false, status: 404, error: "イベントが見つかりません" };

    const now = Date.now();

    const last = this.lastPostByClient.get(input.clientId);
    if (last !== undefined && now - last < CLIENT_MIN_INTERVAL_MS) {
      return {
        ok: false,
        status: 429,
        error: "少し待ってから投稿してください",
        retryAfterMs: CLIENT_MIN_INTERVAL_MS - (now - last),
      };
    }

    const win = this.ipWindows.get(input.ip);
    if (win && now - win.start < IP_WINDOW_MS) {
      if (win.count >= IP_MAX_IN_WINDOW) {
        return { ok: false, status: 429, error: "投稿が混み合っています。少し待ってください", retryAfterMs: IP_WINDOW_MS - (now - win.start) };
      }
      win.count++;
    } else {
      this.ipWindows.set(input.ip, { start: now, count: 1 });
    }

    this.lastPostByClient.set(input.clientId, now);
    this.pruneMaps(now);

    const message = JSON.stringify({
      type: "comment",
      id: `${now.toString(36)}-${(this.seq++).toString(36)}`,
      text: input.text,
      color: input.color,
      position: input.position,
      at: now,
    });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
      } catch {
        // 切れかけの接続は無視する（次の close で片付く）
      }
    }
    return { ok: true };
  }

  /** オーバーレイアプリからの WebSocket 接続 */
  async fetch(request: Request): Promise<Response> {
    if (!this.meta) return new Response("イベントが見つかりません", { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket で接続してください", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ type: "hello", event: this.meta }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(): Promise<void> {
    // アプリから送られてくるのは ping だけで、自動応答で処理済み
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // すでに閉じている
    }
  }

  /** 期限が来たらイベントのデータを全部消す */
  async alarm(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1000, "event expired");
      } catch {
        // 無視
      }
    }
    await this.ctx.storage.deleteAll();
    this.meta = null;
  }

  private pruneMaps(now: number): void {
    if (this.lastPostByClient.size > 5000) {
      for (const [k, t] of this.lastPostByClient) {
        if (now - t > CLIENT_MIN_INTERVAL_MS) this.lastPostByClient.delete(k);
      }
    }
    if (this.ipWindows.size > 5000) {
      for (const [k, w] of this.ipWindows) {
        if (now - w.start > IP_WINDOW_MS) this.ipWindows.delete(k);
      }
    }
  }
}
