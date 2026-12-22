"use strict";

const { EventEmitter } = require("node:events");

/** X API。テスト用に環境変数で差し替えられる */
const API_BASE = process.env.SC_X_API_BASE || "https://api.x.com";
const MAX_TEXT_LENGTH = 180;
const MAX_NAME_LENGTH = 20;
/** 取り込みを始めた時刻より少し前の投稿から拾う（X 側で検索に載るまでの遅れの分） */
const START_LOOKBACK_MS = 30 * 1000;
/** 1 回の取得で届いた投稿を、次の取得までの間に少しずつ流す。1 件ごとの間隔の上限 */
const MAX_SPREAD_GAP_MS = 1500;
const ERROR_RETRY_MS = 60 * 1000;
/** 料金の目安（pay-per-use、2026 年 12 月時点の 1 件あたり米ドル） */
const COST_PER_POST = 0.005;
const COST_PER_USER = 0.01;

function truncate(text, max) {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : text;
}

/** 「#デカゲー」「デカゲー」「＃デカゲー #VGM」などを、# を除いたタグの一覧にする */
function normalizeHashtags(value) {
  return String(value || "")
    .split(/[\s,、，]+/)
    .map((t) => t.replace(/^[#＃]+/, "").trim())
    .filter((t) => t && !/[#＃]/.test(t))
    .slice(0, 5);
}

/** X の検索条件。リポストは流さない */
function buildQuery(tags) {
  const part = tags.map((t) => `#${t}`).join(" OR ");
  return `${tags.length > 1 ? `(${part})` : part} -is:retweet`;
}

function decodeEntities(text) {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

const STATUS_LINK = /^https?:\/\/(www\.|mobile\.)?(x|twitter)\.com\/[^/]+\/status\/\d+/i;
const MEDIA_LINK = /^https?:\/\/(www\.)?(x|twitter)\.com\/[^/]+\/status\/\d+\/(photo|video)\//i;

/**
 * 投稿の本文を、スクリーンに流す文に整える。
 * - 写真・動画のリンクと、引用した投稿へのリンクは消す
 * - それ以外のリンク（外部サイト）があるときは、skipLinks なら投稿ごと流さない
 * - 取り込んでいるハッシュタグ自体は、hideTags なら消す
 * 流さないときは null を返す
 */
function cleanPostText(post, { tags = [], skipLinks = true, hideTags = true } = {}) {
  let text = String(post.text || "");
  const urls = (post.entities && post.entities.urls) || [];
  for (const u of urls) {
    if (!u.url) continue;
    const expanded = u.expanded_url || "";
    if (u.media_key || MEDIA_LINK.test(expanded) || STATUS_LINK.test(expanded)) {
      text = text.split(u.url).join(" ");
    } else if (skipLinks) {
      return null;
    } else {
      text = text.split(u.url).join(u.display_url || expanded || u.url);
    }
  }
  // entities に載らなかった短縮リンクの残り
  text = text.replace(/https?:\/\/t\.co\/\w+/g, " ");
  text = decodeEntities(text);
  if (hideTags && tags.length > 0) {
    for (const t of tags) {
      const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      text = text.replace(new RegExp(`[#＃]${escaped}(?![\\p{L}\\p{N}_])`, "giu"), " ");
    }
  }
  text = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return text || null;
}

/**
 * X のハッシュタグ付き投稿を、決まった間隔で検索して受け取る（X API の recent search）。
 * events: "comment" ({ id, text, color, source, author }), "status" (status: string)
 * status: "connecting" | "ok" | "auth-error" | "no-credits" | "forbidden" | "bad-query" | "rate-limited" | "error" | "disconnected"
 */
class XSource extends EventEmitter {
  constructor({ token, hashtags, intervalSec = 15, showName = true, skipLinks = true, hideTags = true, ngWords = [] }) {
    super();
    this.token = String(token || "").trim();
    this.tags = normalizeHashtags(hashtags);
    this.intervalMs = Math.max(10, Number(intervalSec) || 15) * 1000;
    this.showName = showName;
    this.skipLinks = skipLinks;
    this.hideTags = hideTags;
    this.ngWords = ngWords.map((w) => String(w).trim().toLowerCase()).filter(Boolean);
    this.status = "disconnected";
    this.detail = "";
    this.stopped = true;
    this.sinceId = "";
    this.startTime = "";
    this.timer = null;
    this.spreadTimers = new Set();
    this.controller = null;
    /** 料金の目安を出すための、読み取った件数 */
    this.reads = { posts: 0, users: 0 };
  }

  get hashtagLabel() {
    return this.tags.map((t) => `#${t}`).join(" ");
  }

  get estimatedCost() {
    return this.reads.posts * COST_PER_POST + this.reads.users * COST_PER_USER;
  }

  /** resume: 前回の続きから取るときの { sinceId, reads } */
  start(resume = null) {
    if (!this.token) {
      this.setStatus("auth-error", "Bearer Token が設定されていません");
      return;
    }
    if (this.tags.length === 0) {
      this.setStatus("bad-query", "ハッシュタグを入力してください");
      return;
    }
    this.stopped = false;
    this.sinceId = (resume && resume.sinceId) || "";
    if (resume && resume.reads) this.reads = { ...resume.reads };
    this.startTime = new Date(Date.now() - START_LOOKBACK_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
    this.setStatus("connecting");
    this.poll();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const t of this.spreadTimers) clearTimeout(t);
    this.spreadTimers.clear();
    if (this.controller) this.controller.abort();
    this.controller = null;
    this.setStatus("disconnected");
  }

  setStatus(status, detail = "") {
    if (this.status === status && this.detail === detail) return;
    this.status = status;
    this.detail = detail;
    this.emit("status", status);
  }

  schedule(ms) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.poll(), ms);
  }

  requestUrl() {
    const params = new URLSearchParams({
      query: buildQuery(this.tags),
      max_results: "100",
      "tweet.fields": "created_at,entities,author_id",
    });
    if (this.showName) {
      params.set("expansions", "author_id");
      params.set("user.fields", "username,name");
    }
    if (this.sinceId) params.set("since_id", this.sinceId);
    else params.set("start_time", this.startTime);
    return `${API_BASE}/2/tweets/search/recent?${params}`;
  }

  async poll() {
    if (this.stopped) return;
    this.controller = new AbortController();
    const timeout = setTimeout(() => this.controller && this.controller.abort(), 20000);
    let res;
    let body = null;
    try {
      res = await fetch(this.requestUrl(), {
        headers: { Authorization: `Bearer ${this.token}` },
        signal: this.controller.signal,
      });
      body = await res.json().catch(() => null);
    } catch {
      clearTimeout(timeout);
      if (this.stopped) return;
      this.setStatus("error", "X に接続できません。ネットワークを確かめてください");
      return this.schedule(Math.min(this.intervalMs * 2, ERROR_RETRY_MS));
    }
    clearTimeout(timeout);
    if (this.stopped) return;

    if (!res.ok) return this.handleError(res, body);
    this.handleData(body || {});
    this.setStatus("ok");
    this.schedule(this.intervalMs);
  }

  handleError(res, body) {
    const message = (body && (body.detail || body.title || (body.errors && body.errors[0] && body.errors[0].message))) || "";
    switch (res.status) {
      case 401:
        this.setStatus("auth-error", "Bearer Token が正しくありません");
        return this.schedule(ERROR_RETRY_MS);
      case 402:
        this.setStatus("no-credits", "X API のクレジットが足りません");
        return this.schedule(ERROR_RETRY_MS);
      case 403:
        this.setStatus("forbidden", message || "この Bearer Token では検索できません");
        return this.schedule(ERROR_RETRY_MS);
      case 400:
        this.setStatus("bad-query", message || "ハッシュタグを確かめてください");
        return this.schedule(ERROR_RETRY_MS);
      case 429: {
        // 上限に達したときは、X が示す解除時刻まで待つ
        const reset = Number(res.headers.get("x-rate-limit-reset")) * 1000;
        const wait = reset > Date.now() ? reset - Date.now() + 1000 : ERROR_RETRY_MS;
        const credits = /credit|usage|cap/i.test(message);
        this.setStatus(credits ? "no-credits" : "rate-limited", credits ? "X API の利用上限に達しました" : "");
        return this.schedule(Math.min(wait, 15 * 60 * 1000));
      }
      default:
        this.setStatus("error", `X の応答エラー（${res.status}）`);
        return this.schedule(Math.min(this.intervalMs * 2, ERROR_RETRY_MS));
    }
  }

  handleData(body) {
    const posts = Array.isArray(body.data) ? body.data : [];
    const users = new Map(((body.includes && body.includes.users) || []).map((u) => [u.id, u]));
    this.reads.posts += posts.length;
    this.reads.users += users.size;
    const newest = body.meta && body.meta.newest_id;
    if (newest) this.sinceId = newest;

    // 古い順に並べて、次の取得までの間に少しずつ流す
    const comments = [];
    for (const post of [...posts].reverse()) {
      const text = cleanPostText(post, { tags: this.tags, skipLinks: this.skipLinks, hideTags: this.hideTags });
      if (!text) continue;
      const lower = text.toLowerCase();
      if (this.ngWords.some((w) => lower.includes(w))) continue;
      const user = users.get(post.author_id);
      comments.push({
        id: `x-${post.id}`,
        text: truncate(text, MAX_TEXT_LENGTH),
        color: "white",
        source: "x",
        author: user ? truncate(user.name || `@${user.username}`, MAX_NAME_LENGTH) : "",
      });
    }
    const gap = comments.length > 1 ? Math.min(MAX_SPREAD_GAP_MS, (this.intervalMs * 0.8) / comments.length) : 0;
    comments.forEach((c, i) => {
      if (i === 0) return this.emit("comment", c);
      const t = setTimeout(() => {
        this.spreadTimers.delete(t);
        if (!this.stopped) this.emit("comment", c);
      }, gap * i);
      this.spreadTimers.add(t);
    });
  }
}

module.exports = { XSource, normalizeHashtags, buildQuery, cleanPostText, COST_PER_POST, COST_PER_USER };
