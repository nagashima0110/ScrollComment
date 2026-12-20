"use strict";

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
  const FONT_FAMILY = '"Hiragino Sans","Hiragino Kaku Gothic ProN","Noto Sans JP","Yu Gothic UI","Meiryo",system-ui,sans-serif';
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
  const measureCtx = document.createElement("canvas").getContext("2d");

  let init = null;
  let settings = { qrCorner: "bottom-right", qrSize: 180, fontSize: 48, durationSec: 7, opacity: 1 };
  let paused = false;
  let received = 0;
  let connected = false;
  /** 行ごとに、最後に流したコメント { start, width, duration } */
  let lanes = [];
  const queue = [];
  const seen = new Set();

  // ---------- レイアウト ----------

  function lineHeight() {
    return Math.round(settings.fontSize * 1.3);
  }

  function rebuildLanes() {
    const count = Math.max(1, Math.floor((window.innerHeight - TOP_MARGIN * 2) / lineHeight()));
    const next = new Array(count).fill(null);
    for (let i = 0; i < Math.min(count, lanes.length); i++) next[i] = lanes[i];
    lanes = next;
  }

  function applySettings() {
    qr.className = `qr ${settings.qrCorner}`;
    const img = document.getElementById("qr-img");
    img.width = settings.qrSize;
    img.height = settings.qrSize;
    const labelSize = Math.max(13, Math.round(settings.qrSize * 0.095));
    qr.querySelector(".qr-title").style.fontSize = `${labelSize}px`;
    qr.querySelector(".qr-id").style.fontSize = `${Math.round(labelSize * 0.9)}px`;
    rebuildLanes();
  }

  function measure(text) {
    measureCtx.font = `800 ${settings.fontSize}px ${FONT_FAMILY}`;
    // 縁取りの分だけ少し広く見積もる
    return Math.ceil(measureCtx.measureText(text).width + settings.fontSize * 0.3);
  }

  // ---------- 行の割り当て ----------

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
    const newHeadAtLeft = now + W / newSpeed;
    const prevGone = prev.start + prev.duration;
    return newHeadAtLeft >= prevGone;
  }

  function pickLane(now, width, duration, force) {
    for (let i = 0; i < lanes.length; i++) {
      if (laneIsFree(i, now, width, duration)) return i;
    }
    if (!force) return -1;
    // どうしても空かないときは、一番早く空く行に重ねる
    let best = 0;
    let bestTime = Infinity;
    for (let i = 0; i < lanes.length; i++) {
      const t = lanes[i] ? lanes[i].start + (lanes[i].width / ((window.innerWidth + lanes[i].width) / lanes[i].duration)) : 0;
      if (t < bestTime) {
        bestTime = t;
        best = i;
      }
    }
    return best;
  }

  function launch(item, lane, now, width, duration) {
    const W = window.innerWidth;
    const el = document.createElement("div");
    el.className = "comment";
    el.textContent = item.text;
    el.style.fontSize = `${settings.fontSize}px`;
    el.style.color = COLORS[item.color] || COLORS.white;
    el.style.opacity = String(settings.opacity);
    el.style.top = `${TOP_MARGIN + lane * lineHeight()}px`;
    el.style.transform = `translateX(${W}px)`;
    stage.appendChild(el);

    // 実際の幅で動かす（見積もりとずれても画面外まで流しきる）
    const realWidth = Math.max(width, el.offsetWidth);
    const anim = el.animate(
      [{ transform: `translateX(${W}px)` }, { transform: `translateX(${-realWidth}px)` }],
      { duration, easing: "linear", fill: "forwards" }
    );
    anim.onfinish = () => el.remove();
    anim.oncancel = () => el.remove();
    lanes[lane] = { start: now, width: realWidth, duration };
  }

  function pump() {
    if (queue.length === 0) return;
    const now = performance.now();
    const duration = settings.durationSec * 1000;
    while (queue.length > 0) {
      const item = queue[0];
      const width = measure(item.text);
      const force = now - item.queuedAt > MAX_WAIT_MS;
      const lane = pickLane(now, width, duration, force);
      if (lane < 0) break; // 空きが出るまで待つ（順番は守る）
      queue.shift();
      launch(item, lane, now, width, duration);
    }
  }

  function enqueue(item) {
    if (paused) return;
    queue.push({ ...item, queuedAt: performance.now() });
    while (queue.length > MAX_QUEUE) queue.shift();
    pump();
  }

  function clearAll() {
    queue.length = 0;
    for (const anim of document.getAnimations()) anim.cancel();
    stage.textContent = "";
    lanes = new Array(lanes.length).fill(null);
  }

  setInterval(pump, 50);
  window.addEventListener("resize", rebuildLanes);

  // ---------- サーバーとの接続 ----------

  let ws = null;
  let pingTimer = 0;
  let retry = 0;
  let badgeTimer = 0;

  function report() {
    window.overlayBridge.report({ displayId: init.displayId, connected, received });
  }

  function setConnected(value) {
    connected = value;
    clearTimeout(badgeTimer);
    if (value) {
      badge.hidden = true;
    } else {
      // 一瞬の切断で客席に表示が出ないよう、少し待ってから出す
      badgeTimer = setTimeout(() => {
        badge.textContent = "コメントサーバーに再接続しています…";
        badge.hidden = false;
      }, 5000);
    }
    report();
  }

  function connect() {
    const wsUrl = `${init.serverUrl.replace(/^http/, "ws")}/api/events/${init.eventId}/ws`;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      return scheduleReconnect();
    }
    ws.onopen = () => {
      retry = 0;
      setConnected(true);
      clearInterval(pingTimer);
      pingTimer = setInterval(() => ws && ws.readyState === WebSocket.OPEN && ws.send("ping"), 25_000);
    };
    ws.onmessage = (e) => {
      if (e.data === "pong") return;
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.type !== "comment" || typeof msg.text !== "string") return;
      if (seen.has(msg.id)) return;
      seen.add(msg.id);
      if (seen.size > 2000) seen.clear();
      received++;
      report();
      enqueue({ text: msg.text, color: msg.color });
    };
    ws.onclose = () => {
      clearInterval(pingTimer);
      setConnected(false);
      scheduleReconnect();
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        // 無視
      }
    };
  }

  function scheduleReconnect() {
    const delays = [1000, 2000, 5000, 10000];
    const delay = delays[Math.min(retry, delays.length - 1)];
    retry++;
    setTimeout(connect, delay);
  }

  // ---------- テスト表示 ----------

  const SAMPLES = [
    ["こんにちは！", "white"],
    ["見えてますか〜", "yellow"],
    ["8888888888", "white"],
    ["すごい", "red"],
    ["なるほど、そういうことか", "cyan"],
    ["スライドの文字がちょっと小さいかも", "white"],
    ["wwwwwww", "green"],
    ["質問です！後でもう一度説明してほしいです", "orange"],
    ["いいね", "pink"],
    ["初参加です。よろしくお願いします", "white"],
    ["草", "green"],
    ["わかりやすい！", "purple"],
  ];

  function runTest() {
    if (paused) return;
    SAMPLES.forEach(([text, color], i) => {
      setTimeout(() => enqueue({ text, color }), i * 180);
    });
  }

  // ---------- メインプロセスからの指示 ----------

  window.overlayBridge.onInit((payload) => {
    init = payload;
    settings = { ...settings, ...payload.settings };
    document.getElementById("qr-img").src = payload.qrDataUrl;
    document.getElementById("qr-id").textContent = payload.eventId;
    qr.hidden = false;
    applySettings();
    connect();
  });

  window.overlayBridge.onSettings((s) => {
    settings = { ...settings, ...s };
    applySettings();
  });

  window.overlayBridge.onCommand((cmd) => {
    if (cmd.type === "pause") {
      paused = true;
      queue.length = 0;
    } else if (cmd.type === "resume") {
      paused = false;
    } else if (cmd.type === "clear") {
      clearAll();
    } else if (cmd.type === "test") {
      runTest();
    }
  });
})();
