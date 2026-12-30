(() => {
  "use strict";

  const CARD_W = 168;
  const GAP = 20;
  const STEP = CARD_W + GAP;
  const STRIP_LEN = 42;
  const WIN_INDEX = 33;
  const ROLL_DURATION = 3800;
  const SETTLE_DURATION = 280;
  const WAVE_RADIUS = STEP * 1.75;
  const MIN_SCALE = 0.86;
  const MAX_SCALE = 1.16;
  const HIGH_RATING_THRESHOLD = 4.80;
  const DAILY_STORAGE_KEY = "dlsite-tool.daily-random";
  const MAX_HISTORY = 50;
  const MAX_THUMB_CONCURRENT = 4;

  const randomState = {
    poolWorks: [],
    totalEligible: 0,
    facets: { tags: [], voice_actors: [], circles: [] },
    loaded: false,
    loading: false,
    loadError: "",
    dirty: true,
    fastMode: false,
    soundEnabled: true,
    spinning: false,
    rafId: 0,
    spinCtx: null,
    filters: {
      unheard: false,
      tag: "",
      voice_actor: "",
      circle: "",
      min_rating: 0,
    },
    dailyDate: "",
    currentWork: null,
    dailyRj: null,
    history: [],
    drawnSet: new Set(),
  };

  const thumbUrlCache = new Map();
  const thumbPending = new Map();
  let thumbActive = 0;
  const thumbQueue = [];

  const rEl = {
    pane: document.getElementById("randomPane"),
    toggleFast: document.getElementById("randomToggleFast"),
    toggleSound: document.getElementById("randomToggleSound"),
    resetDaily: document.getElementById("randomResetDaily"),
    filterUnheard: document.getElementById("randomFilterUnheard"),
    filterTag: document.getElementById("randomFilterTag"),
    filterVa: document.getElementById("randomFilterVa"),
    filterCircle: document.getElementById("randomFilterCircle"),
    filterMinRating: document.getElementById("randomFilterMinRating"),
    poolCount: document.getElementById("randomPoolCount"),
    clearFilters: document.getElementById("randomClearFilters"),
    rollerViewport: document.getElementById("rollerViewport"),
    rollerCrosshair: document.getElementById("rollerCrosshair"),
    rollerStrip: document.getElementById("rollerStrip"),
    telemetryDot: document.getElementById("randomTelemetryDot"),
    telemetryText: document.getElementById("randomTelemetryText"),
    spinBtn: document.getElementById("randomSpinBtn"),
    spinBtnLabel: document.getElementById("randomSpinBtnLabel"),
    resultStage: document.getElementById("randomResultStage"),
    historyPanel: document.getElementById("randomHistoryPanel"),
    historyStrip: document.getElementById("randomHistoryStrip"),
  };

  if (!rEl.pane) return;

  let rollerCardNodes = [];
  let audioCtx = null;
  let noiseBuffer = null;

  function todayKey() {
    const d = new Date();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${m}-${day}`;
  }

  function readDailyStorage() {
    try {
      const raw = localStorage.getItem(DAILY_STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function writeDailyStorage(payload) {
    try {
      if (payload === null) localStorage.removeItem(DAILY_STORAGE_KEY);
      else localStorage.setItem(DAILY_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      /* ignore */
    }
  }

  function saveDailyState() {
    const today = todayKey();
    randomState.dailyDate = today;
    if (!randomState.dailyRj && !randomState.currentWork && randomState.history.length === 0) {
      writeDailyStorage(null);
      return;
    }
    writeDailyStorage({
      date: today,
      dailyRj: randomState.dailyRj || "",
      currentRj: randomState.currentWork?.rj || "",
      history: randomState.history.slice(-MAX_HISTORY).map((w) => w.rj),
      drawn: [...randomState.drawnSet],
    });
  }

  function resetForNewDayIfNeeded() {
    const today = todayKey();
    if (!randomState.dailyDate) {
      randomState.dailyDate = today;
      return false;
    }
    if (randomState.dailyDate === today) return false;
    randomState.dailyDate = today;
    randomState.dailyRj = null;
    randomState.currentWork = null;
    randomState.history = [];
    randomState.drawnSet.clear();
    writeDailyStorage(null);
    return true;
  }

  randomState.dailyDate = todayKey();

  function splitSpaceTags(text) {
    return [...new Set(String(text || "").split(/\s+/).filter(Boolean))];
  }

  function splitVoiceActors(text) {
    return [...new Set(String(text || "").split(/\s+\/\s+/).map((s) => s.trim()).filter(Boolean))];
  }

  function workByRj(rj) {
    return randomState.poolWorks.find((w) => w.rj === rj) || null;
  }

  function isHighRated(work) {
    return typeof work?.rating_average === "number" && Number.isFinite(work.rating_average) && work.rating_average >= HIGH_RATING_THRESHOLD;
  }

  /* Cache-only cover thumbnail loader for roller cards and history chips */
  function pumpThumbQueue() {
    while (thumbActive < MAX_THUMB_CONCURRENT && thumbQueue.length > 0) {
      const { rj, resolve } = thumbQueue.shift();
      if (thumbUrlCache.has(rj)) {
        resolve(thumbUrlCache.get(rj));
        continue;
      }
      thumbActive += 1;
      CoverImages.request({ action: "image", rj, kind: "thumb", cache_only: true })
        .then((blob) => {
          const url = URL.createObjectURL(blob);
          const prev = thumbUrlCache.get(rj);
          if (prev) URL.revokeObjectURL(prev);
          thumbUrlCache.set(rj, url);
          applyThumbUrlToDom(rj, url);
          resolve(url);
        })
        .catch(() => {
          resolve("");
        })
        .finally(() => {
          thumbPending.delete(rj);
          thumbActive -= 1;
          pumpThumbQueue();
        });
    }
  }

  function requestCachedThumb(rj) {
    if (!rj) return Promise.resolve("");
    if (thumbUrlCache.has(rj)) return Promise.resolve(thumbUrlCache.get(rj));
    if (thumbPending.has(rj)) return thumbPending.get(rj);
    const promise = new Promise((resolve) => {
      thumbQueue.push({ rj, resolve });
      pumpThumbQueue();
    });
    thumbPending.set(rj, promise);
    return promise;
  }

  function applyThumbUrlToDom(rj, url) {
    if (!url) return;
    rEl.pane.querySelectorAll(`[data-roller-rj="${CSS.escape(rj)}"]`).forEach((box) => {
      let img = box.querySelector("img.roller-cached-img");
      if (!img) {
        img = document.createElement("img");
        img.className = "roller-cached-img";
        img.alt = "";
        img.loading = "eager";
        img.decoding = "async";
        img.addEventListener("error", () => {
          img.remove();
          const ph = box.querySelector(".roller-placeholder");
          if (ph) ph.hidden = false;
        });
        box.prepend(img);
      }
      img.src = url;
      const ph = box.querySelector(".roller-placeholder");
      if (ph) ph.hidden = true;
    });
  }

  function preloadPoolThumbs(works) {
    const seen = new Set();
    for (const w of works) {
      if (!w?.has_cached_thumb || seen.has(w.rj)) continue;
      seen.add(w.rj);
      requestCachedThumb(w.rj);
    }
  }

  function revokeAllThumbs() {
    for (const url of thumbUrlCache.values()) {
      URL.revokeObjectURL(url);
    }
    thumbUrlCache.clear();
  }

  if (window.BroadcastChannel) {
    const coverChannel = new BroadcastChannel("cover-changes");
    coverChannel.addEventListener("message", (event) => {
      const rj = String(event.data || "").toUpperCase();
      if (!rj) return;
      const oldUrl = thumbUrlCache.get(rj);
      if (oldUrl) {
        URL.revokeObjectURL(oldUrl);
        thumbUrlCache.delete(rj);
      }
      randomState.dirty = true;
    });
  }
  window.addEventListener("pagehide", revokeAllThumbs);

  /* Web Audio Synthesized Mechanical Clicker */
  function ensureAudio() {
    if (!randomState.soundEnabled) return null;
    try {
      if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        audioCtx = new Ctx();
        const len = Math.floor(audioCtx.sampleRate * 0.025);
        noiseBuffer = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
        const data = noiseBuffer.getChannelData(0);
        for (let i = 0; i < len; i += 1) {
          data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len * 0.35));
        }
      }
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      return audioCtx;
    } catch {
      return null;
    }
  }

  function playTick(progress) {
    const ctx = ensureAudio();
    if (!ctx || !noiseBuffer) return;
    const now = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(2100 - progress * 1150, now);
    filter.Q.setValueAtTime(3.2, now);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.11, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.022);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start(now);
  }

  function playLand(highRated) {
    const ctx = ensureAudio();
    if (!ctx) return;
    const now = ctx.currentTime;

    const low = ctx.createOscillator();
    const lowGain = ctx.createGain();
    low.type = "triangle";
    low.frequency.setValueAtTime(180, now);
    low.frequency.exponentialRampToValueAtTime(85, now + 0.07);
    lowGain.gain.setValueAtTime(0.12, now);
    lowGain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
    low.connect(lowGain);
    lowGain.connect(ctx.destination);
    low.start(now);
    low.stop(now + 0.085);

    const ping = ctx.createOscillator();
    const pingGain = ctx.createGain();
    ping.type = "sine";
    ping.frequency.setValueAtTime(highRated ? 1180 : 880, now + 0.025);
    pingGain.gain.setValueAtTime(0.001, now);
    pingGain.gain.setValueAtTime(0.09, now + 0.025);
    pingGain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    ping.connect(pingGain);
    pingGain.connect(ctx.destination);
    ping.start(now + 0.025);
    ping.stop(now + 0.165);
  }

  /* Pool Loading & Filtering */
  async function loadRandomPool({ force = false } = {}) {
    if (randomState.loading) return;
    if (!force && !randomState.dirty && randomState.loaded) return;
    randomState.loading = true;
    randomState.loadError = "";
    if (!randomState.loaded) renderResultStage();

    try {
      const response = await fetch("/api/random-pool", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw apiError(data, "error.worksRead");
      randomState.poolWorks = Array.isArray(data.works) ? data.works : [];
      randomState.totalEligible = Number(data.total_eligible ?? randomState.poolWorks.length);
      randomState.facets = data.facets || { tags: [], voice_actors: [], circles: [] };
      randomState.loaded = true;
      randomState.dirty = false;

      if (resetForNewDayIfNeeded()) {
        // Stale in-memory day cleared above.
      }
      if (randomState.currentWork) {
        randomState.currentWork = workByRj(randomState.currentWork.rj) || randomState.currentWork;
      }
      randomState.history = randomState.history.map((w) => workByRj(w.rj) || w);

      if (!randomState.dailyRj && randomState.history.length === 0) {
        const saved = readDailyStorage();
        const today = todayKey();
        if (saved && saved.date === today) {
          const savedDailyRj = saved.dailyRj || saved.rj || "";
          const dailyWork = savedDailyRj ? workByRj(savedDailyRj) : null;
          const historyRjs = Array.isArray(saved.history) ? saved.history : (dailyWork ? [dailyWork.rj] : []);
          randomState.history = historyRjs.map((rj) => workByRj(rj)).filter(Boolean).slice(-MAX_HISTORY);
          randomState.dailyRj = dailyWork ? dailyWork.rj : null;
          const savedCurrent = saved.currentRj ? workByRj(saved.currentRj) : null;
          randomState.currentWork = savedCurrent || randomState.history[randomState.history.length - 1] || dailyWork || null;
          const drawnRjs = Array.isArray(saved.drawn) ? saved.drawn : (dailyWork ? [dailyWork.rj] : []);
          for (const rj of drawnRjs) {
            if (workByRj(rj)) randomState.drawnSet.add(rj);
          }
        } else if (saved) {
          writeDailyStorage(null);
        }
      }

      populateFilterOptions();
      syncFilterUI();
      if (!randomState.spinning) {
        renderStandbyStrip(randomState.currentWork);
        updateSpinButton();
        updateTelemetry();
        renderResultStage();
        renderHistoryStrip();
      }
      preloadPoolThumbs(randomState.poolWorks.slice(0, 24));
    } catch (error) {
      randomState.loadError = error.message || t("error.worksRead");
      renderResultStage();
      updateTelemetry();
    } finally {
      randomState.loading = false;
    }
  }

  function getEligiblePool() {
    return randomState.poolWorks.filter((w) => {
      if (randomState.filters.unheard && w.listened) return false;
      if (randomState.filters.tag && !splitSpaceTags(w.tags).includes(randomState.filters.tag)) return false;
      if (randomState.filters.voice_actor && !splitVoiceActors(w.voice_actors).includes(randomState.filters.voice_actor)) return false;
      if (randomState.filters.circle && w.circle !== randomState.filters.circle) return false;
      if (randomState.filters.min_rating > 0) {
        if (typeof w.rating_average !== "number" || !Number.isFinite(w.rating_average) || w.rating_average < randomState.filters.min_rating) {
          return false;
        }
      }
      return true;
    });
  }

  function populateFilterOptions() {
    const setOpts = (sel, allLabel, items, currentVal) => {
      sel.replaceChildren(new Option(allLabel, ""));
      const names = new Set();
      for (const item of items || []) {
        names.add(item.name);
        sel.add(new Option(`${item.name} (${item.count})`, item.name));
      }
      sel.value = names.has(currentVal) ? currentVal : "";
      if (sel.value !== currentVal) {
        if (sel === rEl.filterTag) randomState.filters.tag = "";
        if (sel === rEl.filterVa) randomState.filters.voice_actor = "";
        if (sel === rEl.filterCircle) randomState.filters.circle = "";
      }
    };

    setOpts(rEl.filterTag, t("random.filterAllTags"), randomState.facets.tags, randomState.filters.tag);
    setOpts(rEl.filterVa, t("random.filterAllVas"), randomState.facets.voice_actors, randomState.filters.voice_actor);
    setOpts(rEl.filterCircle, t("random.filterAllCircles"), randomState.facets.circles, randomState.filters.circle);

    const prevRating = String(randomState.filters.min_rating || 0);
    rEl.filterMinRating.replaceChildren(
      new Option(t("random.filterAllRating"), "0"),
      new Option(t("random.filterMinRating", { n: "4.50" }), "4.5"),
      new Option(t("random.filterMinRating", { n: "4.70" }), "4.7"),
      new Option(t("random.filterMinRating", { n: "4.85" }), "4.85")
    );
    rEl.filterMinRating.value = ["0", "4.5", "4.7", "4.85"].includes(prevRating) ? prevRating : "0";
  }

  function syncFilterUI() {
    const pool = getEligiblePool();
    rEl.poolCount.textContent = `${pool.length} / ${randomState.totalEligible}`;
    rEl.poolCount.classList.toggle("is-empty", pool.length === 0);

    const hasActive = Boolean(
      randomState.filters.unheard ||
      randomState.filters.tag ||
      randomState.filters.voice_actor ||
      randomState.filters.circle ||
      randomState.filters.min_rating > 0
    );
    rEl.clearFilters.hidden = !hasActive;
    rEl.filterTag.classList.toggle("is-filtered", Boolean(randomState.filters.tag));
    rEl.filterVa.classList.toggle("is-filtered", Boolean(randomState.filters.voice_actor));
    rEl.filterCircle.classList.toggle("is-filtered", Boolean(randomState.filters.circle));
    rEl.filterMinRating.classList.toggle("is-filtered", randomState.filters.min_rating > 0);

    if (!randomState.spinning) {
      rEl.spinBtn.disabled = !randomState.loaded || pool.length === 0;
      updateTelemetry();
      if (!randomState.currentWork) {
        renderResultStage();
      }
    }
  }

  function clearAllFilters() {
    randomState.filters = { unheard: false, tag: "", voice_actor: "", circle: "", min_rating: 0 };
    rEl.filterUnheard.checked = false;
    rEl.filterTag.value = "";
    rEl.filterVa.value = "";
    rEl.filterCircle.value = "";
    rEl.filterMinRating.value = "0";
    syncFilterUI();
    if (!randomState.currentWork && !randomState.spinning) renderStandbyStrip();
  }

  /* Roller Rendering & Wave Physics */
  function rollerThumbHtml(work) {
    const cachedUrl = thumbUrlCache.get(work.rj);
    const imgHtml = cachedUrl
      ? `<img class="roller-cached-img" src="${escapeAttr(cachedUrl)}" alt="" loading="eager" decoding="async">`
      : "";
    return `<div class="roller-thumb" data-roller-rj="${escapeAttr(work.rj)}">
      ${imgHtml}
      <div class="roller-placeholder"${cachedUrl ? " hidden" : ""}>${escapeHtml(work.rj)}</div>
      <span class="roller-rating ${isHighRated(work) ? "is-high" : ""}">★ ${formatRating(work.rating_average)}</span>
    </div>`;
  }

  function renderCardHtml(work, index) {
    const high = isHighRated(work);
    const title = workTitle(work);
    return `
      <div class="roller-card ${high ? "is-high-rated" : ""}" data-index="${index}" data-rj="${escapeAttr(work.rj)}">
        ${rollerThumbHtml(work)}
        <div class="roller-info">
          <span class="roller-rj">${escapeHtml(work.rj)}</span>
          <span class="roller-title" title="${escapeAttr(title)}">${escapeHtml(title)}</span>
        </div>
        <div class="roller-rarity"></div>
      </div>`;
  }

  function easeInOutSine(val) {
    return 0.5 - 0.5 * Math.cos(Math.PI * val);
  }

  function updateWave(stripX, viewportCenter) {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (let i = 0; i < rollerCardNodes.length; i += 1) {
      const card = rollerCardNodes[i];
      const cardCenter = stripX + i * STEP + CARD_W / 2;
      const dist = Math.abs(cardCenter - viewportCenter);
      const p = dist >= WAVE_RADIUS ? 0 : 1 - dist / WAVE_RADIUS;
      const w = p > 0 ? easeInOutSine(p) : 0;

      if (reducedMotion) {
        card.style.transform = "";
        card.style.opacity = (0.72 + 0.28 * w).toFixed(3);
        card.style.zIndex = w > 0.5 ? "5" : "1";
      } else {
        const scale = MIN_SCALE + (MAX_SCALE - MIN_SCALE) * w;
        const opacity = 0.52 + 0.48 * w;
        card.style.transform = `scale(${scale.toFixed(4)})`;
        card.style.opacity = opacity.toFixed(3);
        card.style.zIndex = w > 0.01 ? String(Math.round(1 + w * 20)) : "1";
      }
      card.classList.toggle("is-crest", w > 0.78);
    }
  }

  function renderStandbyStrip(focusWork = null) {
    const pool = getEligiblePool();
    const source = pool.length > 0 ? pool : randomState.poolWorks;
    if (!source.length) {
      rEl.rollerStrip.replaceChildren();
      rollerCardNodes = [];
      return;
    }
    const cards = [];
    const centerIdx = 6;
    for (let i = 0; i < 14; i += 1) {
      cards.push(i === centerIdx && focusWork ? focusWork : source[i % source.length]);
    }
    rEl.rollerStrip.innerHTML = cards.map((w, idx) => renderCardHtml(w, idx)).join("");
    rollerCardNodes = [...rEl.rollerStrip.children];
    preloadPoolThumbs(cards);

    const viewportCenter = rEl.rollerViewport.clientWidth / 2 || 400;
    const targetX = viewportCenter - (centerIdx * STEP + CARD_W / 2);
    rEl.rollerStrip.style.transform = `translate3d(${targetX}px, 0, 0)`;
    updateWave(targetX, viewportCenter);
    if (focusWork) {
      rollerCardNodes[centerIdx]?.classList.add("is-winner");
    }
  }

  function pickWinner(pool) {
    let candidates = pool.filter((w) => !randomState.drawnSet.has(w.rj));
    if (candidates.length === 0) {
      randomState.drawnSet.clear();
      if (randomState.currentWork) randomState.drawnSet.add(randomState.currentWork.rj);
      candidates = pool.filter((w) => !randomState.drawnSet.has(w.rj));
      if (candidates.length === 0) candidates = pool;
      if (pool.length > 1) toast(t("random.toastReshuffled"));
    }
    const winner = candidates[Math.floor(Math.random() * candidates.length)];
    randomState.drawnSet.add(winner.rj);
    return winner;
  }

  function buildRollerItems(pool, winner) {
    const items = [];
    for (let i = 0; i < STRIP_LEN; i += 1) {
      items.push(i === WIN_INDEX ? winner : pool[Math.floor(Math.random() * pool.length)]);
    }
    const highPool = pool.filter((w) => isHighRated(w) && w.rj !== winner.rj);
    if (highPool.length > 0) {
      const decoy = highPool[Math.floor(Math.random() * highPool.length)];
      const sideIdx = Math.random() < 0.5 ? WIN_INDEX - 1 : WIN_INDEX + 1;
      items[sideIdx] = decoy;
    }
    return items;
  }

  function pulseCrosshair() {
    rEl.rollerCrosshair.classList.add("is-tick");
    setTimeout(() => rEl.rollerCrosshair.classList.remove("is-tick"), 55);
  }

  function finishSpin(winner, exactCenterX, playSound) {
    if (!randomState.spinning) return;
    cancelAnimationFrame(randomState.rafId);
    randomState.spinning = false;
    randomState.spinCtx = null;

    const viewportCenter = rEl.rollerViewport.clientWidth / 2 || 400;
    rEl.rollerStrip.style.transform = `translate3d(${exactCenterX}px, 0, 0)`;
    updateWave(exactCenterX, viewportCenter);
    const winCard = rollerCardNodes[WIN_INDEX] || rEl.rollerStrip.querySelector(`.roller-card[data-index="${WIN_INDEX}"]`);
    winCard?.classList.add("is-winner");

    if (playSound) playLand(isHighRated(winner));

    if (!randomState.dailyRj) {
      randomState.dailyRj = winner.rj;
    }

    randomState.currentWork = winner;
    if (randomState.history[randomState.history.length - 1]?.rj !== winner.rj) {
      randomState.history.push(winner);
      if (randomState.history.length > MAX_HISTORY) {
        randomState.history = randomState.history.slice(-MAX_HISTORY);
      }
    }
    saveDailyState();

    updateSpinButton();
    updateTelemetry();
    renderResultStage();
    renderHistoryStrip();
    syncFilterUI();
  }

  function startSpin() {
    if (randomState.spinning) {
      if (randomState.spinCtx) {
        finishSpin(randomState.spinCtx.winner, randomState.spinCtx.exactCenterX, true);
      }
      return;
    }

    const pool = getEligiblePool();
    if (pool.length === 0) return;

    resetForNewDayIfNeeded();
    ensureAudio();
    const winner = pickWinner(pool);
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const instant = randomState.fastMode || reducedMotion;

    if (instant) {
      randomState.spinning = true;
      renderStandbyStrip(winner);
      randomState.spinning = false;
      if (!randomState.dailyRj) {
        randomState.dailyRj = winner.rj;
      }
      randomState.currentWork = winner;
      if (randomState.history[randomState.history.length - 1]?.rj !== winner.rj) {
        randomState.history.push(winner);
        if (randomState.history.length > MAX_HISTORY) {
          randomState.history = randomState.history.slice(-MAX_HISTORY);
        }
      }
      saveDailyState();
      updateSpinButton();
      updateTelemetry();
      renderResultStage();
      renderHistoryStrip();
      syncFilterUI();
      return;
    }

    const items = buildRollerItems(pool, winner);
    preloadPoolThumbs(items);
    rEl.rollerStrip.innerHTML = items.map((w, idx) => renderCardHtml(w, idx)).join("");
    rollerCardNodes = [...rEl.rollerStrip.children];

    const viewportCenter = rEl.rollerViewport.clientWidth / 2 || 400;
    const startX = viewportCenter - (2 * STEP + CARD_W / 2);
    const winCenter = WIN_INDEX * STEP + CARD_W / 2;
    const exactCenterX = viewportCenter - winCenter;
    const jitter = (Math.random() * 0.48 - 0.24) * CARD_W;
    const stopX = viewportCenter - (winCenter + jitter);

    randomState.spinning = true;
    randomState.spinCtx = { winner, exactCenterX };
    updateSpinButton();
    updateTelemetry();

    const startTime = performance.now();
    let lastIdx = Math.floor((viewportCenter - startX) / STEP);
    let settleStart = 0;

    const stepSettle = (now) => {
      if (!randomState.spinning) return;
      const st = Math.min(1, (now - settleStart) / SETTLE_DURATION);
      const settleX = stopX + (exactCenterX - stopX) * easeInOutSine(st);
      rEl.rollerStrip.style.transform = `translate3d(${settleX}px, 0, 0)`;
      updateWave(settleX, viewportCenter);

      if (st < 1) {
        randomState.rafId = requestAnimationFrame(stepSettle);
      } else {
        finishSpin(winner, exactCenterX, true);
      }
    };

    const step = (now) => {
      if (!randomState.spinning) return;
      const rawT = Math.min(1, (now - startTime) / ROLL_DURATION);
      const eased = 1 - Math.pow(1 - rawT, 4.6);
      const currentX = startX + (stopX - startX) * eased;
      rEl.rollerStrip.style.transform = `translate3d(${currentX}px, 0, 0)`;
      updateWave(currentX, viewportCenter);

      const idx = Math.floor((viewportCenter - currentX) / STEP);
      if (idx !== lastIdx) {
        lastIdx = idx;
        playTick(rawT);
        pulseCrosshair();
      }

      if (rawT < 1) {
        randomState.rafId = requestAnimationFrame(step);
      } else {
        settleStart = performance.now();
        randomState.rafId = requestAnimationFrame(stepSettle);
      }
    };

    randomState.rafId = requestAnimationFrame(step);
  }

  function updateSpinButton() {
    rEl.spinBtn.classList.toggle("is-spinning", randomState.spinning);
    if (randomState.spinning) {
      rEl.spinBtnLabel.textContent = t("random.btnSkip");
    } else {
      rEl.spinBtnLabel.textContent = randomState.dailyRj ? t("random.btnReroll") : t("random.btnDrawDaily");
    }
  }

  function updateTelemetry() {
    rEl.telemetryDot.classList.toggle("is-live", randomState.spinning || Boolean(randomState.currentWork));
    const pool = getEligiblePool();
    if (randomState.loadError) {
      rEl.telemetryText.textContent = randomState.loadError;
    } else if (!randomState.loaded) {
      rEl.telemetryText.textContent = t("works.loading");
    } else if (randomState.spinning) {
      rEl.telemetryText.textContent = t("random.telemetryRolling");
    } else if (pool.length === 0) {
      rEl.telemetryText.textContent = t("random.telemetryEmpty");
    } else if (randomState.currentWork) {
      rEl.telemetryText.textContent = t("random.telemetryLocked", { rj: randomState.currentWork.rj });
    } else {
      rEl.telemetryText.textContent = t("random.telemetryReady");
    }
  }

  /* Result Stage */
  function renderResultStage() {
    if (randomState.loadError) {
      rEl.resultStage.classList.add("is-hidden-state");
      rEl.resultStage.innerHTML = `
        <p>${escapeHtml(randomState.loadError)}</p>
        <button type="button" class="button secondary" id="randomRetryPoolBtn">${escapeHtml(t("works.retry"))}</button>
      `;
      document.getElementById("randomRetryPoolBtn")?.addEventListener("click", () => loadRandomPool({ force: true }));
      return;
    }
    if (!randomState.loaded) {
      rEl.resultStage.classList.add("is-hidden-state");
      rEl.resultStage.innerHTML = `<p>${escapeHtml(t("works.loading"))}</p>`;
      return;
    }

    const pool = getEligiblePool();
    if (!randomState.currentWork) {
      rEl.resultStage.classList.add("is-hidden-state");
      if (randomState.totalEligible === 0) {
        rEl.resultStage.innerHTML = `<p>${escapeHtml(t("random.emptyLibrary"))}</p>`;
      } else if (pool.length === 0) {
        rEl.resultStage.innerHTML = `
          <p>${escapeHtml(t("random.emptyPrompt"))}</p>
          <button type="button" class="button secondary" id="randomEmptyResetBtn">${escapeHtml(t("random.btnResetFilters"))}</button>
        `;
        document.getElementById("randomEmptyResetBtn")?.addEventListener("click", clearAllFilters);
      } else {
        rEl.resultStage.innerHTML = `<p>${escapeHtml(t("random.standbyPrompt"))}</p>`;
      }
      return;
    }

    const w = randomState.currentWork;
    const title = workTitle(w);
    const vas = splitVoiceActors(w.voice_actors);
    const tags = splitSpaceTags(w.tags);
    const isDaily = w.rj === randomState.dailyRj;
    const high = isHighRated(w);
    const hasPaths = Array.isArray(w.local_paths) && w.local_paths.length > 0;

    rEl.resultStage.classList.remove("is-hidden-state");
    rEl.resultStage.innerHTML = `
      <div class="result-cover-col">
        <button type="button" class="result-cover-btn" id="randomOpenCoverViewer" data-cover="${escapeAttr(w.rj)}" aria-label="${escapeAttr(t("cover.open", { title }))}">
          <span class="roller-placeholder">${escapeHtml(t("random.noCover"))} · ${escapeHtml(w.rj)}</span>
          <img alt="" decoding="async" data-art="${escapeAttr(w.rj)}" data-kind="hd">
        </button>
        <div class="result-badges">
          ${isDaily ? `<span class="random-badge is-daily">${escapeHtml(t("random.badgeDaily"))}</span>` : ""}
          ${high ? `<span class="random-badge is-high">${escapeHtml(t("random.badgeHigh"))}</span>` : ""}
          <span class="random-badge ${w.listened ? "" : "is-unheard"}">${escapeHtml(w.listened ? t("random.badgeListened") : t("random.badgeUnheard"))}</span>
        </div>
      </div>
      <div class="result-meta-col">
        <div class="result-head">
          <span class="result-rj">${escapeHtml(w.rj)}</span>
          <button type="button" class="mini-button" id="randomCopyResultRj">${escapeHtml(t("detail.copyRj"))}</button>
        </div>
        <h2 class="result-title">${escapeHtml(title)}</h2>
        <div class="result-stats-row">
          <span>${escapeHtml(t("table.circle"))}: <strong>${escapeHtml(w.circle || "—")}</strong></span>
          <span>${escapeHtml(t("table.voiceActors"))}: <strong>${escapeHtml(vas.join(" / ") || "—")}</strong></span>
          <span>${escapeHtml(t("table.releaseDate"))}: <strong>${escapeHtml(w.release_date || "—")}</strong></span>
        </div>
        <div class="result-stats-row">
          <span>${escapeHtml(t("table.average"))}: <strong>★ ${formatRating(w.rating_average)} (${formatCount(w.rating_count)})</strong></span>
          <span>${escapeHtml(t("table.sales"))}: <strong>${formatCount(w.sales_count)}</strong></span>
        </div>
        ${tags.length ? `<div class="random-tag-list">${tags.map((tag) => `<button type="button" class="random-tag-chip" data-random-tag="${escapeAttr(tag)}">${escapeHtml(tag)}</button>`).join("")}</div>` : ""}
        <div class="result-actions">
          <button type="button" class="button" id="randomPlayResultBtn" ${hasPaths ? "" : "disabled"}>${escapeHtml(t("random.btnPlay"))}</button>
          <button type="button" class="button secondary" id="randomRerollResultBtn" ${pool.length === 0 ? "disabled" : ""}>${escapeHtml(t("random.btnReroll"))}</button>
          <button type="button" class="button secondary" id="randomDetailsResultBtn">${escapeHtml(t("random.btnDetails"))}</button>
          <button type="button" class="button secondary" id="randomOpenFolderBtn" ${hasPaths ? "" : "disabled"}>${escapeHtml(t("detail.openFolder"))}</button>
        </div>
      </div>
    `;

    const coverBtn = document.getElementById("randomOpenCoverViewer");
    const coverImg = coverBtn?.querySelector("img");
    if (coverImg && coverBtn) {
      coverImg.addEventListener("load", () => {
        coverBtn.disabled = false;
        const ph = coverBtn.querySelector(".roller-placeholder");
        if (ph) ph.hidden = true;
      });
      coverImg.addEventListener("error", () => {
        coverImg.hidden = true;
        coverBtn.disabled = true;
        const ph = coverBtn.querySelector(".roller-placeholder");
        if (ph) ph.hidden = false;
      });
      coverBtn.addEventListener("click", () => {
        if (!coverBtn.disabled) openCover(coverBtn, w);
      });
    }

    document.getElementById("randomCopyResultRj")?.addEventListener("click", async () => {
      try { await navigator.clipboard?.writeText(w.rj); } catch { /* ignore */ }
      toast(t("detail.copiedRj", { rj: w.rj }));
    });
    document.getElementById("randomPlayResultBtn")?.addEventListener("click", (ev) => {
      window.LibraryPlayer?.playWork(w, ev.currentTarget);
    });
    document.getElementById("randomRerollResultBtn")?.addEventListener("click", startSpin);
    document.getElementById("randomDetailsResultBtn")?.addEventListener("click", (ev) => {
      showDetails(w, ev.currentTarget);
    });
    document.getElementById("randomOpenFolderBtn")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      if (!w.local_paths?.length) return;
      if (w.local_paths.length === 1) {
        try {
          await sensitivePost("/api/paths/open-saved", { rj: w.rj, path: w.local_paths[0] });
          return;
        } catch {
          showDetails(w, btn);
          return;
        }
      }
      showDetails(w, btn);
    });
    rEl.resultStage.querySelectorAll("[data-random-tag]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const tag = chip.dataset.randomTag;
        if (!tag) return;
        randomState.filters.tag = randomState.filters.tag === tag ? "" : tag;
        rEl.filterTag.value = randomState.filters.tag;
        syncFilterUI();
      });
    });
  }

  /* Session History Strip */
  function findActiveHistoryIndex() {
    if (!randomState.currentWork) return -1;
    for (let i = randomState.history.length - 1; i >= 0; i -= 1) {
      if (randomState.history[i].rj === randomState.currentWork.rj) return i;
    }
    return -1;
  }

  function renderHistoryStrip() {
    if (randomState.history.length === 0) {
      rEl.historyPanel.hidden = true;
      return;
    }
    rEl.historyPanel.hidden = false;
    const activeIdx = findActiveHistoryIndex();
    rEl.historyStrip.innerHTML = randomState.history.map((w, idx) => {
      const active = idx === activeIdx;
      const title = workTitle(w);
      const cachedUrl = thumbUrlCache.get(w.rj);
      const thumbImg = cachedUrl
        ? `<img class="roller-cached-img" src="${escapeAttr(cachedUrl)}" alt="" loading="eager" decoding="async">`
        : "";
      const isDailyItem = idx === 0 && w.rj === randomState.dailyRj;
      return `
        <button type="button" class="history-chip" role="listitem" data-history-idx="${idx}" aria-current="${active ? "true" : "false"}">
          <div class="history-chip-thumb" data-roller-rj="${escapeAttr(w.rj)}">
            ${thumbImg}
            <div class="roller-placeholder"${cachedUrl ? " hidden" : ""}>${escapeHtml(w.rj)}</div>
          </div>
          <div class="history-chip-text">
            <span class="history-chip-top">
              <span>#${idx + 1}</span>
              <span>${escapeHtml(w.rj)}</span>
              ${isDailyItem ? `<span class="history-chip-daily">${escapeHtml(t("random.badgeDaily"))}</span>` : ""}
            </span>
            <span class="history-chip-title">${escapeHtml(title)}</span>
          </div>
        </button>`;
    }).join("");

    rEl.historyStrip.querySelectorAll(".history-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        if (randomState.spinning) return;
        selectHistoryIndex(Number(chip.dataset.historyIdx));
      });
    });
  }

  function selectHistoryIndex(idx) {
    const w = randomState.history[idx];
    if (!w) return;
    randomState.currentWork = w;
    saveDailyState();
    renderStandbyStrip(w);
    updateTelemetry();
    renderResultStage();
    renderHistoryStrip();
    rEl.historyStrip.querySelector(`[data-history-idx="${idx}"]`)?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }

  /* Event Wiring */
  rEl.toggleFast.addEventListener("click", () => {
    randomState.fastMode = !randomState.fastMode;
    rEl.toggleFast.setAttribute("aria-pressed", String(randomState.fastMode));
  });

  rEl.toggleSound.addEventListener("click", () => {
    randomState.soundEnabled = !randomState.soundEnabled;
    rEl.toggleSound.setAttribute("aria-pressed", String(randomState.soundEnabled));
  });

  rEl.resetDaily.addEventListener("click", () => {
    if (randomState.spinning) return;
    writeDailyStorage(null);
    randomState.dailyRj = null;
    randomState.currentWork = null;
    randomState.history = [];
    randomState.drawnSet.clear();
    renderStandbyStrip();
    updateSpinButton();
    updateTelemetry();
    renderResultStage();
    renderHistoryStrip();
    syncFilterUI();
    toast(t("random.toastDailyReset"));
  });

  rEl.filterUnheard.addEventListener("change", () => {
    randomState.filters.unheard = rEl.filterUnheard.checked;
    syncFilterUI();
  });
  rEl.filterTag.addEventListener("change", () => {
    randomState.filters.tag = rEl.filterTag.value;
    syncFilterUI();
  });
  rEl.filterVa.addEventListener("change", () => {
    randomState.filters.voice_actor = rEl.filterVa.value;
    syncFilterUI();
  });
  rEl.filterCircle.addEventListener("change", () => {
    randomState.filters.circle = rEl.filterCircle.value;
    syncFilterUI();
  });
  rEl.filterMinRating.addEventListener("change", () => {
    randomState.filters.min_rating = Number(rEl.filterMinRating.value) || 0;
    syncFilterUI();
  });
  rEl.clearFilters.addEventListener("click", clearAllFilters);
  rEl.spinBtn.addEventListener("click", startSpin);

  document.addEventListener("keydown", (e) => {
    if (state.activeSection !== "random") return;
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (document.querySelector("dialog[open]")) return;
    const active = document.activeElement;
    if (active && (active.matches("input, select, textarea") || active.isContentEditable)) return;

    if (e.code === "Space") {
      if (active && active.matches("button, a[href], summary, [role='button'], [role='option']")) return;
      e.preventDefault();
      if (!rEl.spinBtn.disabled) startSpin();
    } else if (e.code === "KeyF") {
      rEl.toggleFast.click();
    } else if (e.code === "KeyM") {
      rEl.toggleSound.click();
    } else if (e.code === "ArrowLeft" && randomState.history.length > 1) {
      const cur = findActiveHistoryIndex();
      if (cur > 0) {
        e.preventDefault();
        selectHistoryIndex(cur - 1);
      }
    } else if (e.code === "ArrowRight" && randomState.history.length > 1) {
      const cur = findActiveHistoryIndex();
      if (cur >= 0 && cur < randomState.history.length - 1) {
        e.preventDefault();
        selectHistoryIndex(cur + 1);
      }
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (state.activeSection !== "random" || randomState.spinning || rollerCardNodes.length === 0) return;
      const viewportCenter = rEl.rollerViewport.clientWidth / 2 || 400;
      const activeIdx = rollerCardNodes.length === STRIP_LEN ? WIN_INDEX : 6;
      const targetX = viewportCenter - (activeIdx * STEP + CARD_W / 2);
      rEl.rollerStrip.style.transform = `translate3d(${targetX}px, 0, 0)`;
      updateWave(targetX, viewportCenter);
    }).observe(rEl.rollerViewport);
  }

  window.addEventListener("sectionchange", (event) => {
    const section = event.detail?.section;
    if (section === "random") {
      if (resetForNewDayIfNeeded() && randomState.loaded && !randomState.spinning) {
        renderStandbyStrip();
        updateSpinButton();
        updateTelemetry();
        renderResultStage();
        renderHistoryStrip();
        syncFilterUI();
      }
      loadRandomPool();
      requestAnimationFrame(() => {
        if (!randomState.spinning && rollerCardNodes.length > 0) {
          const viewportCenter = rEl.rollerViewport.clientWidth / 2 || 400;
          const activeIdx = rollerCardNodes.length === STRIP_LEN ? WIN_INDEX : 6;
          const targetX = viewportCenter - (activeIdx * STEP + CARD_W / 2);
          rEl.rollerStrip.style.transform = `translate3d(${targetX}px, 0, 0)`;
          updateWave(targetX, viewportCenter);
        }
      });
    } else if (randomState.spinning && randomState.spinCtx) {
      finishSpin(randomState.spinCtx.winner, randomState.spinCtx.exactCenterX, false);
    }
  });

  window.addEventListener("libraryupdated", () => {
    randomState.dirty = true;
    if (state.activeSection === "random" && !randomState.spinning) {
      loadRandomPool({ force: true });
    }
  });

  window.addEventListener("listeningrecorded", (event) => {
    const rj = String(event.detail?.rj || "").toUpperCase();
    if (!rj) return;
    randomState.dirty = true;
    const target = workByRj(rj);
    if (target) target.listened = true;
    if (randomState.currentWork?.rj === rj) {
      randomState.currentWork.listened = true;
      if (state.activeSection === "random" && !randomState.spinning) renderResultStage();
    }
    syncFilterUI();
  });

  window.addEventListener("localechange", () => {
    populateFilterOptions();
    syncFilterUI();
    updateSpinButton();
    updateTelemetry();
    renderResultStage();
    renderHistoryStrip();
  });

  if (state.activeSection === "random") {
    loadRandomPool();
  }
})();
