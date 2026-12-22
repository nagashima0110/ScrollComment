"use strict";

/*
 * コメントを右から左へ流す画面。2つの場所で同じものを使う。
 * - アプリのオーバーレイ窓：preload-overlay.js の overlayBridge（IPC）で指示を受ける
 * - OBS のブラウザソース：アプリ内のサーバー（obs-server.js）から Server-Sent Events で指示を受ける
 */
(() => {
  // 投稿ページ（server/public/post.js）と同じ色の並び
  const COLORS = {
    white: "#ffffff",
    red: "#ff4b4b",
    orange: "#ff9f1c",
    yellow: "#ffe14d",
    green: "#3ddc84",
    cyan: "#3fd7ff",
    blue: "#4d7cff",
    purple: "#b26bff",
    pink: "#ff6bcb",
  };
  /** 空いている行がないとき、待たせる最大時間。過ぎたら重ねてでも流す */
  const MAX_WAIT_MS = 2500;
  /** 待ち行列の上限。超えたら古いものから捨てる */
  const MAX_QUEUE = 300;
  /** 前のコメントとのすき間（px） */
  const GAP_PX = 24;
  const TOP_MARGIN = 8;

  const stage = document.getElementById("stage");
  const qr = document.getElementById("qr");
  const badge = document.getElementById("badge");

  const bridge = window.overlayBridge || createSseBridge();
  let mode = window.overlayBridge ? "window" : "obs";
  let init = null;
  let settings = {
    qrCorner: "bottom-right",
    qrSize: 180,
    fontSize: 48,
    durationSec: 7,
    opacity: 1,
    twitchShowName: true,
    xShowName: true,
    obsShowQr: false,
    allowFixed: true,
    fixedSec: 3,
  };
  /** 流れるコメントの行ごとに、最後に流したコメント { start, width, duration } */
  let lanes = [];
  /** 上・下に固定するコメントの行ごとに、表示が終わる時刻 */
  let fixedLanes = { top: [], bottom: [] };
  /** 表示の順番を待っているコメント { el, width, queuedAt }（表示位置ごと） */
  const queues = { scroll: [], top: [], bottom: [] };
  const allQueued = () => [...queues.scroll, ...queues.top, ...queues.bottom];
  const seen = new Set();

  // ---------- OBS 用：Server-Sent Events で受け取る ----------

  function createSseBridge() {
    const handlers = {};
    const on = (name) => (fn) => {
      handlers[name] = fn;
    };
    const source = new EventSource("/stream");
    const listen = (event, name) => {
      source.addEventListener(event, (e) => {
        if (!handlers[name]) return;
        try {
          handlers[name](JSON.parse(e.data));
        } catch {
          // 壊れたデータは無視する
        }
      });
    };
    listen("init", "init");
    listen("settings", "settings");
    listen("command", "command");
    listen("comment", "comment");
    listen("stop", "stop");
    return {
      onInit: on("init"),
      onSettings: on("settings"),
      onCommand: on("command"),
      onComment: on("comment"),
      onConnection: on("connection"),
      onStop: on("stop"),
    };
  }

  // ---------- レイアウト ----------

  function lineHeight() {
    return Math.round(settings.fontSize * 1.3);
  }

  function rebuildLanes() {
    const count = Math.max(1, Math.floor((window.innerHeight - TOP_MARGIN * 2) / lineHeight()));
    const next = new Array(count).fill(null);
    for (let i = 0; i < Math.min(count, lanes.length); i++) next[i] = lanes[i];
    lanes = next;
    for (const pos of ["top", "bottom"]) {
      const old = fixedLanes[pos];
      fixedLanes[pos] = Array.from({ length: count }, (_, i) => old[i] || 0);
    }
  }

  function qrVisible() {
    return Boolean(init && init.eventId && init.qrDataUrl) && (mode === "window" || settings.obsShowQr);
  }

  function applySettings() {
    qr.className = `qr ${settings.qrCorner}`;
    qr.hidden = !qrVisible();
    const img = document.getElementById("qr-img");
    img.width = settings.qrSize;
    img.height = settings.qrSize;
    const labelSize = Math.max(13, Math.round(settings.qrSize * 0.095));
    qr.querySelector(".qr-title").style.fontSize = `${labelSize}px`;
    qr.querySelector(".qr-id").style.fontSize = `${Math.round(labelSize * 0.9)}px`;
    // 待っているコメントは新しい文字の大きさで測り直す
    for (const item of allQueued()) {
      styleComment(item.el);
      item.width = item.el.offsetWidth;
    }
    rebuildLanes();
  }

  // ---------- コメントの要素 ----------

  function styleComment(el) {
    el.style.fontSize = `${settings.fontSize}px`;
    el.style.opacity = String(settings.opacity);
    const author = el.querySelector(".src-author");
    if (author) author.hidden = !(el.classList.contains("from-x") ? settings.xShowName : settings.twitchShowName);
  }

  /**
   * 会場の投稿：色つきの文字だけ。
   * Twitch のコメント：先頭に紫のバッジ（吹き出しのアイコン＋ユーザー名）を付けて見分けられるようにする。
   * X の投稿：先頭に黒いバッジ（X のマーク＋ユーザー名）を付ける。
   */
  function buildComment(c) {
    const el = document.createElement("div");
    const source = c.source === "twitch" || c.source === "x" ? c.source : "venue";
    el.className = `comment from-${source}`;
    if (source !== "venue") {
      const tag = document.createElement("span");
      tag.className = "src-badge";
      const icon = document.createElement("span");
      icon.className = "src-icon";
      tag.appendChild(icon);
      if (c.author) {
        const author = document.createElement("span");
        author.className = "src-author";
        author.textContent = c.author;
        tag.appendChild(author);
      }
      el.appendChild(tag);
    }
    const text = document.createElement("span");
    text.className = "text";
    text.textContent = c.text;
    text.style.color = COLORS[c.color] || COLORS.white;
    el.appendChild(text);
    styleComment(el);
    // 画面の外に置いて幅を測る（流す順番が来るまでここで待つ）
    el.style.transform = "translateX(-100000px)";
    stage.appendChild(el);
    return el;
  }

  // ---------- 流れるコメント ----------

  /**
   * その行に今から流しても、前のコメントと重ならないか。
   * どのコメントも同じ時間で画面を横切るので、長い文ほど速く動く（ニコニコ動画と同じ）。
   */
  function laneIsFree(lane, now, width, duration) {
    const prev = lanes[lane];
    if (!prev) return true;
    const W = window.innerWidth;
    const prevSpeed = (W + prev.width) / prev.duration;
    // 1) 前のコメントの末尾が、すき間を空けて画面に入りきっている
    if (prev.start + (prev.width + GAP_PX) / prevSpeed > now) return false;
    // 2) 新しいコメントの先頭が左端に着くのは、前のコメントが左端から消えた後
    const newSpeed = (W + width) / duration;
    return now + W / newSpeed >= prev.start + prev.duration;
  }

  function pickLane(now, width, duration, force) {
    for (let i = 0; i < lanes.length; i++) {
      if (laneIsFree(i, now, width, duration)) return i;
    }
    if (!force) return -1;
    // どうしても空かないときは、前のコメントが一番早く画面に入りきる行に重ねる
    let best = 0;
    let bestTime = Infinity;
    const W = window.innerWidth;
    for (let i = 0; i < lanes.length; i++) {
      const p = lanes[i];
      const t = p ? p.start + p.width / ((W + p.width) / p.duration) : 0;
      if (t < bestTime) {
        bestTime = t;
        best = i;
      }
    }
    return best;
  }

  function launchScroll(item, lane, now, duration) {
    const W = window.innerWidth;
    const { el, width } = item;
    el.style.top = `${TOP_MARGIN + lane * lineHeight()}px`;
    const anim = el.animate(
      [{ transform: `translateX(${W}px)` }, { transform: `translateX(${-width}px)` }],
      { duration, easing: "linear", fill: "forwards" }
    );
    anim.onfinish = () => el.remove();
    anim.oncancel = () => el.remove();
    lanes[lane] = { start: now, width, duration };
  }

  // ---------- 上・下に固定するコメント ----------

  /** 空いている固定行を探す。上は上から、下は下から順に使う */
  function pickFixedLane(pos, now, force) {
    const list = fixedLanes[pos];
    for (let i = 0; i < list.length; i++) {
      if (list[i] <= now) return i;
    }
    if (!force) return -1;
    let best = 0;
    for (let i = 1; i < list.length; i++) if (list[i] < list[best]) best = i;
    return best;
  }

  /** 画面の中央にその場で止めて表示する。画面に収まらない長さのときは縮めて収める */
  function launchFixed(item, pos, lane, now) {
    const W = window.innerWidth;
    const H = window.innerHeight;
    const { el, width } = item;
    const duration = settings.fixedSec * 1000;
    const maxWidth = W - TOP_MARGIN * 4;
    const scale = width > maxWidth ? maxWidth / width : 1;
    const x = (W - width) / 2;
    const y = pos === "top" ? TOP_MARGIN + lane * lineHeight() : H - TOP_MARGIN - (lane + 1) * lineHeight();
    el.style.top = `${y}px`;
    el.style.transformOrigin = "center top";
    const transform = `translateX(${x}px) scale(${scale})`;
    el.style.transform = transform;
    const anim = el.animate([{ transform }, { transform }], { duration, fill: "forwards" });
    anim.onfinish = () => el.remove();
    anim.oncancel = () => el.remove();
    fixedLanes[pos][lane] = now + duration;
  }

  // ---------- 順番待ち ----------

  function pump() {
    const now = performance.now();
    const duration = settings.durationSec * 1000;
    const q = queues.scroll;
    while (q.length > 0) {
      const item = q[0];
      const lane = pickLane(now, item.width, duration, now - item.queuedAt > MAX_WAIT_MS);
      if (lane < 0) break; // 空きが出るまで待つ（順番は守る）
      q.shift();
      launchScroll(item, lane, now, duration);
    }
    for (const pos of ["top", "bottom"]) {
      const fq = queues[pos];
      while (fq.length > 0) {
        const item = fq[0];
        const lane = pickFixedLane(pos, now, now - item.queuedAt > MAX_WAIT_MS);
        if (lane < 0) break;
        fq.shift();
        launchFixed(item, pos, lane, now);
      }
    }
  }

  function enqueue(c) {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    if (seen.size > 3000) seen.clear();
    // 固定表示を許可していないときや Twitch のコメントは、すべて流す
    const pos = settings.allowFixed && (c.position === "top" || c.position === "bottom") ? c.position : "scroll";
    const el = buildComment(c);
    const q = queues[pos];
    q.push({ el, width: el.offsetWidth, queuedAt: performance.now() });
    while (q.length > MAX_QUEUE) q.shift().el.remove();
    pump();
  }

  function clearAll() {
    for (const q of Object.values(queues)) q.length = 0;
    for (const anim of document.getAnimations()) anim.cancel();
    stage.textContent = "";
    lanes = new Array(lanes.length).fill(null);
    fixedLanes = { top: fixedLanes.top.map(() => 0), bottom: fixedLanes.bottom.map(() => 0) };
  }

  setInterval(pump, 50);
  window.addEventListener("resize", rebuildLanes);

  // ---------- 接続状態の表示 ----------

  let badgeTimer = 0;
  function showConnection(venueConnected) {
    clearTimeout(badgeTimer);
    // OBS の画面（配信）には出さない。null は会場の投稿を使っていないとき
    if (mode !== "window" || venueConnected !== false) {
      badge.hidden = true;
      return;
    }
    // 一瞬の切断で客席に表示が出ないよう、少し待ってから出す
    badgeTimer = setTimeout(() => {
      badge.textContent = "コメントサーバーに再接続しています…";
      badge.hidden = false;
    }, 5000);
  }

  // ---------- メインプロセスからの指示 ----------

  bridge.onInit((payload) => {
    init = payload;
    mode = payload.mode || mode;
    settings = { ...settings, ...payload.settings };
    document.getElementById("qr-img").src = payload.qrDataUrl || "";
    document.getElementById("qr-id").textContent = payload.eventId || "";
    applySettings();
  });

  bridge.onSettings((s) => {
    settings = { ...settings, ...s };
    applySettings();
  });

  bridge.onCommand((cmd) => {
    if (cmd.type === "clear") clearAll();
  });

  bridge.onComment((c) => {
    if (typeof c.text === "string" && c.text) enqueue(c);
  });

  bridge.onConnection((c) => showConnection(c.venue));

  bridge.onStop(() => {
    init = null;
    clearAll();
    applySettings();
  });

  rebuildLanes();
})();
