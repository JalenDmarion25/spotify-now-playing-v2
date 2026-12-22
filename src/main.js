const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { WebviewWindow, getAll } = window.__TAURI__.webviewWindow;
const { open: openDialog } = window.__TAURI__.dialog;

document.addEventListener("DOMContentLoaded", async () => {
  const statusEl = document.getElementById("status");
  const localDirEl = document.getElementById("local-dir");
  const nowPlayingEl = document.getElementById("now-playing");
  const artworkEl = document.getElementById("artwork");
  const exportToggle = document.getElementById("export-toggle");
  const connectForm = document.getElementById("connect-form");
  const chooseBtn = document.getElementById("choose-folder");
  const gsmtcFilterRow = document.getElementById("gsmtc-filter-row");
  const gsmtcAppFilter = document.getElementById("gsmtc-app-filter");
  const SOURCE_KEY = "source:mode"; // "spotify" | "gsmtc"
  const GSMTC_APP_KEY = "gsmtc:app"; // "spotify" | "apple" | "ytm"
  const dd = document.getElementById("gsmtc-dd");
  const btn = dd.querySelector("#gsmtc-dd-btn");
  const label = dd.querySelector("#gsmtc-dd-label");
  const menu = dd.querySelector(".dd-menu");
  const opts = Array.from(menu.querySelectorAll('[role="option"]'));

  // init from storage (default spotify)
  const stored = localStorage.getItem(GSMTC_APP_KEY) || "spotify";
  dd.dataset.value = stored;
  label.textContent =
    { spotify: "Spotify", apple: "Apple Music", ytm: "YouTube Music" }[
      stored
    ] || "Spotify";
  opts.forEach((o) =>
    o.setAttribute("aria-selected", String(o.dataset.value === stored))
  );

  // open/close
  function open() {
    dd.classList.add("open");
    btn.setAttribute("aria-expanded", "true");
  }
  function close() {
    dd.classList.remove("open");
    btn.setAttribute("aria-expanded", "false");
  }
  function toggle() {
    dd.classList.contains("open") ? close() : open();
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggle();
  });

  // choose an option
  async function choose(value, text) {
    try {
      await invoke("set_gsmtc_app", { value });
    } catch {}
    dd.dataset.value = value;
    label.textContent = text;
    opts.forEach((o) =>
      o.setAttribute("aria-selected", String(o.dataset.value === value))
    );
    localStorage.setItem(GSMTC_APP_KEY, value);

    // tell the widget about the new filter
    try {
      await window.__TAURI__.event.emit("gsmtc_app_filter_update", { value });
    } catch {}
    close();
  }

  opts.forEach((o) => {
    o.addEventListener("click", (e) => {
      e.stopPropagation();
      choose(o.dataset.value, o.textContent.trim());
    });
    o.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        choose(o.dataset.value, o.textContent.trim());
      }
      if (e.key === "Escape") close();
    });
  });

  // close on outside click / Esc
  document.addEventListener("click", (e) => {
    if (!dd.contains(e.target)) close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
  });

  // ensure dropdown remains clickable (your app uses global drag region)
  dd.style.webkitAppRegion = "no-drag";
  btn.style.webkitAppRegion = "no-drag";
  menu.style.webkitAppRegion = "no-drag";

  function getSourceMode() {
    return localStorage.getItem(SOURCE_KEY) || "spotify";
  }
  function setSourceMode(mode) {
    localStorage.setItem(SOURCE_KEY, mode);
  }
  async function broadcastSourceMode(mode = getSourceMode()) {
    try {
      await window.__TAURI__.event.emit("source_mode_update", { mode });
    } catch {}
  }

  function makeDropdown(rootEl, { get, set, onChange, labelMap }) {
    if (!rootEl) return null;
    const toggleBtn = rootEl.querySelector(".dd-toggle");
    const labelEl = rootEl.querySelector(".dd-label");
    const menuEl = rootEl.querySelector(".dd-menu");
    const options = Array.from(menuEl.querySelectorAll('[role="option"]'));

    // prevent window-drag from swallowing clicks
    rootEl.style.webkitAppRegion = "no-drag";
    toggleBtn.style.webkitAppRegion = "no-drag";
    menuEl.style.webkitAppRegion = "no-drag";

    function open() {
      rootEl.classList.add("open");
      toggleBtn.setAttribute("aria-expanded", "true");
    }
    function close() {
      rootEl.classList.remove("open");
      toggleBtn.setAttribute("aria-expanded", "false");
    }
    function toggle() {
      rootEl.classList.contains("open") ? close() : open();
    }

    toggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggle();
    });
    document.addEventListener("click", (e) => {
      if (!rootEl.contains(e.target)) close();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
    });

    async function choose(value) {
      set(value);

      // reflect UI
      labelEl.textContent = labelMap?.[value] ?? value;
      rootEl.dataset.value = value;
      options.forEach((o) =>
        o.setAttribute("aria-selected", String(o.dataset.value === value))
      );

      await onChange?.(value);
      close();
    }

    options.forEach((o) => {
      o.addEventListener("click", (e) => {
        e.stopPropagation();
        choose(o.dataset.value);
      });
      o.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          choose(o.dataset.value);
        }
        if (e.key === "Escape") close();
      });
    });

    // init from storage
    const initial = get();
    labelEl.textContent = labelMap?.[initial] ?? initial;
    rootEl.dataset.value = initial;
    options.forEach((o) =>
      o.setAttribute("aria-selected", String(o.dataset.value === initial))
    );

    return { choose };
  }

  // ---- Make #source-dd the single source of truth
  const SOURCE_LABELS = {
    gsmtc: "Windows GSMTC (Recommended)",
    spotify: "Spotify API",
  };

  const sourceDdEl = document.getElementById("source-dd");

  // Pull persisted values from Rust settings.json and seed localStorage/UI once.
  await (async function hydrateFromSettings() {
    try {
      const persistedMode = await invoke("get_source_mode");
      if (persistedMode === "gsmtc" || persistedMode === "spotify") {
        localStorage.setItem(SOURCE_KEY, persistedMode);
      }
    } catch {}
    try {
      const persistedG = await invoke("get_gsmtc_app");
      if (
        persistedG === "spotify" ||
        persistedG === "apple" ||
        persistedG === "ytm"
      ) {
        localStorage.setItem(GSMTC_APP_KEY, persistedG);
        // reflect immediately in the GSMTC app dropdown label/selection
        const val = persistedG;
        dd.dataset.value = val;
        label.textContent = {
          spotify: "Spotify",
          apple: "Apple Music",
          ytm: "YouTube Music",
        }[val];
        opts.forEach((o) =>
          o.setAttribute("aria-selected", String(o.dataset.value === val))
        );
      }
    } catch {}
  })();

  const sourceDD = makeDropdown(sourceDdEl, {
    get: () => getSourceMode(),
    set: (mode) => setSourceMode(mode),
    onChange: async (mode) => {
      try {
        await invoke("set_source_mode", { mode });
      } catch {}
      applySourceVisibility(mode);
      await broadcastSourceMode(mode);
      await broadcastGSMTCAppFilter(getGSMTCAppFilter());
    },
    labelMap: SOURCE_LABELS,
  });

  const initialMode = getSourceMode();
  applySourceVisibility(initialMode);
  broadcastSourceMode(initialMode);
  broadcastGSMTCAppFilter(getGSMTCAppFilter());

  // --- Poll GSMTC and log when the track changes ---
  let lastGSMTCKey = "";

  function gsmKey(d) {
    const isPlaying =
      (d?.status || "").toLowerCase() === "playing" ||
      (d?.status || "").toLowerCase() === "paused" ||
      d?.position_ms != null;

    if (!isPlaying) return null;

    const title = (d?.title || "").trim().toLowerCase();
    const artists = (Array.isArray(d?.artists) ? d.artists : [d?.artist || ""])
      .map((a) => (a || "").trim().toLowerCase())
      .filter(Boolean)
      .join(","); // stable joined list
    const album = (d?.album || "").trim().toLowerCase();

    if (!title && !artists && !album) return null;
    return [title, artists, album].join("||");
  }

  function normalizeGsmtcToNowPlaying(d) {
    if (!d) return null;

    const status = (d?.status || "").toLowerCase();
    const active =
      ["playing", "paused"].includes(status) || d?.position_ms != null;

    if (!active) {
      return {
        is_playing: false,
        track_name: null,
        artists: [],
        album: null,
        artwork_url: null,
        artwork_path: null,
      };
    }

    const track_name = (d?.title || "").trim();
    const artists =
      Array.isArray(d?.artists) && d.artists.length
        ? d.artists
        : (d?.artist || "").trim()
        ? [(d?.artist || "").trim()]
        : [];

    const album = (d?.album || "").trim() || null;

    return {
      is_playing: true,
      track_name,
      artists,
      album,
      artwork_url: null,
      artwork_path: d?.artwork_path || null,
    };
  }

  async function pollGSMTC() {
    if (getSourceMode() !== "gsmtc") return;
    try {
      const d = await window.__TAURI__.core.invoke("get_current_playing_gsmtc");
      if (getSourceMode() !== "gsmtc") return;
      const key = gsmKey(d);

      const np = normalizeGsmtcToNowPlaying(d);
      maybeExport(np);

      if (key && key !== lastGSMTCKey) {
        lastGSMTCKey = key;

        const artistsText =
          Array.isArray(d?.artists) && d.artists.length
            ? d.artists.join(", ")
            : d?.artist || "?";
      }

      // Render every poll (cheap)
      renderNowPlayingGSMTC(d);
    } catch (e) {
      // optional: quiet
    }
  }

  // kick off immediately, then poll every 2s
  const gsmPoll = setInterval(pollGSMTC, 2000);

  // (optional) stop polling when page unloads
  window.addEventListener("beforeunload", () => clearInterval(gsmPoll));

  const THEME_KEYS = {
    bg: "theme:bg",
    title: "theme:title",
    meta: "theme:meta",
  };

  let exportEnabled = JSON.parse(
    localStorage.getItem("exportEnabled") || "false"
  );
  if (exportToggle) exportToggle.checked = exportEnabled;
  let exportDir = null;
  let lastExportKey = "";

  const showLocalDir = (dir) => {
    if (!localDirEl) return;
    localDirEl.textContent = dir
      ? `Local folder set: ${dir}`
      : "Art folder: (none set)";
  };

  function applySourceVisibility(mode) {
    const isGsmtc = mode === "gsmtc";
    if (connectForm) connectForm.style.display = isGsmtc ? "none" : "";
    if (chooseBtn) chooseBtn.style.display = isGsmtc ? "none" : "";
    if (statusEl) statusEl.style.display = isGsmtc ? "none" : "";
    if (localDirEl) localDirEl.style.display = isGsmtc ? "none" : "";
    if (gsmtcFilterRow) gsmtcFilterRow.style.display = isGsmtc ? "" : "none";

    document.documentElement.setAttribute("data-source-mode", mode);
  }

  function getGSMTCAppFilter() {
    return localStorage.getItem(GSMTC_APP_KEY) || "spotify";
  }

  async function broadcastGSMTCAppFilter(value = getGSMTCAppFilter()) {
    try {
      await window.__TAURI__.event.emit("gsmtc_app_filter_update", { value });
    } catch {}
  }

  function getTheme() {
    return {
      bg: localStorage.getItem(THEME_KEYS.bg) || "#2f2f2f",
      title: localStorage.getItem(THEME_KEYS.title) || "#00cf00",
      meta: localStorage.getItem(THEME_KEYS.meta) || "#ffffff",
    };
  }
  function setTheme(theme) {
    localStorage.setItem(THEME_KEYS.bg, theme.bg);
    localStorage.setItem(THEME_KEYS.title, theme.title);
    localStorage.setItem(THEME_KEYS.meta, theme.meta);
  }
  function applyThemeToMain() {
    document.body.style.backgroundColor = "#2f2f2f";
  }

  async function broadcastTheme(theme) {
    try {
      await window.__TAURI__.event.emit("theme_update", theme);
    } catch {}
  }

  // Seed others (widget/settings) with current theme
  broadcastTheme(getTheme());

  // Seed main window & broadcast once on boot
  const bootTheme = getTheme();
  applyThemeToMain(bootTheme);
  broadcastTheme(bootTheme);

  // Broadcast current source once on boot (widget will pick it up)
  broadcastSourceMode(getSourceMode());
  broadcastGSMTCAppFilter(getGSMTCAppFilter());

  // Respond when a window asks for the current source
  await listen("request_gsmtc_app_filter", async () => {
    await broadcastGSMTCAppFilter(getGSMTCAppFilter());
  });

  // Respond when someone asks for the current theme (widget/settings)
  await listen("request_theme", async () => {
    await broadcastTheme(getTheme());
  });

  // Persist changes coming from the settings window, then broadcast
  await listen("theme_change", async (evt) => {
    const next = {
      bg: evt?.payload?.bg || "#2f2f2f",
      title: evt?.payload?.title || "#00cf00",
      meta: evt?.payload?.meta || "#ffffff",
    };
    setTheme(next);
    await broadcastTheme(next);
  });

  await listen("request_source_mode", async () => {
    await broadcastSourceMode(getSourceMode());
  });

  async function ensureExportDir() {
    if (exportDir) return exportDir;

    // Prefer the stored folder ...
    try {
      const saved = await invoke("get_local_art_dir");
      if (saved) {
        exportDir = saved;
        return exportDir;
      }
    } catch {}

    const dir = await openDialog({ directory: true, multiple: false });
    if (!dir) throw new Error("No export folder selected.");
    await invoke("set_local_art_dir", { path: dir });
    showLocalDir(dir);
    exportDir = dir;
    return exportDir;
  }

  function trackKey(d) {
    return [
      d?.track_name || "",
      (d?.artists || []).join(","),
      d?.album || "",
    ].join("||");
  }

  async function exportCurrent(d) {
    if (!d) return;
    const exportedTo = await invoke("write_now_playing_assets", {
      payload: {
        trackName: d.track_name || "",
        artists: d.artists || [],
        album: d.album || null,
        artworkUrl: d.artwork_url || null,
        artworkPath: d.artwork_path || null,
      },
    });
  }

  function maybeExport(d) {
    if (!exportEnabled || !d || !d.is_playing) return;
    const mode = getSourceMode();

    if (mode !== "spotify" && mode !== "gsmtc") return;
    
    const key = trackKey(d);
    if (key === lastExportKey) return; // same song => skip
    lastExportKey = key;
    exportCurrent(d).catch((err) =>
      setStatus("Export failed: " + err, "error")
    );
  }

  if (exportToggle) {
    exportToggle.addEventListener("change", async (e) => {
      exportEnabled = e.target.checked;
      localStorage.setItem("exportEnabled", JSON.stringify(exportEnabled));
      if (exportEnabled) {
        lastExportKey = "";
        try {
          if (getSourceMode() === "spotify") {
            const d = await invoke("get_current_playing");
            if (getSourceMode() === "spotify") await maybeExport(d);
          }
        } catch {}
      }
    });
  }

  // load and display the saved folder on startup
  try {
    const existingDir = await invoke("get_local_art_dir");
    showLocalDir(existingDir || null);
  } catch {
    showLocalDir(null);
  }

  function setStatus(text, type) {
    statusEl.textContent = text;
    statusEl.className = ""; // clear previous classes
    if (type) statusEl.classList.add(type);
  }

  function renderNowPlayingGSMTC(d) {
    if (!d) return;

    const np = document.getElementById("now-playing");
    const art = document.getElementById("artwork");
    if (!np || !art) return;

    art.style.display = "none";
    art.removeAttribute("src");
    np.textContent = "";

    const status = (d?.status || "").toLowerCase();
    const active =
      ["playing", "paused"].includes(status) || d?.position_ms != null;
    if (!active) {
      np.textContent = "Nothing is currently playing.";
      return;
    }

    const title = (d?.title || "").trim();
    const artistsText =
      Array.isArray(d?.artists) && d.artists.length
        ? d.artists.join(", ")
        : (d?.artist || "").trim(); // fallback if array missing
    const album = (d?.album || "").trim();

    if (title || artistsText || album) {
      np.textContent = `▶ ${title}${artistsText ? " — " + artistsText : ""}${
        album ? " — " + album : ""
      }`;
    }

    if (d?.artwork_path) {
      art.src = convertFileSrc(d.artwork_path);
      art.style.display = "block";
    }
  }

  function renderNowPlaying(d) {
    if (!artworkEl) return;

    // reset visuals
    artworkEl.style.display = "none";
    artworkEl.removeAttribute("src");
    if (nowPlayingEl) nowPlayingEl.textContent = "";

    // nothing playing
    if (!d || !d.is_playing || (!d.artwork_url && !d.artwork_path)) {
      if (nowPlayingEl)
        nowPlayingEl.textContent = "Nothing is currently playing.";
      return;
    }

    // show text
    if (d.track_name && nowPlayingEl) {
      const artists = (d.artists || []).join(", ");
      const album = d.album ? ` — ${d.album}` : "";
      nowPlayingEl.textContent = `▶ ${d.track_name}${
        artists ? " — " + artists : ""
      }${album}`;
    }

    // show art
    if (d.artwork_url) artworkEl.src = d.artwork_url;
    else if (d.artwork_path) artworkEl.src = convertFileSrc(d.artwork_path);
    artworkEl.style.display = "block";

    maybeExport(d);
  }

  // Spotify connection events. The backend retries temporary errors and only
  // emits auth_lost after a confirmed terminal authorization failure.
  let spotifyStatusPending = true;
  await listen("spotify_connected", () => {
    if (spotifyStatusPending) {
      setStatus("Connected!!!", "connected");
      spotifyStatusPending = false;
    }
  });
  await listen("spotify_retrying", (evt) => {
    spotifyStatusPending = true;
    setStatus("Retrying Spotify: " + evt.payload, "not-connected");
  });
  await listen("now_playing_update", async (evt) => {
    if (getSourceMode() !== "spotify") return;
    const d = evt.payload;
    renderNowPlaying(d);
    await maybeExport(d);
  });
  await listen("auth_lost", () => {
    spotifyStatusPending = true;
    setStatus("Spotify authorization expired. Connect again.", "not-connected");
    if (getSourceMode() === "spotify") renderNowPlaying(null);
  });

  // Register listeners before starting the watcher. A saved session may be
  // waiting for network recovery; do not claim it is connected prematurely.
  setStatus("Checking Spotify connection...", "not-connected");
  try {
    const restored = await invoke("restore_spotify");
    if (!restored) setStatus("Not connected", "not-connected");
  } catch (e) {
    setStatus("Spotify restore failed: " + e, "error");
  }

  // choose local folder (requires tauri-plugin-dialog on the Rust side)
  if (chooseBtn) {
    chooseBtn.addEventListener("click", async () => {
      const dir = await openDialog({ directory: true, multiple: false });
      if (dir) {
        await invoke("set_local_art_dir", { path: dir });
        showLocalDir(dir);
        try {
          const d = await invoke("get_current_playing");
          if (getSourceMode() === "spotify") renderNowPlaying?.(d);
        } catch {}
      }
    });
  }

  // connect button
  const form = document.getElementById("connect-form");
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      spotifyStatusPending = true;
      setStatus("Connecting to Spotify...", "not-connected");
      try {
        await invoke("connect_spotify");
        // A successful playback request confirms the connection via the event.
      } catch (err) {
        setStatus("Connect failed: " + err, "error");
      }
    });
  }

  // refresh button
  const refresh = document.getElementById("refresh-btn");
  if (refresh) {
    refresh.addEventListener("click", async () => {
      try {
        const d = await invoke("get_current_playing");
        if (getSourceMode() === "spotify") renderNowPlaying(d);
      } catch (err) {
        // Keep the last valid track during a temporary failure.
        console.warn("[spotify] Refresh failed:", err);
      }
    });
  }

  // widget window toggle: reliable close/open
  const openWidgetBtn = document.getElementById("open-widget");
  if (openWidgetBtn) {
    const WIDGET_LABEL_OPEN = "Open Widget Window";
    const WIDGET_LABEL_CLOSE = "Close Widget Window";

    // Strong reference to avoid quirks with lookups
    let widgetWin = null;

    async function findExistingWidget() {
      // If we already have a ref and it isn't destroyed, use it.
      if (widgetWin && typeof widgetWin.emit === "function") return widgetWin;

      try {
        if (typeof WebviewWindow.getByLabel === "function") {
          const maybe = WebviewWindow.getByLabel("widget");
          widgetWin = typeof maybe?.then === "function" ? await maybe : maybe;
        } else if (typeof getAll === "function") {
          const list = await getAll();
          widgetWin = (list || []).find((w) => w.label === "widget") || null;
        }
      } catch (e) {
        console.error("[widget] lookup failed:", e);
        widgetWin = null;
      }
      return widgetWin;
    }

    async function setWidgetBtnState() {
      const exists = !!(await findExistingWidget());
      openWidgetBtn.textContent = exists
        ? WIDGET_LABEL_CLOSE
        : WIDGET_LABEL_OPEN;
    }

    // init label (in case widget is already open)
    await setWidgetBtnState();

    async function openWidget() {
      const url = new URL("widget.html", window.location.href).toString();
      widgetWin = new WebviewWindow("widget", {
        url,
        title: "Widget",
        width: 380,
        height: 80,
        resizable: false,
        maximizable: false,
        decorations: false,
        transparent: true,
      });

      widgetWin.once("tauri://created", async () => {
        await setWidgetBtnState();
        await broadcastTheme(getTheme());
        widgetWin.setFocus().catch(() => {});
      });
      widgetWin.once("tauri://destroyed", async () => {
        widgetWin = null;
        await setWidgetBtnState();
      });

      // Reflect "open" immediately
      await setWidgetBtnState();
    }

    async function closeWidget() {
      const w = await findExistingWidget();
      if (!w) return;

      try {
        if (typeof w.close === "function") {
          await w.close();
          return;
        }
      } catch (e) {
        console.warn("[widget] close() failed:", e);
      }

      try {
        if (typeof w.destroy === "function") {
          await w.destroy();
          return;
        }
      } catch (e) {
        console.error("[widget] destroy() failed:", e);
      }
    }

    openWidgetBtn.addEventListener("click", async () => {
      const exists = !!(await findExistingWidget());
      if (exists) {
        await closeWidget();
        await setWidgetBtnState();
      } else {
        await openWidget();
      }
    });

    // Keep label synced if something else opens/closes the widget
    const _syncInterval = setInterval(setWidgetBtnState, 1000);
    window.addEventListener("beforeunload", () => clearInterval(_syncInterval));
  }

  const openSettingsBtn = document.getElementById("open-settings");
  if (openSettingsBtn) {
    async function findSettings() {
      try {
        if (typeof WebviewWindow.getByLabel === "function") {
          const maybe = WebviewWindow.getByLabel("settings");
          return typeof maybe?.then === "function" ? await maybe : maybe;
        } else if (typeof getAll === "function") {
          const list = await getAll();
          return (list || []).find((w) => w.label === "settings") || null;
        }
      } catch (e) {
        console.error("[settings] lookup failed:", e);
      }
      return null;
    }

    openSettingsBtn.addEventListener("click", async () => {
      const existing = await findSettings();
      if (existing) {
        try {
          await existing.setFocus();
        } catch {}
        return;
      }

      const url = new URL("settings.html", window.location.href).toString();
      const win = new WebviewWindow("settings", {
        url,
        title: "Settings",
        width: 380,
        height: 220,
        resizable: false,
        maximizable: false,
        decorations: true,
        transparent: false,
      });

      win.once("tauri://created", () => {
        console.log("[settings] created");
      });
      win.once("tauri://error", (e) => {
        console.error("[settings] failed to open:", e);
      });
    });
  }
});
