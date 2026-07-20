(() => {
  'use strict';

  const STORAGE_KEY = 'aptHeatmap.v2';
  const MAX_IMAGE_DIM = 1600;
  const DEFAULT_SETTINGS = {
    referenceMbps: 100, testSize: 'quick', showLabels: false,
    strideLength: 0.75, sampleIntervalSec: 3,
  };
  const PING_ATTEMPTS = 6;
  const PING_TIMEOUT_MS = 3000;
  const DOWNLOAD_TIMEOUT_MS = 12000;
  const WALK_PING_ATTEMPTS = 3;

  // step detector (simple peak-with-hysteresis pedometer over accelerometer magnitude)
  const STEP_THRESHOLD_HIGH = 1.5; // m/s^2 above the rolling gravity baseline
  const STEP_THRESHOLD_LOW = 0.5;
  const STEP_MIN_INTERVAL_MS = 300;

  // score -> color anchors, taken from the app's fixed status scale
  // (good / warning / serious / critical) - never reused for anything else.
  const COLOR_STOPS = [
    { s: 0,      c: [0xd0, 0x3b, 0x3b] }, // critical
    { s: 33.34,  c: [0xec, 0x83, 0x5a] }, // serious
    { s: 66.67,  c: [0xfa, 0xb2, 0x19] }, // warning
    { s: 100,    c: [0x0c, 0xa3, 0x0c] }, // good
  ];

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const uid = () => 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  function debounce(fn, ms) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  }

  function colorForScoreRGB(score) {
    const s = clamp(score, 0, 100);
    for (let i = 0; i < COLOR_STOPS.length - 1; i++) {
      const a = COLOR_STOPS[i], b = COLOR_STOPS[i + 1];
      if (s >= a.s && s <= b.s) {
        const t = (s - a.s) / (b.s - a.s);
        return [
          Math.round(a.c[0] + (b.c[0] - a.c[0]) * t),
          Math.round(a.c[1] + (b.c[1] - a.c[1]) * t),
          Math.round(a.c[2] + (b.c[2] - a.c[2]) * t),
        ];
      }
    }
    return COLOR_STOPS[COLOR_STOPS.length - 1].c;
  }
  const colorForScoreCSS = (score) => `rgb(${colorForScoreRGB(score).join(',')})`;

  function qualityLabel(point) {
    if (point.dead) return 'Нет сети';
    if (point.score >= 85) return 'Отлично';
    if (point.score >= 60) return 'Хорошо';
    if (point.score >= 35) return 'Слабо';
    return 'Плохо';
  }

  function formatRelativeTime(ts) {
    const diff = Date.now() - ts;
    const min = Math.floor(diff / 60000);
    if (min < 1) return 'только что';
    if (min < 60) return `${min} мин назад`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr} ч назад`;
    const days = Math.floor(hr / 24);
    return `${days} дн назад`;
  }

  // ---------------------------------------------------------------- state

  let state = {
    image: null, // { dataUrl, w, h }
    points: [],  // { id, x, y, ts, ping, mbps, score, dead, timedOut, conn } - manual mode, x/y normalized 0..1
    walk: {
      path: [],    // { x, y, t } in meters, dead-reckoned trail
      samples: [], // { x, y, t, ping, mbps, score, dead } in meters, periodic measurements while walking
    },
    settings: { ...DEFAULT_SETTINGS },
  };

  let addMode = false;
  let testing = false;
  let openPopoverId = null;

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        state.image = parsed.image || null;
        state.points = Array.isArray(parsed.points) ? parsed.points : [];
        state.walk = {
          path: Array.isArray(parsed.walk && parsed.walk.path) ? parsed.walk.path : [],
          samples: Array.isArray(parsed.walk && parsed.walk.samples) ? parsed.walk.samples : [],
        };
        state.settings = { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) };
      }
    } catch (e) {
      console.warn('Не удалось прочитать сохранённые данные:', e);
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      showToast('Не получилось сохранить данные (возможно, план слишком большой). Экспортируйте JSON вручную.', 4000);
      console.warn(e);
    }
  }

  // ---------------------------------------------------------------- DOM refs

  const el = {
    floorplanInput: document.getElementById('floorplanInput'),
    settingsBtn: document.getElementById('settingsBtn'),
    addPointBtn: document.getElementById('addPointBtn'),
    statRow: document.getElementById('statRow'),
    mapWrap: document.getElementById('mapWrap'),
    mapCanvas: document.getElementById('mapCanvas'),
    markerCanvas: document.getElementById('markerCanvas'),
    hintBanner: document.getElementById('hintBanner'),
    emptyHint: document.getElementById('emptyHint'),
    pulseMarker: document.getElementById('pulseMarker'),
    popover: document.getElementById('popover'),
    toast: document.getElementById('toast'),
    snapshotBtn: document.getElementById('snapshotBtn'),
    exportBtn: document.getElementById('exportBtn'),
    importInput: document.getElementById('importInput'),
    pointsTableBody: document.getElementById('pointsTableBody'),
    tableEmpty: document.getElementById('tableEmpty'),
    clearPointsBtn: document.getElementById('clearPointsBtn'),
    settingsModal: document.getElementById('settingsModal'),
    referenceMbpsInput: document.getElementById('referenceMbpsInput'),
    strideLengthInput: document.getElementById('strideLengthInput'),
    sampleIntervalInput: document.getElementById('sampleIntervalInput'),
    showLabelsInput: document.getElementById('showLabelsInput'),
    removeImageBtn: document.getElementById('removeImageBtn'),
    settingsCloseBtn: document.getElementById('settingsCloseBtn'),

    tabWalk: document.getElementById('tabWalk'),
    tabManual: document.getElementById('tabManual'),
    walkPanel: document.getElementById('walkPanel'),
    manualPanel: document.getElementById('manualPanel'),

    walkStartBtn: document.getElementById('walkStartBtn'),
    walkPauseBtn: document.getElementById('walkPauseBtn'),
    walkStopBtn: document.getElementById('walkStopBtn'),
    walkHereBtn: document.getElementById('walkHereBtn'),
    walkStatRow: document.getElementById('walkStatRow'),
    walkMapWrap: document.getElementById('walkMapWrap'),
    walkCanvas: document.getElementById('walkCanvas'),
    walkEmptyHint: document.getElementById('walkEmptyHint'),
    walkScaleBar: document.getElementById('walkScaleBar'),
    walkScaleBarLine: document.getElementById('walkScaleBarLine'),
    walkScaleBarLabel: document.getElementById('walkScaleBarLabel'),
    clearWalkBtn: document.getElementById('clearWalkBtn'),
  };

  const mapCtx = el.mapCanvas.getContext('2d');
  const markerCtx = el.markerCanvas.getContext('2d');
  const walkCtx = el.walkCanvas.getContext('2d');

  // ---------------------------------------------------------------- toast

  let toastTimer = null;
  function showToast(text, autoHideMs) {
    el.toast.textContent = text;
    el.toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    if (autoHideMs) toastTimer = setTimeout(hideToast, autoHideMs);
  }
  function hideToast() { el.toast.hidden = true; }

  // ---------------------------------------------------------------- image handling

  function handleImageFile(file) {
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let w = img.naturalWidth, h = img.naturalHeight;
        const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(w, h));
        w = Math.round(w * scale);
        h = Math.round(h * scale);
        const off = document.createElement('canvas');
        off.width = w; off.height = h;
        off.getContext('2d').drawImage(img, 0, 0, w, h);
        state.image = { dataUrl: off.toDataURL('image/jpeg', 0.85), w, h };
        saveState();
        applyMapAspect();
        renderAll();
      };
      img.onerror = () => showToast('Не удалось загрузить изображение.', 3000);
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  function applyMapAspect() {
    if (state.image) {
      el.mapWrap.style.aspectRatio = `${state.image.w} / ${state.image.h}`;
    } else {
      el.mapWrap.style.aspectRatio = '4 / 3';
    }
  }

  // ---------------------------------------------------------------- canvas sizing

  function sizeCanvases() {
    const rect = el.mapWrap.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    for (const c of [el.mapCanvas, el.markerCanvas]) {
      c.width = Math.max(1, Math.round(rect.width * dpr));
      c.height = Math.max(1, Math.round(rect.height * dpr));
    }
    mapCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    markerCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { width: rect.width, height: rect.height };
  }

  // ---------------------------------------------------------------- drawing: base + heat

  let cachedImgEl = null;
  let cachedImgSrc = null;

  function drawBaseAndHeat() {
    const { width: w, height: h } = sizeCanvases();
    mapCtx.clearRect(0, 0, w, h);

    if (state.image) {
      if (cachedImgSrc !== state.image.dataUrl) {
        cachedImgEl = new Image();
        cachedImgEl.src = state.image.dataUrl;
        cachedImgSrc = state.image.dataUrl;
      }
      if (cachedImgEl && cachedImgEl.complete) {
        mapCtx.drawImage(cachedImgEl, 0, 0, w, h);
      } else if (cachedImgEl) {
        cachedImgEl.onload = () => drawBaseAndHeat();
      }
    } else {
      mapCtx.fillStyle = getComputedStyle(el.mapWrap).getPropertyValue('--surface-1') || '#1a1a19';
      mapCtx.fillRect(0, 0, w, h);
      drawGrid(w, h);
    }

    if (state.points.length > 0) {
      renderHeatLayer(mapCtx, w, h, state.points);
    }

    el.emptyHint.hidden = state.points.length > 0;
  }

  function drawGrid(w, h) {
    const gridline = getComputedStyle(document.documentElement).getPropertyValue('--gridline').trim() || '#e1e0d9';
    mapCtx.strokeStyle = gridline;
    mapCtx.lineWidth = 1;
    const step = 40;
    mapCtx.beginPath();
    for (let x = 0; x <= w; x += step) { mapCtx.moveTo(x + 0.5, 0); mapCtx.lineTo(x + 0.5, h); }
    for (let y = 0; y <= h; y += step) { mapCtx.moveTo(0, y + 0.5); mapCtx.lineTo(w, y + 0.5); }
    mapCtx.stroke();
  }

  // pts: array of { x, y, score } with x/y already normalized to 0..1 over (w, h)
  function renderHeatLayer(ctx, w, h, pts) {
    const gridW = 110;
    const gridH = Math.max(1, Math.round(gridW * (h / w)));
    const data = new Uint8ClampedArray(gridW * gridH * 4);
    const power = 2.2;
    const diag = Math.sqrt(2);

    for (let gy = 0; gy < gridH; gy++) {
      for (let gx = 0; gx < gridW; gx++) {
        const px = (gx + 0.5) / gridW, py = (gy + 0.5) / gridH;
        let wSum = 0, vSum = 0, nearestD = Infinity;
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          const dx = px - p.x, dy = py - p.y;
          const d = Math.sqrt(dx * dx + dy * dy);
          if (d < nearestD) nearestD = d;
          const ww = 1 / Math.pow(Math.max(d, 0.0025), power);
          wSum += ww; vSum += ww * p.score;
        }
        const val = wSum > 0 ? vSum / wSum : 0;
        const [r, g, b] = colorForScoreRGB(val);
        const confidence = clamp(0.62 - (nearestD / diag) * 1.7, 0.05, 0.62);
        const idx = (gy * gridW + gx) * 4;
        data[idx] = r; data[idx + 1] = g; data[idx + 2] = b; data[idx + 3] = Math.round(confidence * 255);
      }
    }

    const off = document.createElement('canvas');
    off.width = gridW; off.height = gridH;
    off.getContext('2d').putImageData(new ImageData(data, gridW, gridH), 0, 0);

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(off, 0, 0, w, h);
  }

  // ---------------------------------------------------------------- drawing: markers

  function drawMarkers() {
    const rect = el.mapWrap.getBoundingClientRect();
    const w = rect.width, h = rect.height;
    markerCtx.clearRect(0, 0, w, h);

    for (const p of state.points) {
      const cx = p.x * w, cy = p.y * h;
      const isOpen = p.id === openPopoverId;
      const r = isOpen ? 11 : 9;

      markerCtx.beginPath();
      markerCtx.arc(cx, cy, r, 0, Math.PI * 2);
      markerCtx.fillStyle = colorForScoreCSS(p.score);
      markerCtx.fill();
      markerCtx.lineWidth = isOpen ? 3 : 2;
      markerCtx.strokeStyle = '#ffffff';
      markerCtx.stroke();

      if (p.dead) {
        markerCtx.strokeStyle = '#ffffff';
        markerCtx.lineWidth = 2;
        markerCtx.beginPath();
        markerCtx.moveTo(cx - 4, cy - 4); markerCtx.lineTo(cx + 4, cy + 4);
        markerCtx.moveTo(cx + 4, cy - 4); markerCtx.lineTo(cx - 4, cy + 4);
        markerCtx.stroke();
      } else if (state.settings.showLabels) {
        markerCtx.fillStyle = '#ffffff';
        markerCtx.font = '600 10px system-ui, sans-serif';
        markerCtx.textAlign = 'center';
        markerCtx.textBaseline = 'middle';
        markerCtx.fillText(String(Math.round(p.score)), cx, cy + 0.5);
      }
    }
  }

  function renderAll() {
    drawBaseAndHeat();
    drawMarkers();
  }

  const relayout = debounce(() => { applyMapAspect(); renderAll(); renderWalk(); }, 80);
  window.addEventListener('resize', relayout);

  // ---------------------------------------------------------------- mode tabs

  function setActiveTab(tab) {
    const isWalk = tab === 'walk';
    el.tabWalk.setAttribute('aria-selected', String(isWalk));
    el.tabManual.setAttribute('aria-selected', String(!isWalk));
    el.walkPanel.hidden = !isWalk;
    el.manualPanel.hidden = isWalk;
    if (isWalk) renderWalk(); else renderAll();
  }
  el.tabWalk.addEventListener('click', () => setActiveTab('walk'));
  el.tabManual.addEventListener('click', () => setActiveTab('manual'));

  // ---------------------------------------------------------------- measurement

  async function pingTest(onProgress, attempts = PING_ATTEMPTS) {
    const samples = [];
    for (let i = 0; i < attempts; i++) {
      const url = `assets/ping.txt?_=${Date.now()}_${i}_${Math.random().toString(36).slice(2)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
      const t0 = performance.now();
      try {
        await fetch(url, { cache: 'no-store', signal: controller.signal });
        samples.push(performance.now() - t0);
      } catch (e) {
        // failed or timed out - skip this sample
      } finally {
        clearTimeout(timer);
      }
      onProgress(i + 1, attempts);
    }
    if (samples.length === 0) return { pingMs: null };
    samples.sort((a, b) => a - b);
    return { pingMs: Math.round(samples[Math.floor(samples.length / 2)]) };
  }

  async function downloadTest(sizeKey, onProgress) {
    const file = sizeKey === 'thorough' ? 'assets/speed-4mb.bin' : 'assets/speed-1mb.bin';
    const expectedBytes = sizeKey === 'thorough' ? 4_000_000 : 1_000_000;
    const url = `${file}?_=${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    const t0 = performance.now();
    let received = 0;

    try {
      const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
      if (!res.ok) throw new Error('bad response ' + res.status);

      if (res.body && res.body.getReader) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          const elapsed = (performance.now() - t0) / 1000;
          onProgress(received, expectedBytes, elapsed);
        }
      } else {
        const buf = await res.arrayBuffer();
        received = buf.byteLength;
      }
      clearTimeout(timer);
      const elapsedSec = (performance.now() - t0) / 1000;
      const mbps = elapsedSec > 0 ? (received * 8 / 1e6) / elapsedSec : 0;
      return { mbps, bytes: received, timedOut: false, failed: false };
    } catch (e) {
      clearTimeout(timer);
      const elapsedSec = (performance.now() - t0) / 1000;
      if (received > 150_000 && elapsedSec > 0.25) {
        const mbps = (received * 8 / 1e6) / elapsedSec;
        return { mbps, bytes: received, timedOut: true, failed: false };
      }
      return { mbps: 0, bytes: received, timedOut: true, failed: true };
    }
  }

  function getConnectionInfo() {
    const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!c) return null;
    return { effectiveType: c.effectiveType, downlink: c.downlink, rtt: c.rtt, saveData: !!c.saveData };
  }

  function positionPulseMarker(xPct, yPct) {
    const rect = el.mapWrap.getBoundingClientRect();
    el.pulseMarker.style.left = `${xPct * rect.width}px`;
    el.pulseMarker.style.top = `${yPct * rect.height}px`;
    el.pulseMarker.hidden = false;
  }

  async function measureAt(xPct, yPct, existingId) {
    if (testing) return;
    testing = true;
    closePopover();
    positionPulseMarker(xPct, yPct);
    showToast('Замер: пинг…');

    const ping = await pingTest((i, total) => showToast(`Замер: пинг ${i}/${total}…`));
    showToast('Замер: скорость скачивания…');
    const dl = await downloadTest(state.settings.testSize, (received, expected, elapsed) => {
      const mbpsSoFar = elapsed > 0 ? (received * 8 / 1e6) / elapsed : 0;
      showToast(`Скачивание: ${(received / 1e6).toFixed(1)} / ${(expected / 1e6).toFixed(1)} МБ · ${mbpsSoFar.toFixed(1)} Мбит/с`);
    });

    const dead = dl.failed && ping.pingMs == null;
    const pingScore = ping.pingMs != null ? clamp(100 - (ping.pingMs - 20) * 0.65, 0, 100) : 0;
    const speedScore = clamp((dl.mbps / state.settings.referenceMbps) * 100, 0, 100);
    const score = dead ? 0 : Math.round(speedScore * 0.65 + pingScore * 0.35);

    const point = {
      id: existingId || uid(),
      x: xPct, y: yPct,
      ts: Date.now(),
      ping: ping.pingMs,
      mbps: Math.round(dl.mbps * 10) / 10,
      score, dead,
      timedOut: dl.timedOut,
      conn: getConnectionInfo(),
    };

    if (existingId) {
      const idx = state.points.findIndex((p) => p.id === existingId);
      if (idx >= 0) state.points[idx] = point; else state.points.push(point);
    } else {
      state.points.push(point);
    }

    saveState();
    testing = false;
    el.pulseMarker.hidden = true;
    hideToast();
    renderAll();
    renderPointsTable();
    renderStats();
  }

  // ---------------------------------------------------------------- add-mode & clicks

  function setAddMode(on) {
    addMode = on;
    el.addPointBtn.setAttribute('aria-pressed', String(on));
    el.addPointBtn.textContent = on ? '✕ Завершить измерение' : '📍 Добавить точку';
    el.hintBanner.hidden = !on;
    el.mapWrap.classList.toggle('add-mode', on);
  }

  el.addPointBtn.addEventListener('click', () => setAddMode(!addMode));

  function hitTestPoint(xPct, yPct) {
    const rect = el.mapWrap.getBoundingClientRect();
    const px = xPct * rect.width, py = yPct * rect.height;
    let best = null, bestDist = 16; // px hit radius
    for (const p of state.points) {
      const dx = p.x * rect.width - px, dy = p.y * rect.height - py;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < bestDist) { bestDist = d; best = p; }
    }
    return best;
  }

  el.mapWrap.addEventListener('click', (e) => {
    if (e.target.closest('.popover')) return;
    const rect = el.mapWrap.getBoundingClientRect();
    const xPct = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const yPct = clamp((e.clientY - rect.top) / rect.height, 0, 1);

    if (addMode) {
      if (testing) { showToast('Подождите — идёт текущее измерение…', 1500); return; }
      measureAt(xPct, yPct);
      return;
    }

    const hit = hitTestPoint(xPct, yPct);
    if (hit) openPopoverFor(hit); else closePopover();
  });

  // ---------------------------------------------------------------- popover

  function openPopoverFor(point) {
    openPopoverId = point.id;
    const rect = el.mapWrap.getBoundingClientRect();
    const label = point.dead ? 'Нет соединения' : qualityLabel(point);

    el.popover.innerHTML = `
      <button class="popover-close" type="button" aria-label="Закрыть">✕</button>
      <h3>${label}${point.dead ? '' : ' · ' + Math.round(point.score) + '%'}</h3>
      <dl>
        <dt>Пинг</dt><dd>${point.ping != null ? point.ping + ' мс' : '—'}</dd>
        <dt>Скорость</dt><dd>${point.mbps != null ? point.mbps + ' Мбит/с' : '—'}</dd>
        <dt>Время</dt><dd>${formatRelativeTime(point.ts)}</dd>
      </dl>
      <div class="popover-actions">
        <button class="btn btn-sm btn-ghost" data-action="retest">🔄 Повторить</button>
        <button class="btn btn-sm btn-danger-ghost" data-action="delete">🗑 Удалить</button>
      </div>`;

    el.popover.hidden = false;
    const left = clamp(point.x * rect.width, 110, rect.width - 110);
    const top = clamp(point.y * rect.height + 16, 8, rect.height - 140);
    el.popover.style.left = `${left}px`;
    el.popover.style.top = `${top}px`;
    el.popover.style.transform = 'translateX(-50%)';

    el.popover.querySelector('.popover-close').onclick = closePopover;
    el.popover.querySelector('[data-action="retest"]').onclick = () => {
      if (testing) return;
      const { x, y, id } = point;
      closePopover();
      measureAt(x, y, id);
    };
    el.popover.querySelector('[data-action="delete"]').onclick = () => deletePoint(point.id);

    drawMarkers();
  }

  function closePopover() {
    if (openPopoverId == null) return;
    openPopoverId = null;
    el.popover.hidden = true;
    drawMarkers();
  }

  document.addEventListener('click', (e) => {
    if (!el.popover.hidden && !e.target.closest('.popover') && !e.target.closest('#markerCanvas') && !e.target.closest('#mapCanvas')) {
      closePopover();
    }
  });

  // ---------------------------------------------------------------- points list / delete / stats

  function deletePoint(id) {
    state.points = state.points.filter((p) => p.id !== id);
    saveState();
    closePopover();
    renderAll();
    renderPointsTable();
    renderStats();
  }

  function renderPointsTable() {
    el.tableEmpty.hidden = state.points.length > 0;
    const rows = [...state.points]
      .sort((a, b) => b.ts - a.ts)
      .map((p, i) => `
        <tr data-id="${p.id}">
          <td>${state.points.length - i}</td>
          <td><span class="quality-cell"><span class="quality-dot" style="background:${colorForScoreCSS(p.score)}"></span>${p.dead ? 'Нет сети' : qualityLabel(p)}</span></td>
          <td>${p.ping != null ? p.ping + ' мс' : '—'}</td>
          <td>${p.mbps != null ? p.mbps + ' Мбит/с' : '—'}</td>
          <td>${formatRelativeTime(p.ts)}</td>
          <td>
            <span class="row-actions">
              <button data-action="show" title="Показать на плане">👁</button>
              <button data-action="retest" title="Повторить">🔄</button>
              <button data-action="delete" title="Удалить">🗑</button>
            </span>
          </td>
        </tr>`).join('');
    el.pointsTableBody.innerHTML = rows;
  }

  el.pointsTableBody.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const tr = btn.closest('tr');
    const id = tr.dataset.id;
    const point = state.points.find((p) => p.id === id);
    if (!point) return;
    const action = btn.dataset.action;
    if (action === 'delete') deletePoint(id);
    else if (action === 'retest') { if (!testing) measureAt(point.x, point.y, id); }
    else if (action === 'show') openPopoverFor(point);
  });

  function renderStats() {
    const pts = state.points;
    if (pts.length === 0) { el.statRow.innerHTML = ''; return; }
    const withPing = pts.filter((p) => p.ping != null);
    const avgPing = withPing.length ? Math.round(withPing.reduce((s, p) => s + p.ping, 0) / withPing.length) : null;
    const avgMbps = Math.round((pts.reduce((s, p) => s + (p.mbps || 0), 0) / pts.length) * 10) / 10;
    const dead = pts.filter((p) => p.dead).length;

    el.statRow.innerHTML = `
      <div class="stat"><span class="stat-value">${pts.length}</span><span class="stat-label">точек</span></div>
      <div class="stat"><span class="stat-value">${avgMbps}</span><span class="stat-label">Мбит/с ср.</span></div>
      <div class="stat"><span class="stat-value">${avgPing != null ? avgPing : '—'}</span><span class="stat-label">мс пинг ср.</span></div>
      <div class="stat"><span class="stat-value">${dead}</span><span class="stat-label">мёртвых зон</span></div>`;
  }

  // ---------------------------------------------------------------- export / import / clear

  el.exportBtn.addEventListener('click', () => {
    const payload = { version: 2, exportedAt: new Date().toISOString(), ...state };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `apartment-heatmap-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  el.importInput.addEventListener('change', () => {
    const file = el.importInput.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        if (!Array.isArray(data.points)) throw new Error('нет points[]');
        state.image = data.image || null;
        state.points = data.points;
        state.walk = {
          path: Array.isArray(data.walk && data.walk.path) ? data.walk.path : [],
          samples: Array.isArray(data.walk && data.walk.samples) ? data.walk.samples : [],
        };
        state.settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
        saveState();
        applySettingsToForm();
        applyMapAspect();
        renderAll();
        renderWalk();
        renderPointsTable();
        renderStats();
        updateWalkStats();
        showToast('Данные импортированы.', 2500);
      } catch (e) {
        showToast('Не удалось прочитать файл: ' + e.message, 4000);
      }
    };
    reader.readAsText(file);
    el.importInput.value = '';
  });

  el.clearPointsBtn.addEventListener('click', () => {
    if (state.points.length === 0) return;
    if (!confirm('Удалить все точки измерений? Это нельзя отменить.')) return;
    state.points = [];
    saveState();
    closePopover();
    renderAll();
    renderPointsTable();
    renderStats();
  });

  // ---------------------------------------------------------------- snapshot export

  el.snapshotBtn.addEventListener('click', () => {
    const walkActive = !el.walkPanel.hidden;
    const layers = walkActive ? [el.walkCanvas] : [el.mapCanvas, el.markerCanvas];
    const w = layers[0].width, h = layers[0].height;
    const tmp = document.createElement('canvas');
    tmp.width = w; tmp.height = h;
    const tctx = tmp.getContext('2d');
    for (const layer of layers) tctx.drawImage(layer, 0, 0);
    const a = document.createElement('a');
    a.href = tmp.toDataURL('image/png');
    a.download = `apartment-heatmap-snapshot-${new Date().toISOString().slice(0, 10)}.png`;
    a.click();
  });

  // ---------------------------------------------------------------- settings modal

  function applySettingsToForm() {
    el.referenceMbpsInput.value = state.settings.referenceMbps;
    el.strideLengthInput.value = state.settings.strideLength;
    el.sampleIntervalInput.value = state.settings.sampleIntervalSec;
    document.querySelector(`input[name="testSize"][value="${state.settings.testSize}"]`).checked = true;
    el.showLabelsInput.checked = !!state.settings.showLabels;
  }

  el.settingsBtn.addEventListener('click', () => {
    applySettingsToForm();
    el.settingsModal.hidden = false;
  });

  function closeSettings() {
    const ref = parseFloat(el.referenceMbpsInput.value);
    state.settings.referenceMbps = Number.isFinite(ref) && ref > 0 ? ref : DEFAULT_SETTINGS.referenceMbps;
    const stride = parseFloat(el.strideLengthInput.value);
    state.settings.strideLength = Number.isFinite(stride) && stride > 0 ? stride : DEFAULT_SETTINGS.strideLength;
    const interval = parseFloat(el.sampleIntervalInput.value);
    state.settings.sampleIntervalSec = Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_SETTINGS.sampleIntervalSec;
    state.settings.testSize = document.querySelector('input[name="testSize"]:checked').value;
    state.settings.showLabels = el.showLabelsInput.checked;
    saveState();
    el.settingsModal.hidden = true;
    renderAll();
    renderWalk();
  }
  el.settingsCloseBtn.addEventListener('click', closeSettings);
  el.settingsModal.addEventListener('click', (e) => { if (e.target === el.settingsModal) closeSettings(); });

  el.removeImageBtn.addEventListener('click', () => {
    if (!confirm('Удалить загруженный план квартиры? Точки измерений останутся.')) return;
    state.image = null;
    cachedImgEl = null; cachedImgSrc = null;
    saveState();
    applyMapAspect();
    renderAll();
  });

  el.floorplanInput.addEventListener('change', () => {
    handleImageFile(el.floorplanInput.files[0]);
    el.floorplanInput.value = '';
  });

  // ---------------------------------------------------------------- auto-walk (dead reckoning)
  //
  // There is no usable indoor positioning in a browser (GPS is typically
  // useless indoors). Instead: count steps from the accelerometer, read
  // heading from the compass, and integrate a walked path - the same
  // "pedestrian dead reckoning" idea offline nav apps use. It drifts over
  // a long session; the "Я здесь" button lets the walker snap back to a
  // known landmark (e.g. the front door) to correct it.

  let walking = false;
  let walkPaused = false;
  let recalibrateArmed = false;
  let currentPos = { x: 0, y: 0 }; // meters
  let headingCurrent = 0; // degrees, 0 = "up" on the walk canvas
  let gravityEstimate = 9.8;
  let stepArmed = false;
  let lastStepTime = 0;
  let walkStartTime = 0;
  let walkMeasuring = false;
  let measurementTimer = null;
  let sensorsAttached = false;
  let walkView = null; // { scale, offX, offY } - current meters->px transform, for hit-testing taps

  const sensorsSupported = () => typeof DeviceMotionEvent !== 'undefined';

  async function requestSensorPermission() {
    try {
      if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
        if ((await DeviceMotionEvent.requestPermission()) !== 'granted') return false;
      }
      if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
        if ((await DeviceOrientationEvent.requestPermission()) !== 'granted') return false;
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function onStep() {
    const rad = (headingCurrent * Math.PI) / 180;
    const stride = state.settings.strideLength || DEFAULT_SETTINGS.strideLength;
    currentPos = {
      x: currentPos.x + stride * Math.sin(rad),
      y: currentPos.y - stride * Math.cos(rad),
    };
    state.walk.path.push({ x: currentPos.x, y: currentPos.y, t: Date.now() });
    saveState();
    updateWalkStats();
    renderWalk();
  }

  function onDeviceMotion(e) {
    if (!walking || walkPaused) return;
    const a = e.accelerationIncludingGravity || e.acceleration;
    if (!a || a.x == null) return;
    const mag = Math.sqrt(a.x * a.x + a.y * a.y + a.z * a.z);
    gravityEstimate = gravityEstimate * 0.92 + mag * 0.08;
    const dynamic = mag - gravityEstimate;

    if (!stepArmed && dynamic > STEP_THRESHOLD_HIGH) {
      stepArmed = true;
    } else if (stepArmed && dynamic < STEP_THRESHOLD_LOW) {
      stepArmed = false;
      const now = performance.now();
      if (now - lastStepTime > STEP_MIN_INTERVAL_MS) {
        lastStepTime = now;
        onStep();
      }
    }
  }

  function onDeviceOrientation(e) {
    if (typeof e.webkitCompassHeading === 'number') {
      headingCurrent = e.webkitCompassHeading; // iOS: already 0=north, clockwise
    } else if (e.alpha != null) {
      headingCurrent = (360 - e.alpha) % 360; // best-effort on other browsers
    }
  }

  async function walkMeasurementTick() {
    if (!walking || walkPaused || walkMeasuring) return;
    walkMeasuring = true;
    const posAtStart = { x: currentPos.x, y: currentPos.y };
    try {
      const ping = await pingTest(() => {}, WALK_PING_ATTEMPTS);
      const dl = await downloadTest('quick', () => {});
      const dead = dl.failed && ping.pingMs == null;
      const pingScore = ping.pingMs != null ? clamp(100 - (ping.pingMs - 20) * 0.65, 0, 100) : 0;
      const speedScore = clamp((dl.mbps / state.settings.referenceMbps) * 100, 0, 100);
      const score = dead ? 0 : Math.round(speedScore * 0.65 + pingScore * 0.35);
      state.walk.samples.push({
        x: posAtStart.x, y: posAtStart.y, t: Date.now(),
        ping: ping.pingMs, mbps: Math.round(dl.mbps * 10) / 10, score, dead,
      });
      saveState();
      updateWalkStats();
      renderWalk();
    } finally {
      walkMeasuring = false;
    }
  }

  function computeWalkView(rect) {
    const pts = [...state.walk.path, ...state.walk.samples, currentPos];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
    if (!Number.isFinite(minX)) { minX = -2; maxX = 2; minY = -1.5; maxY = 1.5; }
    const pad = 1.5;
    minX -= pad; maxX += pad; minY -= pad; maxY += pad;
    const minSpanX = 4, minSpanY = 3;
    if (maxX - minX < minSpanX) { const c = (maxX + minX) / 2; minX = c - minSpanX / 2; maxX = c + minSpanX / 2; }
    if (maxY - minY < minSpanY) { const c = (maxY + minY) / 2; minY = c - minSpanY / 2; maxY = c + minSpanY / 2; }
    const spanX = maxX - minX, spanY = maxY - minY;
    const scale = Math.min(rect.width / spanX, rect.height / spanY);
    return {
      scale,
      offX: (rect.width - spanX * scale) / 2 - minX * scale,
      offY: (rect.height - spanY * scale) / 2 - minY * scale,
    };
  }

  function renderWalk() {
    if (el.walkPanel.hidden) return;
    const rect = el.walkMapWrap.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    el.walkCanvas.width = Math.max(1, Math.round(rect.width * dpr));
    el.walkCanvas.height = Math.max(1, Math.round(rect.height * dpr));
    walkCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = rect.width, h = rect.height;
    walkCtx.clearRect(0, 0, w, h);

    const hasData = state.walk.path.length > 0 || state.walk.samples.length > 0;
    el.walkEmptyHint.hidden = walking || hasData;
    if (!hasData) { el.walkScaleBar.hidden = true; walkView = null; return; }

    const cssVar = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
    const view = computeWalkView(rect);
    walkView = view;
    const toPx = (p) => ({ x: p.x * view.scale + view.offX, y: p.y * view.scale + view.offY });

    walkCtx.fillStyle = cssVar('--surface-1', '#1a1a19');
    walkCtx.fillRect(0, 0, w, h);

    // 1-meter reference grid
    walkCtx.strokeStyle = cssVar('--gridline', '#e1e0d9');
    walkCtx.lineWidth = 1;
    walkCtx.beginPath();
    const minXm = -view.offX / view.scale, maxXm = (w - view.offX) / view.scale;
    const minYm = -view.offY / view.scale, maxYm = (h - view.offY) / view.scale;
    for (let gx = Math.floor(minXm); gx <= Math.ceil(maxXm); gx++) {
      const px = gx * view.scale + view.offX;
      walkCtx.moveTo(px + 0.5, 0); walkCtx.lineTo(px + 0.5, h);
    }
    for (let gy = Math.floor(minYm); gy <= Math.ceil(maxYm); gy++) {
      const py = gy * view.scale + view.offY;
      walkCtx.moveTo(0, py + 0.5); walkCtx.lineTo(w, py + 0.5);
    }
    walkCtx.stroke();

    // coverage cloud from the periodic measurements
    if (state.walk.samples.length > 0) {
      const normPts = state.walk.samples.map((p) => {
        const px = toPx(p);
        return { x: px.x / w, y: px.y / h, score: p.score };
      });
      renderHeatLayer(walkCtx, w, h, normPts);
    }

    // the walked trail itself
    if (state.walk.path.length > 1) {
      walkCtx.strokeStyle = cssVar('--text-secondary', '#52514e');
      walkCtx.lineWidth = 2;
      walkCtx.lineJoin = 'round';
      walkCtx.lineCap = 'round';
      walkCtx.beginPath();
      state.walk.path.forEach((p, i) => {
        const px = toPx(p);
        if (i === 0) walkCtx.moveTo(px.x, px.y); else walkCtx.lineTo(px.x, px.y);
      });
      walkCtx.stroke();
    }

    // measurement markers
    for (const s of state.walk.samples) {
      const px = toPx(s);
      walkCtx.beginPath();
      walkCtx.arc(px.x, px.y, 7, 0, Math.PI * 2);
      walkCtx.fillStyle = colorForScoreCSS(s.score);
      walkCtx.fill();
      walkCtx.lineWidth = 1.5;
      walkCtx.strokeStyle = '#ffffff';
      walkCtx.stroke();
      if (s.dead) {
        walkCtx.strokeStyle = '#ffffff';
        walkCtx.lineWidth = 1.5;
        walkCtx.beginPath();
        walkCtx.moveTo(px.x - 3, px.y - 3); walkCtx.lineTo(px.x + 3, px.y + 3);
        walkCtx.moveTo(px.x + 3, px.y - 3); walkCtx.lineTo(px.x - 3, px.y + 3);
        walkCtx.stroke();
      }
    }

    // "you are here"
    const headPx = toPx(currentPos);
    walkCtx.beginPath();
    walkCtx.arc(headPx.x, headPx.y, 9, 0, Math.PI * 2);
    walkCtx.fillStyle = cssVar('--accent', '#2a78d6');
    walkCtx.fill();
    walkCtx.lineWidth = 2.5;
    walkCtx.strokeStyle = '#ffffff';
    walkCtx.stroke();

    el.walkScaleBar.hidden = false;
    el.walkScaleBarLine.style.width = `${Math.max(2, Math.round(view.scale))}px`;
  }

  function updateWalkControls() {
    el.walkStartBtn.hidden = walking;
    el.walkPauseBtn.hidden = !walking;
    el.walkStopBtn.hidden = !walking;
    el.walkHereBtn.hidden = !walking;
    el.walkPauseBtn.textContent = walkPaused ? '▶ Продолжить' : '⏸ Пауза';
  }

  function updateWalkStats() {
    const steps = Math.max(0, state.walk.path.length - 1);
    const stride = state.settings.strideLength || DEFAULT_SETTINGS.strideLength;
    const distance = steps * stride;
    const samples = state.walk.samples;
    const avgMbps = samples.length ? Math.round((samples.reduce((s, p) => s + (p.mbps || 0), 0) / samples.length) * 10) / 10 : null;
    let clockHtml = '';
    if (walking && walkStartTime) {
      const elapsed = Math.floor((Date.now() - walkStartTime) / 1000);
      const mm = String(Math.floor(elapsed / 60)).padStart(2, '0');
      const ss = String(elapsed % 60).padStart(2, '0');
      clockHtml = `<div class="stat"><span class="stat-value">${mm}:${ss}</span><span class="stat-label">время</span></div>`;
    }
    el.walkStatRow.innerHTML = `
      <div class="stat"><span class="stat-value">${steps}</span><span class="stat-label">шагов</span></div>
      <div class="stat"><span class="stat-value">${distance.toFixed(1)}</span><span class="stat-label">м пройдено</span></div>
      <div class="stat"><span class="stat-value">${samples.length}</span><span class="stat-label">замеров</span></div>
      <div class="stat"><span class="stat-value">${avgMbps != null ? avgMbps : '—'}</span><span class="stat-label">Мбит/с ср.</span></div>
      ${clockHtml}`;
  }

  function detachWalkSensors() {
    if (!sensorsAttached) return;
    window.removeEventListener('devicemotion', onDeviceMotion);
    window.removeEventListener('deviceorientationabsolute', onDeviceOrientation);
    window.removeEventListener('deviceorientation', onDeviceOrientation);
    sensorsAttached = false;
  }

  function disarmRecalibration() {
    recalibrateArmed = false;
    el.walkHereBtn.classList.remove('btn-primary');
    el.walkHereBtn.classList.add('btn-ghost');
  }

  el.walkStartBtn.addEventListener('click', async () => {
    if (!sensorsSupported()) {
      showToast('На этом устройстве нет датчиков движения — используйте «Ручной режим».', 4000);
      return;
    }
    const granted = await requestSensorPermission();
    if (!granted) {
      showToast('Нужно разрешение на датчики движения (акселерометр/компас), чтобы отслеживать шаги.', 4500);
      return;
    }
    if (!sensorsAttached) {
      window.addEventListener('devicemotion', onDeviceMotion);
      window.addEventListener('deviceorientationabsolute', onDeviceOrientation);
      window.addEventListener('deviceorientation', onDeviceOrientation);
      sensorsAttached = true;
    }
    walking = true;
    walkPaused = false;
    walkStartTime = walkStartTime || Date.now();
    if (state.walk.path.length > 0) {
      const last = state.walk.path[state.walk.path.length - 1];
      currentPos = { x: last.x, y: last.y };
    } else {
      currentPos = { x: 0, y: 0 };
      state.walk.path.push({ x: 0, y: 0, t: Date.now() });
    }
    gravityEstimate = 9.8;
    stepArmed = false;
    const intervalSec = state.settings.sampleIntervalSec || DEFAULT_SETTINGS.sampleIntervalSec;
    measurementTimer = setInterval(walkMeasurementTick, intervalSec * 1000);
    walkMeasurementTick();
    updateWalkControls();
    updateWalkStats();
    renderWalk();
  });

  el.walkPauseBtn.addEventListener('click', () => {
    walkPaused = !walkPaused;
    el.walkPauseBtn.textContent = walkPaused ? '▶ Продолжить' : '⏸ Пауза';
  });

  el.walkStopBtn.addEventListener('click', () => {
    walking = false;
    walkPaused = false;
    if (measurementTimer) { clearInterval(measurementTimer); measurementTimer = null; }
    detachWalkSensors();
    disarmRecalibration();
    updateWalkControls();
    updateWalkStats();
    hideToast();
  });

  el.walkHereBtn.addEventListener('click', () => {
    recalibrateArmed = !recalibrateArmed;
    el.walkHereBtn.classList.toggle('btn-primary', recalibrateArmed);
    el.walkHereBtn.classList.toggle('btn-ghost', !recalibrateArmed);
    if (recalibrateArmed) showToast('Коснитесь карты в точке, где вы сейчас стоите…');
    else hideToast();
  });

  el.walkMapWrap.addEventListener('click', (e) => {
    if (!recalibrateArmed || !walkView) return;
    const rect = el.walkMapWrap.getBoundingClientRect();
    const mx = (e.clientX - rect.left - walkView.offX) / walkView.scale;
    const my = (e.clientY - rect.top - walkView.offY) / walkView.scale;
    currentPos = { x: mx, y: my };
    state.walk.path.push({ x: mx, y: my, t: Date.now() });
    saveState();
    disarmRecalibration();
    showToast('Позиция скорректирована.', 1800);
    updateWalkStats();
    renderWalk();
  });

  el.clearWalkBtn.addEventListener('click', () => {
    if (state.walk.path.length === 0 && state.walk.samples.length === 0) return;
    if (!confirm('Удалить весь пройденный маршрут и замеры прогулки? Это нельзя отменить.')) return;
    if (walking) el.walkStopBtn.click();
    state.walk = { path: [], samples: [] };
    currentPos = { x: 0, y: 0 };
    walkStartTime = 0;
    saveState();
    updateWalkStats();
    renderWalk();
  });

  // ---------------------------------------------------------------- init

  function init() {
    loadState();
    applyMapAspect();
    updateWalkControls();
    updateWalkStats();
    // wait one frame so layout (and aspect-ratio) has applied before measuring boxes
    requestAnimationFrame(() => {
      renderWalk();
      renderPointsTable();
      renderStats();
    });
  }

  init();
})();
