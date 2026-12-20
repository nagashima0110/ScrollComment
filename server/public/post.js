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
  const MAX = 60;

  const $ = (id) => document.getElementById(id);
  const eventId = location.pathname.split("/").filter(Boolean)[1] || new URLSearchParams(location.search).get("id") || "";

  // 端末ごとの識別子（連投制限に使う。個人を特定する情報は含まない）
  let clientId = localStorage.getItem("sc-client-id");
  if (!clientId) {
    clientId = (crypto.randomUUID && crypto.randomUUID()) || String(Math.random()).slice(2) + Date.now();
    localStorage.setItem("sc-client-id", clientId);
  }
  let color = localStorage.getItem("sc-color") || "white";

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

  function updateCount() {
    const n = Array.from($("text").value).length;
    $("count").textContent = `${n}/${MAX}`;
  }

  let cooldownTimer = 0;
  function cooldown(ms) {
    const btn = $("submit");
    btn.disabled = true;
    clearTimeout(cooldownTimer);
    cooldownTimer = setTimeout(() => {
      btn.disabled = false;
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
      $("text").focus();
    } catch {
      $("event-name").textContent = "—";
      showError("通信できませんでした。電波の良い場所で再読み込みしてください。");
    }
  }

  $("text").addEventListener("input", updateCount);

  $("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = $("text");
    const text = input.value.trim();
    if (!text) return;
    $("submit").disabled = true;
    setStatus("送信中…");
    try {
      const res = await fetch(`/api/events/${eventId}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, color, clientId }),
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
