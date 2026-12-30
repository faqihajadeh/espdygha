/* global Chart, supabase */
(() => {
  const cfg = window.APP_CONFIG || {};
  const SUPABASE_URL = String(cfg.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const SUPABASE_KEY = String(cfg.SUPABASE_PUBLISHABLE_KEY || "").trim();
  const DEVICE_ID = String(cfg.DEVICE_ID || "esp32-lab-01").trim();
  const REFRESH_MS = Number(cfg.REFRESH_MS) || 10000;

  const state = {
    mode: "connecting", // "live" | "demo"
    sensorRows: [],
    predictionsById: new Map(),
    latestPrediction: null,
    config: {
      control_mode: "auto",
      manual_led_red: false,
      manual_led_green: true,
      distance_alert_cm: 25.0,
      temp_alert_c: 33.0,
      humidity_alert_pct: 80.0,
      active_model_version: "v1.0-baseline",
    },
    modelRegistry: null,
    distanceChart: null,
    envChart: null,
    realtimeChannel: null,
  };

  const els = {
    deviceIdLabel: document.getElementById("deviceIdLabel"),
    connBadge: document.getElementById("connectionBadge"),
    connText: document.getElementById("connectionText"),
    refreshBtn: document.getElementById("refreshBtn"),
    noticeBanner: document.getElementById("noticeBanner"),
    noticeText: document.getElementById("noticeText"),

    lastUpdateText: document.getElementById("lastUpdateText"),
    actualStatusLabel: document.getElementById("actualStatusLabel"),
    actualModeCaption: document.getElementById("actualModeCaption"),
    ledRedLamp: document.getElementById("ledRedLamp"),
    ledRedState: document.getElementById("ledRedState"),
    ledGreenLamp: document.getElementById("ledGreenLamp"),
    ledGreenState: document.getElementById("ledGreenState"),

    predLabel: document.getElementById("predLabel"),
    predConfidence: document.getElementById("predConfidence"),
    predRowRef: document.getElementById("predRowRef"),
    predModelVersion: document.getElementById("predModelVersion"),
    pendingCount: document.getElementById("pendingCount"),
    probNormal: document.getElementById("probNormal"),
    probNormalText: document.getElementById("probNormalText"),
    probWaspada: document.getElementById("probWaspada"),
    probWaspadaText: document.getElementById("probWaspadaText"),
    probBahaya: document.getElementById("probBahaya"),
    probBahayaText: document.getElementById("probBahayaText"),

    kpiDistance: document.getElementById("kpiDistance"),
    kpiDistanceHint: document.getElementById("kpiDistanceHint"),
    kpiTemp: document.getElementById("kpiTemp"),
    kpiTempHint: document.getElementById("kpiTempHint"),
    kpiHumidity: document.getElementById("kpiHumidity"),
    kpiHumHint: document.getElementById("kpiHumHint"),

    configForm: document.getElementById("configForm"),
    segBtns: Array.from(document.querySelectorAll(".seg-btn")),
    controlModeSelect: document.getElementById("controlModeSelect"),
    modeHelp: document.getElementById("modeHelp"),
    manualLedControls: document.getElementById("manualLedControls"),
    manualRedToggle: document.getElementById("manualRedToggle"),
    manualGreenToggle: document.getElementById("manualGreenToggle"),
    distAlertInput: document.getElementById("distAlertInput"),
    tempAlertInput: document.getElementById("tempAlertInput"),
    humAlertInput: document.getElementById("humAlertInput"),
    saveConfigBtn: document.getElementById("saveConfigBtn"),
    configStatusMsg: document.getElementById("configStatusMsg"),

    regVersion: document.getElementById("regVersion"),
    regAlgo: document.getElementById("regAlgo"),
    regAcc: document.getElementById("regAcc"),
    regF1: document.getElementById("regF1"),
    regSamples: document.getElementById("regSamples"),
    regTrainedAt: document.getElementById("regTrainedAt"),

    historyTableBody: document.getElementById("historyTableBody"),
    exportCsvBtn: document.getElementById("exportCsvBtn"),
  };

  els.deviceIdLabel.textContent = DEVICE_ID;

  function isConfigured() {
    return (
      SUPABASE_URL.startsWith("https://") &&
      !SUPABASE_URL.includes("YOUR_PROJECT_REF") &&
      (SUPABASE_KEY.startsWith("sb_publishable_") || SUPABASE_KEY.startsWith("eyJ")) &&
      !SUPABASE_KEY.includes("YOUR_KEY_HERE")
    );
  }

  function supabaseHeaders(withJson = false) {
    const headers = { apikey: SUPABASE_KEY };
    if (SUPABASE_KEY.startsWith("eyJ")) {
      headers.Authorization = `Bearer ${SUPABASE_KEY}`;
    }
    if (withJson) {
      headers["Content-Type"] = "application/json";
      headers.Prefer = "return=representation";
    }
    return headers;
  }

  async function supaGet(pathAndQuery) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
      headers: supabaseHeaders(false),
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`HTTP ${res.status}: ${txt}`);
    }
    return res.json();
  }

  async function supaPatch(pathAndQuery, body) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
      method: "PATCH",
      headers: supabaseHeaders(true),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`HTTP ${res.status}: ${txt}`);
    }
    return res.json();
  }

  function setConnection(status, text) {
    els.connBadge.classList.remove("conn-connecting", "conn-live", "conn-demo", "conn-error");
    els.connBadge.classList.add(`conn-${status}`);
    els.connText.textContent = text;
  }

  function showNotice(msg) {
    if (!msg) {
      els.noticeBanner.classList.add("hidden");
      return;
    }
    els.noticeText.textContent = msg;
    els.noticeBanner.classList.remove("hidden");
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    return d.toLocaleTimeString("id-ID", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function fmtDateTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    return d.toLocaleString("id-ID", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function statusClass(label) {
    const upper = String(label || "NORMAL").toUpperCase();
    if (upper === "BAHAYA") return "status-bahaya";
    if (upper === "WASPADA") return "status-waspada";
    return "status-normal";
  }

  function pillClass(label) {
    const upper = String(label || "").toUpperCase();
    if (upper === "BAHAYA") return "pill-bahaya";
    if (upper === "WASPADA") return "pill-waspada";
    if (upper === "NORMAL") return "pill-normal";
    return "pill-pending";
  }

  function buildDemoData() {
    const now = Date.now();
    const samples = [
      [112.4, 27.2, 58.0, false, true, "NORMAL", 0.96, { NORMAL: 0.96, WASPADA: 0.03, BAHAYA: 0.01 }],
      [98.1, 27.6, 60.5, false, true, "NORMAL", 0.95, { NORMAL: 0.95, WASPADA: 0.04, BAHAYA: 0.01 }],
      [84.5, 28.4, 63.0, false, true, "NORMAL", 0.92, { NORMAL: 0.92, WASPADA: 0.07, BAHAYA: 0.01 }],
      [55.2, 29.8, 68.0, false, true, "NORMAL", 0.87, { NORMAL: 0.87, WASPADA: 0.11, BAHAYA: 0.02 }],
      [33.8, 31.2, 74.0, true, true, "WASPADA", 0.84, { NORMAL: 0.09, WASPADA: 0.84, BAHAYA: 0.07 }],
      [31.4, 31.8, 76.5, true, true, "WASPADA", 0.88, { NORMAL: 0.04, WASPADA: 0.88, BAHAYA: 0.08 }],
      [22.0, 33.6, 82.0, true, false, "BAHAYA", 0.97, { NORMAL: 0.01, WASPADA: 0.02, BAHAYA: 0.97 }],
      [14.5, 34.4, 85.0, true, false, "BAHAYA", 0.99, { NORMAL: 0.0, WASPADA: 0.01, BAHAYA: 0.99 }],
      [29.5, 31.5, 75.5, true, true, "WASPADA", 0.86, { NORMAL: 0.05, WASPADA: 0.86, BAHAYA: 0.09 }],
      [67.3, 28.9, 64.0, false, true, "NORMAL", 0.94, { NORMAL: 0.94, WASPADA: 0.05, BAHAYA: 0.01 }],
      [18.7, 33.9, 81.5, true, false, "BAHAYA", 0.96, { NORMAL: 0.01, WASPADA: 0.03, BAHAYA: 0.96 }],
      [79.0, 27.9, 61.0, false, true, "NORMAL", 0.95, { NORMAL: 0.95, WASPADA: 0.04, BAHAYA: 0.01 }],
    ];

    state.sensorRows = samples
      .map((s, idx) => {
        const id = 1001 + idx;
        const created_at = new Date(now - (samples.length - idx) * 180000).toISOString();
        const isPending = idx === samples.length - 1;
        if (!isPending) {
          state.predictionsById.set(id, {
            sensor_data_id: id,
            device_id: DEVICE_ID,
            predicted_label: s[5],
            confidence: s[6],
            probabilities: s[7],
            model_version: "v1.0-baseline",
            source: "github-actions",
            created_at,
          });
        }
        return {
          id,
          device_id: DEVICE_ID,
          distance_cm: s[0],
          distance_valid: true,
          temperature_c: s[1],
          humidity_pct: s[2],
          led_red: s[3],
          led_green: s[4],
          status: s[5],
          control_mode: "auto",
          is_predicted: !isPending,
          created_at,
        };
      })
      .reverse();

    state.latestPrediction = state.predictionsById.get(1011) || null;
    state.modelRegistry = {
      model_version: "v1.0-baseline",
      algorithm: "RandomForestClassifier",
      accuracy: 0.9889,
      f1_macro: 0.9875,
      sample_count: 900,
      trained_at: new Date(now - 3600000).toISOString(),
    };
  }

  async function fetchLiveData() {
    const [sensors, preds, configs, models] = await Promise.all([
      supaGet(
        `sensor_data?device_id=eq.${encodeURIComponent(DEVICE_ID)}&order=created_at.desc&limit=40&select=*`
      ),
      supaGet(
        `predictions?device_id=eq.${encodeURIComponent(DEVICE_ID)}&order=created_at.desc&limit=40&select=*`
      ),
      supaGet("device_config?id=eq.1&select=*"),
      supaGet("model_registry?order=trained_at.desc&limit=1&select=*").catch(() => []),
    ]);

    state.sensorRows = Array.isArray(sensors) ? sensors : [];
    state.predictionsById = new Map();
    if (Array.isArray(preds)) {
      for (const p of preds) {
        state.predictionsById.set(p.sensor_data_id, p);
      }
      state.latestPrediction = preds[0] || null;
    } else {
      state.latestPrediction = null;
    }

    if (Array.isArray(configs) && configs[0]) {
      state.config = { ...state.config, ...configs[0] };
    }
    state.modelRegistry = Array.isArray(models) && models[0] ? models[0] : null;
  }

  function applyModeUI(mode) {
    els.controlModeSelect.value = mode;
    for (const btn of els.segBtns) {
      btn.classList.toggle("active", btn.dataset.mode === mode);
    }
    els.manualLedControls.classList.toggle("hidden", mode !== "manual");

    if (mode === "manual") {
      els.modeHelp.innerHTML =
        "<strong>MANUAL:</strong> LED Merah &amp; Hijau dikendalikan langsung dari saklar di bawah.";
    } else if (mode === "ml") {
      els.modeHelp.innerHTML =
        "<strong>ML:</strong> ESP32 mengambil prediksi terbaru dari tabel <code>predictions</code> untuk mengatur LED.";
    } else {
      els.modeHelp.innerHTML =
        "<strong>AUTO:</strong> ESP32 menyalakan LED berdasarkan threshold lokal di bawah.";
    }
  }

  function renderConfig() {
    applyModeUI(state.config.control_mode || "auto");
    els.manualRedToggle.checked = Boolean(state.config.manual_led_red);
    els.manualGreenToggle.checked = Boolean(state.config.manual_led_green);
    els.distAlertInput.value = state.config.distance_alert_cm ?? 25;
    els.tempAlertInput.value = state.config.temp_alert_c ?? 33;
    els.humAlertInput.value = state.config.humidity_alert_pct ?? 80;

    els.kpiDistanceHint.textContent = `Threshold bahaya ≤ ${Number(state.config.distance_alert_cm ?? 25).toFixed(1)} cm`;
    els.kpiTempHint.textContent = `Threshold bahaya ≥ ${Number(state.config.temp_alert_c ?? 33).toFixed(1)} °C`;
    els.kpiHumHint.textContent = `Threshold bahaya ≥ ${Number(state.config.humidity_alert_pct ?? 80).toFixed(1)} %`;
  }

  function renderStatusAndKpi() {
    const latest = state.sensorRows[0];
    if (!latest) {
      els.actualStatusLabel.textContent = "MENUNGGU";
      els.actualStatusLabel.className = "status-value status-normal";
      els.lastUpdateText.textContent = "Belum ada data";
      els.kpiDistance.textContent = "—";
      els.kpiTemp.textContent = "—";
      els.kpiHumidity.textContent = "—";
      return;
    }

    const status = String(latest.status || "NORMAL").toUpperCase();
    els.actualStatusLabel.textContent = status;
    els.actualStatusLabel.className = `status-value ${statusClass(status)}`;
    els.actualModeCaption.innerHTML = `Mode aktif: <strong>${String(
      latest.control_mode || state.config.control_mode || "auto"
    ).toUpperCase()}</strong>`;
    els.lastUpdateText.textContent = `Update ${fmtTime(latest.created_at)}`;

    const redOn = Boolean(latest.led_red);
    const greenOn = Boolean(latest.led_green);
    els.ledRedLamp.classList.toggle("on", redOn);
    els.ledRedState.textContent = redOn ? "ON" : "OFF";
    els.ledGreenLamp.classList.toggle("on", greenOn);
    els.ledGreenState.textContent = greenOn ? "ON" : "OFF";

    els.kpiDistance.textContent =
      latest.distance_cm === null || latest.distance_cm === undefined
        ? "ERR"
        : Number(latest.distance_cm).toFixed(1);
    els.kpiTemp.textContent = Number(latest.temperature_c).toFixed(1);
    els.kpiHumidity.textContent = Number(latest.humidity_pct).toFixed(1);
  }

  function renderPrediction() {
    const pending = state.sensorRows.filter((r) => !r.is_predicted && !state.predictionsById.has(r.id)).length;
    els.pendingCount.textContent = String(pending);

    const pred = state.latestPrediction;
    if (!pred) {
      els.predLabel.textContent = "BELUM ADA";
      els.predLabel.className = "status-value status-waspada";
      els.predConfidence.textContent = "—";
      els.predRowRef.textContent = "baris #—";
      els.predModelVersion.textContent = state.config.active_model_version || "—";
      ["Normal", "Waspada", "Bahaya"].forEach((k) => {
        els[`prob${k}`].style.width = "0%";
        els[`prob${k}Text`].textContent = "0%";
      });
      return;
    }

    const label = String(pred.predicted_label || "NORMAL").toUpperCase();
    els.predLabel.textContent = label;
    els.predLabel.className = `status-value ${statusClass(label)}`;
    els.predConfidence.textContent = `${(Number(pred.confidence || 0) * 100).toFixed(1)}%`;
    els.predRowRef.textContent = pred.sensor_data_id ? `baris #${pred.sensor_data_id}` : "baris #—";
    els.predModelVersion.textContent = pred.model_version || "—";

    const probs = pred.probabilities || {};
    const pN = Math.round(Number(probs.NORMAL || 0) * 100);
    const pW = Math.round(Number(probs.WASPADA || 0) * 100);
    const pB = Math.round(Number(probs.BAHAYA || 0) * 100);

    els.probNormal.style.width = `${pN}%`;
    els.probNormalText.textContent = `${pN}%`;
    els.probWaspada.style.width = `${pW}%`;
    els.probWaspadaText.textContent = `${pW}%`;
    els.probBahaya.style.width = `${pB}%`;
    els.probBahayaText.textContent = `${pB}%`;
  }

  function renderModelRegistry() {
    const reg = state.modelRegistry;
    if (!reg) {
      els.regVersion.textContent = state.config.active_model_version || "v1.0-baseline";
      els.regAlgo.textContent = "RandomForestClassifier";
      els.regAcc.textContent = "Menunggu GitHub Actions";
      els.regF1.textContent = "—";
      els.regSamples.textContent = "—";
      els.regTrainedAt.textContent = "—";
      return;
    }
    els.regVersion.textContent = reg.model_version || "—";
    els.regAlgo.textContent = reg.algorithm || "—";
    els.regAcc.textContent = reg.accuracy != null ? `${(Number(reg.accuracy) * 100).toFixed(2)}%` : "—";
    els.regF1.textContent = reg.f1_macro != null ? Number(reg.f1_macro).toFixed(4) : "—";
    els.regSamples.textContent = reg.sample_count != null ? String(reg.sample_count) : "—";
    els.regTrainedAt.textContent = fmtDateTime(reg.trained_at);
  }

  function renderCharts() {
    if (typeof Chart === "undefined") return;
    const chronological = [...state.sensorRows].reverse();
    const labels = chronological.map((r) => fmtTime(r.created_at));
    const distances = chronological.map((r) =>
      r.distance_cm === null || r.distance_cm === undefined ? null : Number(r.distance_cm)
    );
    const temps = chronological.map((r) => Number(r.temperature_c));
    const hums = chronological.map((r) => Number(r.humidity_pct));

    const commonOptions = {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 250 },
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: {
          position: "top",
          labels: { boxWidth: 12, usePointStyle: true, font: { family: "Plus Jakarta Sans", size: 12 } },
        },
      },
      scales: {
        x: {
          ticks: { maxTicksLimit: 7, font: { family: "JetBrains Mono", size: 10 }, color: "#64748b" },
          grid: { display: false },
        },
        y: {
          ticks: { font: { family: "JetBrains Mono", size: 10 }, color: "#64748b" },
          grid: { color: "#e8eef5" },
        },
      },
    };

    if (!state.distanceChart) {
      state.distanceChart = new Chart(document.getElementById("distanceChart"), {
        type: "line",
        data: {
          labels,
          datasets: [
            {
              label: "Jarak (cm)",
              data: distances,
              borderColor: "#1d4ed8",
              backgroundColor: "rgba(29, 78, 216, 0.1)",
              fill: true,
              tension: 0.32,
              spanGaps: true,
              pointRadius: 2.5,
            },
          ],
        },
        options: commonOptions,
      });
    } else {
      state.distanceChart.data.labels = labels;
      state.distanceChart.data.datasets[0].data = distances;
      state.distanceChart.update();
    }

    if (!state.envChart) {
      state.envChart = new Chart(document.getElementById("envChart"), {
        type: "line",
        data: {
          labels,
          datasets: [
            {
              label: "Suhu (°C)",
              data: temps,
              borderColor: "#dc2626",
              backgroundColor: "rgba(220, 38, 38, 0.06)",
              tension: 0.32,
              pointRadius: 2.5,
              yAxisID: "y",
            },
            {
              label: "Kelembapan (%)",
              data: hums,
              borderColor: "#0f8a5f",
              backgroundColor: "rgba(15, 138, 95, 0.06)",
              tension: 0.32,
              pointRadius: 2.5,
              yAxisID: "y1",
            },
          ],
        },
        options: {
          ...commonOptions,
          scales: {
            ...commonOptions.scales,
            y: {
              position: "left",
              title: { display: true, text: "°C", font: { size: 11 } },
              grid: { color: "#e8eef5" },
            },
            y1: {
              position: "right",
              title: { display: true, text: "%", font: { size: 11 } },
              grid: { drawOnChartArea: false },
            },
          },
        },
      });
    } else {
      state.envChart.data.labels = labels;
      state.envChart.data.datasets[0].data = temps;
      state.envChart.data.datasets[1].data = hums;
      state.envChart.update();
    }
  }

  function renderTable() {
    const rows = state.sensorRows.slice(0, 20);
    if (rows.length === 0) {
      els.historyTableBody.innerHTML =
        '<tr><td colspan="9" class="table-empty">Belum ada baris di tabel <code>sensor_data</code>.</td></tr>';
      return;
    }

    els.historyTableBody.innerHTML = rows
      .map((row) => {
        const pred = state.predictionsById.get(row.id);
        const distText =
          row.distance_cm === null || row.distance_cm === undefined
            ? "INVALID"
            : Number(row.distance_cm).toFixed(1);
        const actualStatus = String(row.status || "NORMAL").toUpperCase();
        const predHtml = pred
          ? `<span class="pill ${pillClass(pred.predicted_label)}">${pred.predicted_label}</span>`
          : `<span class="pill pill-pending">Menunggu</span>`;
        const confText = pred ? `${(Number(pred.confidence || 0) * 100).toFixed(0)}%` : "—";

        return `
          <tr>
            <td class="mono">${fmtTime(row.created_at)}</td>
            <td class="mono">#${row.id}</td>
            <td class="mono">${distText}</td>
            <td class="mono">${Number(row.temperature_c).toFixed(1)}</td>
            <td class="mono">${Number(row.humidity_pct).toFixed(1)}</td>
            <td>
              <span class="led-dots" title="Merah: ${row.led_red ? "ON" : "OFF"}, Hijau: ${row.led_green ? "ON" : "OFF"}">
                <span class="dot-mini ${row.led_red ? "red-on" : ""}"></span>
                <span class="dot-mini ${row.led_green ? "green-on" : ""}"></span>
              </span>
            </td>
            <td><span class="pill ${pillClass(actualStatus)}">${actualStatus}</span></td>
            <td>${predHtml}</td>
            <td class="mono">${confText}</td>
          </tr>
        `;
      })
      .join("");
  }

  function renderAll() {
    renderConfig();
    renderStatusAndKpi();
    renderPrediction();
    renderModelRegistry();
    renderCharts();
    renderTable();
  }

  function setupRealtime() {
    if (state.realtimeChannel || typeof supabase === "undefined" || !isConfigured()) return;
    try {
      const client = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      state.realtimeChannel = client
        .channel("esp32-iot-ml-live")
        .on("postgres_changes", { event: "INSERT", schema: "public", table: "sensor_data" }, () => loadAndRender())
        .on("postgres_changes", { event: "INSERT", schema: "public", table: "predictions" }, () => loadAndRender())
        .on("postgres_changes", { event: "UPDATE", schema: "public", table: "device_config" }, () => loadAndRender())
        .subscribe((status) => {
          if (status === "SUBSCRIBED" && state.mode === "live") {
            setConnection("live", "Live Realtime");
          }
        });
    } catch {
      // Fallback otomatis ke polling berkala
    }
  }

  async function loadAndRender() {
    if (!isConfigured()) {
      state.mode = "demo";
      buildDemoData();
      setConnection("demo", "Mode Demo");
      showNotice("Isi dashboard/config.js dengan SUPABASE_URL & SUPABASE_PUBLISHABLE_KEY Anda untuk koneksi live.");
      renderAll();
      return;
    }

    try {
      await fetchLiveData();
      state.mode = "live";
      setConnection("live", "Live Supabase");
      showNotice("");
      renderAll();
      setupRealtime();
    } catch (err) {
      state.mode = "demo";
      if (state.sensorRows.length === 0) {
        buildDemoData();
      }
      setConnection("demo", "Mode Preview");
      showNotice(
        `Menampilkan data simulasi karena Supabase belum siap (${err.message}). Jalankan supabase/schema.sql di SQL Editor Supabase.`
      );
      renderAll();
    }
  }

  function exportCsv() {
    const header = [
      "id",
      "device_id",
      "distance_cm",
      "distance_valid",
      "temperature_c",
      "humidity_pct",
      "status",
      "predicted_label",
      "confidence",
      "created_at",
    ];
    const lines = [header.join(",")];
    for (const r of state.sensorRows) {
      const pred = state.predictionsById.get(r.id);
      lines.push(
        [
          r.id,
          r.device_id,
          r.distance_cm ?? "",
          r.distance_valid ?? true,
          r.temperature_c,
          r.humidity_pct,
          r.status,
          pred?.predicted_label ?? "",
          pred?.confidence ?? "",
          r.created_at,
        ].join(",")
      );
    }
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `sensor_data_${DEVICE_ID}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Event listeners
  els.segBtns.forEach((btn) => {
    btn.addEventListener("click", () => applyModeUI(btn.dataset.mode));
  });

  els.refreshBtn.addEventListener("click", loadAndRender);
  els.exportCsvBtn.addEventListener("click", exportCsv);

  els.configForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = {
      control_mode: els.controlModeSelect.value,
      manual_led_red: els.manualRedToggle.checked,
      manual_led_green: els.manualGreenToggle.checked,
      distance_alert_cm: Number(els.distAlertInput.value),
      temp_alert_c: Number(els.tempAlertInput.value),
      humidity_alert_pct: Number(els.humAlertInput.value),
    };

    els.saveConfigBtn.disabled = true;
    els.configStatusMsg.textContent = "Menyimpan…";

    try {
      if (state.mode === "live") {
        await supaPatch("device_config?id=eq.1", payload);
        state.config = { ...state.config, ...payload };
        els.configStatusMsg.textContent = "Tersimpan ke Supabase. ESP32 sync dalam ≤10 detik.";
      } else {
        state.config = { ...state.config, ...payload };
        els.configStatusMsg.textContent = "Tersimpan lokal (mode preview).";
      }
      renderConfig();
    } catch (err) {
      els.configStatusMsg.textContent = `Gagal simpan: ${err.message}`;
    } finally {
      els.saveConfigBtn.disabled = false;
    }
  });

  // Boot
  loadAndRender();
  setInterval(() => {
    if (state.mode === "live") loadAndRender();
  }, REFRESH_MS);
})();
