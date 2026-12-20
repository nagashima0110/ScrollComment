"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const sc = window.sc;
  let settings = null;
  let status = null;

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
    $("event-clear-row").hidden = !has;
    const noServer = !settings.serverUrl;
    $("server-missing").hidden = !noServer;
    if (noServer) $("advanced").open = true;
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
        // 表示中なら、選び直した画面で表示し直す
        if (status && status.running) {
          try {
            await sc.start();
          } catch (err) {
            setMsg($("run-msg"), errorText(err), "ng");
          }
        }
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
    twitchMaxPerSec: (v) => `${v}件`,
    fixedSec: (v) => `${Number(v).toFixed(1)}秒`,
  };

  function renderAppearance() {
    document.querySelectorAll("#corners button").forEach((b) => {
      b.classList.toggle("selected", b.dataset.corner === settings.qrCorner);
    });
    for (const [key, fmt] of Object.entries(SLIDERS)) {
      $(key).value = settings[key];
      $(`${key}-out`).textContent = fmt(settings[key]);
    }
    $("allowFixed").checked = settings.allowFixed;
    $("fixedSec").disabled = !settings.allowFixed;
  }

  $("allowFixed").addEventListener("change", async () => {
    settings = await sc.setSettings({ allowFixed: $("allowFixed").checked });
    renderAppearance();
  });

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

  // ---------- Twitch ----------

  const TWITCH_STATUS = {
    connecting: ["接続しています…", ""],
    joined: ["チャットにつながりました", "ok"],
    "not-found": ["チャンネルが見つかりません。名前を確かめてください", "ng"],
    disconnected: ["切断しました。再接続します…", "ng"],
  };

  function renderTwitch() {
    $("twitchEnabled").checked = settings.twitchEnabled;
    $("twitchChannel").value = settings.twitchChannel;
    $("twitchShowName").checked = settings.twitchShowName;
    $("twitchIgnoreCommands").checked = settings.twitchIgnoreCommands;
    $("twitchIgnoreUsers").value = settings.twitchIgnoreUsers;
  }

  function renderTwitchStatus() {
    const el = $("twitch-msg");
    if (!settings.twitchEnabled) return setMsg(el, "");
    if (!settings.twitchChannel) return setMsg(el, "チャンネル名を入力して保存してください", "ng");
    if (!status || !status.running || !status.twitch.enabled) {
      return setMsg(el, `#${settings.twitchChannel}（表示を開始すると接続します）`);
    }
    const [text, kind] = TWITCH_STATUS[status.twitch.status] || ["", ""];
    setMsg(el, `#${status.twitch.channel}：${text}`, kind);
  }

  for (const key of ["twitchEnabled", "twitchShowName", "twitchIgnoreCommands"]) {
    $(key).addEventListener("change", async () => {
      settings = await sc.setSettings({ [key]: $(key).checked });
      renderTwitchStatus();
    });
  }

  async function saveTwitchChannel() {
    settings = await sc.setSettings({ twitchChannel: $("twitchChannel").value });
    $("twitchChannel").value = settings.twitchChannel;
    renderTwitchStatus();
  }
  $("save-twitch").addEventListener("click", saveTwitchChannel);
  $("twitchChannel").addEventListener("keydown", (e) => {
    if (e.key === "Enter") saveTwitchChannel();
  });

  $("save-ignore").addEventListener("click", async () => {
    settings = await sc.setSettings({ twitchIgnoreUsers: $("twitchIgnoreUsers").value.trim() });
  });

  // ---------- OBS ----------

  function renderObs() {
    $("obsEnabled").checked = settings.obsEnabled;
    $("obsShowQr").checked = settings.obsShowQr;
    $("obsPort").value = settings.obsPort;
  }

  function renderObsStatus() {
    const obs = status && status.obs;
    $("obs-url").textContent = obs ? obs.url : "";
    $("copy-obs").disabled = !settings.obsEnabled;
    const el = $("obs-msg");
    if (!settings.obsEnabled || !obs) return setMsg(el, "");
    if (obs.error) return setMsg(el, obs.error, "ng");
    if (!obs.listening) return setMsg(el, "準備しています…");
    setMsg(el, obs.clients > 0 ? `OBS とつながっています（${obs.clients}）` : "OBS からの接続を待っています", obs.clients > 0 ? "ok" : "");
  }

  for (const key of ["obsEnabled", "obsShowQr"]) {
    $(key).addEventListener("change", async () => {
      settings = await sc.setSettings({ [key]: $(key).checked });
      renderObsStatus();
    });
  }

  $("copy-obs").addEventListener("click", async () => {
    await sc.copy($("obs-url").textContent);
    $("copy-obs").textContent = "コピーしました";
    setTimeout(() => {
      $("copy-obs").textContent = "コピー";
    }, 1500);
  });

  $("save-port").addEventListener("click", async () => {
    const port = Number($("obsPort").value);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      $("obsPort").value = settings.obsPort;
      return;
    }
    settings = await sc.setSettings({ obsPort: port });
  });

  // ---------- 表示の操作 ----------

  function renderStatus() {
    if (!status) return;
    const { running, paused, venue, twitch, received, displays } = status;
    $("start").hidden = running;
    $("stop").hidden = !running;
    for (const id of ["pause", "clear", "test"]) $(id).disabled = !running;
    $("pause").textContent = paused ? "再開" : "一時停止";

    const pill = $("conn");
    const venueOk = !venue.enabled || venue.connected;
    const twitchOk = !twitch.enabled || twitch.status === "joined";
    if (!running) {
      pill.className = "pill off";
      pill.textContent = "停止中";
    } else if (paused) {
      pill.className = "pill warn";
      pill.textContent = "一時停止中";
    } else if (venueOk && twitchOk) {
      pill.className = "pill on";
      pill.textContent = "受信中";
    } else {
      pill.className = "pill ng";
      pill.textContent = "接続中…";
    }

    if (running) {
      const parts = [];
      if (venue.enabled) parts.push(`会場 ${received.venue} 件`);
      if (twitch.enabled) parts.push(`Twitch ${received.twitch} 件`);
      $("stats").textContent = `受け取ったコメント: ${parts.join(" ／ ")} ／ 表示中の画面: ${displays}${status.obs.clients > 0 ? " ＋ OBS" : ""}`;
    } else {
      $("stats").textContent = "";
    }
    $("no-display").hidden = !(running && displays === 0);
    renderTwitchStatus();
    renderObsStatus();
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

  $("event-clear").addEventListener("click", async () => {
    settings = await sc.clearEvent();
    setMsg($("event-msg"), "イベントを外しました。Twitch のコメントだけを流せます");
    renderEvent();
  });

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
    $("version").textContent = `v${await sc.version()}`;
    $("serverUrl").value = settings.serverUrl;
    await renderEvent();
    await renderDisplays();
    renderAppearance();
    renderTwitch();
    renderObs();
    status = await sc.getStatus();
    renderStatus();
  })();
})();
