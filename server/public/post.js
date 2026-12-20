(() => {
  "use strict";

  // オーバーレイアプリ（app/src/overlay.js）と同じ色の並び
  const COLORS = [
    ["white", "#ffffff", "白"],
    ["red", "#ff4b4b", "赤"],
    ["orange", "#ff9f1c", "橙"],
    ["yellow", "#ffe14d", "黄"],
    ["green", "#3ddc84", "緑"],
    ["cyan", "#3fd7ff", "水"],
    ["blue", "#4d7cff", "青"],
    ["purple", "#b26bff", "紫"],
    ["pink", "#ff6bcb", "桃"],
  ];
  const MAX = 180;
  // 表示位置（ニコニコ動画の naka / ue / shita）
  const POSITIONS = [
    ["scroll", "流れる"],
    ["top", "上に固定"],
    ["bottom", "下に固定"],
  ];

  const $ = (id) => document.getElementById(id);
  const eventId = location.pathname.split("/").filter(Boolean)[1] || new URLSearchParams(location.search).get("id") || "";

  // 端末ごとの識別子（連投制限に使う。個人を特定する情報は含まない）
  let clientId = localStorage.getItem("sc-client-id");
  if (!clientId) {
    clientId = (crypto.randomUUID && crypto.randomUUID()) || String(Math.random()).slice(2) + Date.now();
    localStorage.setItem("sc-client-id", clientId);
  }
  let color = localStorage.getItem("sc-color") || "white";
  let position = localStorage.getItem("sc-position") || "scroll";
  if (!POSITIONS.some(([key]) => key === position)) position = "scroll";

  function showError(msg) {
    $("form").hidden = true;
    $("error").hidden = false;
    $("error").textContent = msg;
  }

  function setStatus(msg, kind) {
    const el = $("status");
    el.textContent = msg;
    el.className = "status" + (kind ? " " + kind : "");
  }

  function renderColors() {
    const wrap = $("colors");
    wrap.textContent = "";
    for (const [key, hex, label] of COLORS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "swatch" + (key === color ? " selected" : "");
      b.style.background = hex;
      b.setAttribute("aria-label", label);
      b.setAttribute("aria-pressed", String(key === color));
      b.addEventListener("click", () => {
        color = key;
        localStorage.setItem("sc-color", color);
        renderColors();
      });
      wrap.appendChild(b);
    }
  }

  function textLength() {
    return Array.from($("text").value.trim()).length;
  }

  let coolingDown = false;

  function renderPositions() {
    const wrap = $("positions");
    wrap.textContent = "";
    for (const [key, label] of POSITIONS) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.className = key === position ? "selected" : "";
      b.setAttribute("aria-pressed", String(key === position));
      b.addEventListener("click", () => {
        position = key;
        localStorage.setItem("sc-position", position);
        renderPositions();
      });
      wrap.appendChild(b);
    }
  }

  function updateCount() {
    const n = textLength();
    const over = n > MAX;
    $("count").textContent = `${n}/${MAX}`;
    $("count").classList.toggle("over", over);
    $("submit").disabled = over || coolingDown;
  }

  let cooldownTimer = 0;
  function cooldown(ms) {
    coolingDown = true;
    updateCount();
    clearTimeout(cooldownTimer);
    cooldownTimer = setTimeout(() => {
      coolingDown = false;
      updateCount();
    }, ms);
  }

  async function load() {
    $("event-id").textContent = eventId;
    if (!/^\d{6}$/.test(eventId)) {
      $("event-name").textContent = "—";
      return showError("イベント ID が正しくありません。QR コードを読み取り直してください。");
    }
    try {
      const res = await fetch(`/api/events/${eventId}`);
      if (res.status === 404) {
        $("event-name").textContent = "—";
        return showError("このイベントは見つかりませんでした。終了したか、ID が違う可能性があります。");
      }
      const data = await res.json();
      $("event-name").textContent = data.name;
      document.title = `${data.name} | コメント投稿`;
      $("form").hidden = false;
      renderColors();
      renderPositions();
      $("text").focus();
    } catch {
      $("event-name").textContent = "—";
      showError("通信できませんでした。電波の良い場所で再読み込みしてください。");
    }
  }

  $("text").addEventListener("input", updateCount);
  // Enter で送信、Shift+Enter は改行（改行はスクリーンでは空白になる）。日本語の変換中の Enter は送信しない
  $("text").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (!$("submit").disabled) $("form").requestSubmit();
    }
  });

  $("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("text");
    const text = input.value.trim();
    if (!text) return;
    if (Array.from(text).length > MAX) {
      setStatus(`${MAX}文字までにしてください`, "ng");
      return;
    }
    $("submit").disabled = true;
    setStatus("送信中…");
    try {
      const res = await fetch(`/api/events/${eventId}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, color, position, clientId }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        input.value = "";
        updateCount();
        setStatus("送信しました！スクリーンを見てください", "ok");
        cooldown(2000);
      } else {
        setStatus(data.error || "送信できませんでした", "ng");
        cooldown(data.retryAfterMs || 1000);
      }
    } catch {
      setStatus("通信できませんでした。もう一度押してください", "ng");
      $("submit").disabled = false;
    }
  });

  load();
})();
