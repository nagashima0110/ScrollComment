"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const sc = window.sc;
  let settings = null;
  let status = { running: false, paused: false, overlays: [] };

  /** ipcMain.handle から投げたエラーの前置きを取り除く */
  function errorText(err) {
    return String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
  }

  function setMsg(el, text, kind) {
    el.textContent = text || "";
    el.className = "msg" + (kind ? " " + kind : "");
  }

  // ---------- イベント ----------

  async function renderEvent() {
    const has = /^\d{6}$/.test(settings.eventId);
    $("current").hidden = !has;
    $("current-name").textContent = settings.eventName || "";
    $("current-id").textContent = settings.eventId || "";
    $("post-url").textContent = has ? `投稿ページ: ${await sc.postUrl()}` : "";
  }

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === tab));
      document.querySelectorAll("[data-panel]").forEach((p) => {
        p.hidden = p.dataset.panel !== tab.dataset.tab;
      });
      setMsg($("event-msg"), "");
    });
  });

  $("create-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("event-name").value.trim();
    if (!name) return;
    setMsg($("event-msg"), "作成中…");
    try {
      const data = await sc.createEvent(name);
      settings = await sc.getSettings();
      $("event-name").value = "";
      setMsg($("event-msg"), `イベントを作成しました（ID: ${data.id}）`, "ok");
      renderEvent();
    } catch (err) {
      setMsg($("event-msg"), errorText(err), "ng");
    }
  });

  $("open-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = $("event-id").value.trim();
    if (!/^\d{6}$/.test(id)) return setMsg($("event-msg"), "6桁の数字を入力してください", "ng");
    setMsg($("event-msg"), "確認中…");
    try {
      const data = await sc.lookupEvent(id);
      settings = await sc.getSettings();
      setMsg($("event-msg"), `「${data.name}」を開きました`, "ok");
      renderEvent();
    } catch (err) {
      setMsg($("event-msg"), errorText(err), "ng");
    }
  });

  // ---------- 画面 ----------

  async function renderDisplays() {
    const displays = await sc.listDisplays();
    const wrap = $("displays");
    wrap.textContent = "";
    // 保存されている画面が今はつながっていなければ、選択から外す
    const valid = settings.displayIds.filter((id) => displays.some((d) => d.id === id));
    if (valid.length !== settings.displayIds.length) {
      settings = await sc.setSettings({ displayIds: valid });
    }
    for (const d of displays) {
      const label = document.createElement("label");
      label.className = "display";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = settings.displayIds.includes(d.id);
      cb.addEventListener("change", async () => {
        const ids = new Set(settings.displayIds);
        if (cb.checked) ids.add(d.id);
        else ids.delete(d.id);
        settings = await sc.setSettings({ displayIds: [...ids] });
      });
      const num = document.createElement("span");
      num.className = "num";
      num.textContent = d.index;
      const text = document.createElement("span");
      const name = document.createElement("div");
      name.textContent = d.label + (d.primary ? "（メイン）" : "");
      const size = document.createElement("div");
      size.className = "muted small";
      size.textContent = `${d.width} × ${d.height}`;
      text.append(name, size);
      label.append(cb, num, text);
      wrap.appendChild(label);
    }
  }

  $("identify").addEventListener("click", () => sc.identifyDisplays());
  sc.onDisplaysChanged(renderDisplays);

  // ---------- 表示の設定 ----------

  const SLIDERS = {
    qrSize: (v) => `${v}px`,
    fontSize: (v) => `${v}px`,
    durationSec: (v) => `${Number(v).toFixed(1)}秒`,
    opacity: (v) => `${Math.round(v * 100)}%`,
  };

  function renderAppearance() {
    document.querySelectorAll("#corners button").forEach((b) => {
      b.classList.toggle("selected", b.dataset.corner === settings.qrCorner);
    });
    for (const [key, fmt] of Object.entries(SLIDERS)) {
      $(key).value = settings[key];
      $(`${key}-out`).textContent = fmt(settings[key]);
    }
  }

  document.querySelectorAll("#corners button").forEach((b) => {
    b.addEventListener("click", async () => {
      settings = await sc.setSettings({ qrCorner: b.dataset.corner });
      renderAppearance();
    });
  });

  for (const [key, fmt] of Object.entries(SLIDERS)) {
    $(key).addEventListener("input", async () => {
      const value = Number($(key).value);
      $(`${key}-out`).textContent = fmt(value);
      settings = await sc.setSettings({ [key]: value });
    });
  }

  // ---------- 表示の操作 ----------

  function renderStatus() {
    const { running, paused, overlays } = status;
    $("start").hidden = running;
    $("stop").hidden = !running;
    for (const id of ["pause", "clear", "test"]) $(id).disabled = !running;
    $("pause").textContent = paused ? "再開" : "一時停止";

    const pill = $("conn");
    if (!running) {
      pill.className = "pill off";
      pill.textContent = "停止中";
    } else if (overlays.length > 0 && overlays.every((o) => o.connected)) {
      pill.className = paused ? "pill warn" : "pill on";
      pill.textContent = paused ? "一時停止中" : "受信中";
    } else {
      pill.className = "pill ng";
      pill.textContent = "接続中…";
    }
    const received = overlays.reduce((max, o) => Math.max(max, o.received), 0);
    $("stats").textContent = running ? `受け取ったコメント: ${received} 件 ／ 表示中の画面: ${overlays.length}` : "";
  }

  sc.onStatus((s) => {
    status = s;
    renderStatus();
  });

  $("start").addEventListener("click", async () => {
    setMsg($("run-msg"), "");
    try {
      await sc.start();
    } catch (err) {
      setMsg($("run-msg"), errorText(err), "ng");
    }
  });
  $("stop").addEventListener("click", () => sc.stop());
  $("pause").addEventListener("click", () => sc.pause(!status.paused));
  $("clear").addEventListener("click", () => sc.clear());
  $("test").addEventListener("click", () => sc.test());

  // ---------- 詳細設定 ----------

  $("save-server").addEventListener("click", async () => {
    const url = $("serverUrl").value.trim().replace(/\/+$/, "");
    if (!/^https?:\/\/.+/.test(url)) return;
    settings = await sc.setSettings({ serverUrl: url });
    $("serverUrl").value = settings.serverUrl;
    renderEvent();
  });

  // ---------- 起動 ----------

  (async () => {
    settings = await sc.getSettings();
    $("serverUrl").value = settings.serverUrl;
    await renderEvent();
    await renderDisplays();
    renderAppearance();
    renderStatus();
  })();
})();
