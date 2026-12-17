(() => {
  'use strict';

  const root = document.documentElement;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const desktopMq = window.matchMedia('(min-width: 901px)');
  const $ = (sel, scope = document) => scope.querySelector(sel);
  const $$ = (sel, scope = document) => Array.from(scope.querySelectorAll(sel));
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const isMotion = () => root.classList.contains('js-motion') && !reduceMotion.matches;

  function setText(el, val) {
    if (el && el.textContent !== val) el.textContent = val;
  }

  function setProp(el, prop, val) {
    if (el && el.style.getPropertyValue(prop) !== val) el.style.setProperty(prop, val);
  }

  // DOM references
  const topEl = $('#top');
  const navClock = $('#navClock');
  const lastClock = $('[data-last-clock]');
  const hud = $('#appSearch');
  const hudCountdown = $('[data-countdown]', hud || document);

  const dlSection = $('#downloads');
  const dlRunway = $('#dlRunway');
  const dlStage = $('#dlStage');
  const dlStepsWrap = $('#dlSteps');
  const dlSteps = $$('.dl-step', dlStage || document);
  const dlWindow = $('#dlWindow');
  const dlSeasonBtn = $('#dlSeasonBtn');
  const dlSummary = $('[data-summary]', dlWindow || document);
  const dlRows = $$('.dl-row', dlWindow || document);
  const dlStats = dlRows.map((r) => $('[data-stats]', r));
  const dlBars = dlRows.map((r) => $('.dl-bar > i', r));
  const dlSizes = dlRows.map((r) => Number(r.dataset.size) || 0);
  const dlPlayer = $('#dlPlayer');
  const dlPlayerClose = $('#dlPlayerClose');
  const dlPlayerSeek = $('.dl-seek i', dlPlayer || document);
  const dlPlayerTime = $('[data-player-time]', dlPlayer || document);
  const dlTiles = $('#dlTiles');

  const trainWindow = $('#trainWindow');
  const searchSection = $('#search');
  const findKeys = $('#findKeys');
  const palette = $('#palette');
  const typedText = $('[data-typed]', palette || document);

  const subsLive = $('#subsLive');
  const subSize = $('#subSize');
  const subHeight = $('#subHeight');
  const subBox = $('#subBox');
  const subDual = $('#subDual');
  const sizeOut = $('[data-out="size"]');
  const heightOut = $('[data-out="height"]');

  const soundSection = $('#sound');
  const nightMode = $('#nightMode');
  const soundState = $('[data-sound-state]', soundSection || document);

  const tvSection = $('#tv');
  const castScene = $('#castScene');
  const castFilm = $('.cast-film', castScene || document);
  const castButtons = $$('[data-cast]', castScene || document);

  const homeSection = $('#home');
  const lastSection = $('.last');
  const lastWall = $('.last-wall', lastSection || document);
  const lastSofa = $('.last-sofa', lastSection || document);

  // Shared state
  const visible = new Set();
  let rafId = 0;
  let clockText = '';

  // Hero HUD countdown state
  let hudWasOpen = false;
  let hudOpenAt = 0;

  // Downloads state
  const dlWindows = [
    [0.08, 0.22],
    [0.08, 0.25],
    [0.22, 0.35],
    [0.25, 0.56],
    [0.35, 0.60],
    [0.56, 0.64]
  ];
  let dlStep = 3;
  let dlMobileStarted = false;
  let dlMobileActive = false;
  let dlMobileElapsed = 0;
  let dlMobileLastTs = 0;
  let dlManualPlayer = null; // null | boolean

  // Search typing state
  let searchEntered = false;
  let typingActive = false;
  let typingStart = 0;
  let typedLen = -1;

  // Sound & Cast one-shot states
  let soundEntered = false;
  let soundTouched = false;
  let soundTimer = 0;
  let castEntered = false;
  let castTouched = false;
  let castTimer = 0;

  function requestTick() {
    if (!rafId && !document.hidden) rafId = window.requestAnimationFrame(tick);
  }

  // ---- Clock ----
  function updateClock() {
    const maxScroll = Math.max(1, root.scrollHeight - window.innerHeight);
    const p = clamp(window.scrollY / maxScroll, 0, 1);
    const mins = (21 * 60 + 41 + Math.round(p * (5 * 60 + 17))) % 1440;
    const h24 = Math.floor(mins / 60);
    const h12 = h24 % 12 || 12;
    const m = String(mins % 60).padStart(2, '0');
    const txt = `${h12}:${m} ${h24 < 12 ? 'am' : 'pm'}`;
    if (txt !== clockText) {
      clockText = txt;
      setText(navClock, txt);
    }
    if (p >= 0.99) setText(lastClock, '2:58 am');
  }

  // ---- Hero HUD countdown ----
  function updateHud(now) {
    if (!hud || !visible.has(topEl)) return false;
    const open = hud.classList.contains('is-open');
    if (open !== hudWasOpen) {
      hudWasOpen = open;
      hudOpenAt = open ? now : 0;
      setText(hudCountdown, '10');
    }
    if (!open || !hudOpenAt) return false;
    const secs = Math.max(0, 10 - Math.floor((now - hudOpenAt) / 1000));
    setText(hudCountdown, String(secs));
    return secs > 0;
  }

  // ---- Section 1: Downloads ----
  function rowProgress(i, p) {
    const [start, end] = dlWindows[i];
    if (p <= start) return 0;
    if (p >= end) return 1;
    if (i === 3 || i === 4) {
      const offStart = 0.38;
      const offEnd = 0.50;
      const activeSpan = (end - start) - (offEnd - offStart);
      const pausedAt = clamp((offStart - start) / activeSpan, 0, 1);
      if (p <= offStart) return clamp((p - start) / activeSpan, 0, pausedAt);
      if (p < offEnd) return pausedAt;
      return clamp(pausedAt + ((p - offEnd) / (end - offEnd)) * (1 - pausedAt), 0, 1);
    }
    return clamp((p - start) / (end - start), 0, 1);
  }

  function formatTime(ratio) {
    const totalSec = Math.round(ratio * (48 * 60 + 10));
    const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const ss = String(totalSec % 60).padStart(2, '0');
    return `${mm}:${ss} / 48:10`;
  }

  function setDlStep(next) {
    if (next === dlStep) return;
    dlStep = next;
    if (dlStage) dlStage.dataset.step = String(next);
    dlSteps.forEach((item) => {
      const active = Number(item.dataset.step) === next;
      item.classList.toggle('is-current', active);
      const btn = $('.dl-step-btn', item);
      if (btn) btn.setAttribute('aria-current', active ? 'step' : 'false');
    });
  }

  function renderDownloads(p) {
    if (!dlStage || !dlWindow) return;
    const step = p < 0.34 ? 1 : p < 0.66 ? 2 : 3;
    const expanded = p >= 0.05;
    const offline = (p >= 0.38 && p < 0.50) || p >= 0.66;
    const autoPlay = p >= 0.74;
    const showPlayer = dlManualPlayer !== null ? dlManualPlayer : autoPlay;

    if (p < 0.66 && dlManualPlayer === false) dlManualPlayer = null;
    setDlStep(step);
    setProp(dlStepsWrap, '--dl-progress', clamp(p, 0.08, 1).toFixed(4));
    dlWindow.classList.toggle('is-expanded', expanded);
    dlWindow.classList.toggle('is-offline', offline);
    dlWindow.classList.toggle('is-playing', showPlayer);
    if (dlPlayer) { dlPlayer.setAttribute('aria-hidden', showPlayer ? 'false' : 'true'); dlPlayer.inert = !showPlayer; }

    if (dlSeasonBtn) {
      dlSeasonBtn.classList.toggle('is-added', expanded);
      dlSeasonBtn.classList.toggle('is-pressing', p >= 0.04 && p < 0.075);
    }

    let usedMb = 0;
    dlRows.forEach((row, i) => {
      const amt = rowProgress(i, p);
      const [start, end] = dlWindows[i];
      const done = p >= end;
      const wait = p < start;
      const active = !done && !wait;
      const stalled = offline && active && p >= 0.38 && p < 0.50;
      row.classList.toggle('is-done', done);
      row.classList.toggle('is-waiting', wait);
      row.classList.toggle('is-active', active);
      row.classList.toggle('is-featured', i === 3 && p >= 0.67 && p < 0.76);
      setProp(dlBars[i], '--p', amt.toFixed(4));

      let txt = 'Waiting';
      if (done) txt = `${dlSizes[i]} MB`;
      else if (stalled) txt = 'Trying again...';
      else if (active) {
        const mb = Math.floor(dlSizes[i] * amt);
        const left = Math.max(1, Math.ceil((dlSizes[i] - mb) / 9.2));
        txt = `${mb} MB of ${dlSizes[i]} MB · 9.2 MB/s · ${left} s left`;
      }
      setText(dlStats[i], txt);

      if (i === 3) {
        const playBtn = $('.dl-play', row);
        if (playBtn) playBtn.classList.toggle('is-pulsing', p >= 0.70 && p < 0.74);
      }
      usedMb += amt * dlSizes[i];
    });

    setText(
      dlSummary,
      expanded
        ? `6 downloads · ${(usedMb / 1024).toFixed(1)} GB used · 142 GB free`
        : '0 downloads'
    );
    if (showPlayer) {
      const seekRatio = clamp(0.18 + clamp((p - 0.74) / 0.26, 0, 1) * 0.44, 0.18, 0.62);
      setProp(dlPlayerSeek, '--seek-p', seekRatio.toFixed(4));
      setText(dlPlayerTime, formatTime(seekRatio));
    }
  }

  function resetDownloadsStatic() {
    if (!dlStage || !dlWindow) return;
    dlStage.classList.remove('is-scripted');
    dlWindow.classList.add('is-expanded');
    dlWindow.classList.remove('is-offline', 'is-playing');
    if (dlPlayer) { dlPlayer.setAttribute('aria-hidden', 'true'); dlPlayer.inert = true; }
    if (dlSeasonBtn) dlSeasonBtn.classList.remove('is-added', 'is-pressing');
    setProp(dlStepsWrap, '--dl-progress', '1');
    dlRows.forEach((row, i) => {
      row.classList.add('is-done');
      row.classList.remove('is-waiting', 'is-active', 'is-featured');
      setText(dlStats[i], `${dlSizes[i]} MB`);
    });
    setText(dlSummary, '6 downloads · 3.0 GB used · 142 GB free');
    dlSteps.forEach((item) => item.classList.add('is-current'));
  }

  function updateDownloads(now) {
    if (!dlRunway || !dlStage || !isMotion()) return false;
    if (desktopMq.matches) {
      if (!visible.has(dlSection)) return false;
      const rect = dlRunway.getBoundingClientRect();
      const span = Math.max(1, dlRunway.offsetHeight - window.innerHeight);
      const p = clamp(-rect.top / span, 0, 1);
      renderDownloads(p);
      return false;
    }
    if (dlMobileActive && visible.has(dlSection)) {
      if (!dlMobileLastTs) dlMobileLastTs = now;
      dlMobileElapsed += Math.min(80, now - dlMobileLastTs);
      dlMobileLastTs = now;
      const p = clamp(dlMobileElapsed / 7600, 0, 0.88);
      renderDownloads(p);
      if (p >= 0.88) {
        dlMobileActive = false;
        return false;
      }
      return true;
    }
    dlMobileLastTs = 0;
    return false;
  }

  // ---- Section 2: Train window scroll parallax ----
  function updateTrain() {
    if (!trainWindow || !visible.has(trainWindow) || !isMotion()) return;
    const rect = trainWindow.getBoundingClientRect();
    const vh = window.innerHeight;
    const progress = clamp((vh - rect.top) / (vh + rect.height), 0, 1);
    const offset = (progress - 0.5) * 2;
    setProp(trainWindow, '--train-x', offset.toFixed(4));
  }

  // ---- Section 3: Search typing ----
  function startSearchDemo(now) {
    if (!palette) return;
    if (findKeys && isMotion()) {
      findKeys.classList.add('is-pressing');
      window.setTimeout(() => findKeys.classList.remove('is-pressing'), 160);
    }
    if (!isMotion()) {
      setText(typedText, 'general');
      palette.classList.add('is-open', 'is-hit');
      return;
    }
    palette.classList.add('is-open');
    palette.classList.remove('is-hit');
    setText(typedText, '');
    typingStart = now;
    typedLen = 0;
    typingActive = true;
    requestTick();
  }

  function updateTyping(now) {
    if (!typingActive || !palette) return false;
    if (!visible.has(searchSection)) return false;
    const count = Math.min(7, Math.floor((now - typingStart) / 75));
    if (count !== typedLen) {
      typedLen = count;
      setText(typedText, 'general'.slice(0, count));
    }
    if (count >= 7) {
      typingActive = false;
      palette.classList.add('is-hit');
      return false;
    }
    return true;
  }

  // ---- Section 4: Subtitles ----
  function setupSubtitles() {
    if (!subsLive) return;
    const applySize = () => {
      if (!subSize) return;
      setProp(subsLive, '--sub-size', (Number(subSize.value) / 100).toFixed(2));
      setText(sizeOut, `${subSize.value}%`);
    };
    const applyHeight = () => {
      if (!subHeight) return;
      setProp(subsLive, '--sub-lift', `${Math.round(Number(subHeight.value) * 1.5)}px`);
      setText(heightOut, subHeight.value);
    };
    const applyBox = () => {
      if (subBox) subsLive.classList.toggle('is-boxed', subBox.checked);
    };
    const applyDual = () => {
      if (!subDual) return;
      subsLive.classList.toggle('is-dual', subDual.checked);
      const sec = $('.subs-secondary', subsLive);
      if (sec) sec.setAttribute('aria-hidden', subDual.checked ? 'false' : 'true');
    };
    if (subSize) subSize.addEventListener('input', applySize);
    if (subHeight) subHeight.addEventListener('input', applyHeight);
    if (subBox) subBox.addEventListener('change', applyBox);
    if (subDual) subDual.addEventListener('change', applyDual);
    applySize();
    applyHeight();
    applyBox();
    applyDual();
  }

  // ---- Section 5: Night mode sound wave ----
  function setupWave() {
    const bars = $$('#soundWave i');
    if (!bars.length) return;
    const compact = window.innerWidth <= 680;
    const total = compact ? Math.min(40, bars.length) : bars.length;
    const peaks = [0.09, 0.27, 0.49, 0.72, 0.89];
    bars.forEach((bar, i) => {
      const pos = i / Math.max(1, total - 1);
      let spike = 0;
      peaks.forEach((c, k) => {
        const w = k === 2 ? 0.032 : 0.022;
        const d = (pos - c) / w;
        spike = Math.max(spike, Math.exp(-0.5 * d * d));
      });
      const jitter = 0.72 + 0.28 * (Math.sin(i * 1.97) * 0.5 + 0.5);
      const loud = Math.max(0, spike * jitter);
      const whisper = 7 + (Math.sin(i * 1.37) * 0.5 + 0.5) * 9;
      const rawH = whisper + loud * (compact ? 126 : 168);
      const sway = 0.5 + 0.5 * Math.sin(pos * Math.PI * 5 + 0.6);
      const nightMin = compact ? 34 : 42;
      const nightSpan = compact ? 36 : 46;
      const nightH = nightMin + (sway * 0.48 + loud * 0.52) * nightSpan;
      const baseH = Math.max(rawH, nightH);
      const delay = Math.abs(i - (total - 1) / 2) * 4;
      setProp(bar, '--wave-h', `${baseH.toFixed(1)}px`);
      setProp(bar, '--wave-normal', (rawH / baseH).toFixed(4));
      setProp(bar, '--wave-night', (nightH / baseH).toFixed(4));
      setProp(bar, '--wave-color', loud > 0.22 ? '#e96452' : '#734b59');
      setProp(bar, '--wave-delay', `${Math.round(delay)}ms`);
    });
  }

  function setNightMode(on) {
    if (!soundSection) return;
    soundSection.classList.toggle('is-night', on);
    if (nightMode && nightMode.checked !== on) nightMode.checked = on;
    setText(soundState, on ? 'Even and calm' : 'Too loud, then too quiet');
  }

  // ---- Section 6: TV Cast ----
  function measureCast() {
    if (!castScene || !castFilm) return;
    const stage = castScene.getBoundingClientRect();
    const tvGlass = $('.set-glass', castScene);
    const lapGlass = $('.laptop-glass', castScene);
    if (!tvGlass || !lapGlass || !stage.width || !stage.height) return;
    const t = tvGlass.getBoundingClientRect();
    const s = lapGlass.getBoundingClientRect();
    setProp(castFilm, '--film-left', `${(t.left - stage.left).toFixed(2)}px`);
    setProp(castFilm, '--film-top', `${(t.top - stage.top).toFixed(2)}px`);
    setProp(castFilm, '--film-width', `${t.width.toFixed(2)}px`);
    setProp(castFilm, '--film-height', `${t.height.toFixed(2)}px`);
    setProp(castFilm, '--cast-x', `${(s.left - t.left).toFixed(2)}px`);
    setProp(castFilm, '--cast-y', `${(s.top - t.top).toFixed(2)}px`);
    setProp(castFilm, '--cast-sx', (s.width / t.width).toFixed(4));
    setProp(castFilm, '--cast-sy', (s.height / t.height).toFixed(4));
  }

  function setCast(target, fromUser) {
    if (!castScene) return;
    if (fromUser) {
      castTouched = true;
      if (castTimer) {
        window.clearTimeout(castTimer);
        castTimer = 0;
      }
    }
    castScene.dataset.on = target;
    castButtons.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.cast === target));
    });
  }

  // ---- Section 10: End living room parallax ----
  function updateLastRoom() {
    if (!lastSection || !visible.has(lastSection) || !isMotion()) return;
    const rect = lastSection.getBoundingClientRect();
    const vh = window.innerHeight;
    const p = clamp((vh - rect.top) / (vh + rect.height), 0, 1) - 0.5;
    setProp(lastWall, '--wall-y', `${(p * -18).toFixed(2)}px`);
    setProp(lastSofa, '--sofa-y', `${(p * -34).toFixed(2)}px`);
  }

  // ---- Main rAF tick (only runs while something is actively moving) ----
  function tick(now) {
    rafId = 0;
    if (document.hidden) return;
    updateClock();
    const hudRunning = updateHud(now);
    const dlRunning = updateDownloads(now);
    updateTrain();
    const typeRunning = updateTyping(now);
    updateLastRoom();
    if (hudRunning || dlRunning || typeRunning) requestTick();
  }

  // ---- IntersectionObserver ----
  function onIntersect(entries) {
    entries.forEach((entry) => {
      const el = entry.target;
      if (entry.isIntersecting) visible.add(el);
      else visible.delete(el);

      if (!entry.isIntersecting) return;

      if (el === dlTiles) dlTiles.classList.add('is-seen');
      if (el === homeSection) homeSection.classList.add('is-entered');
      if (el === lastSection) lastSection.classList.add('is-entered');

      if (el === dlSection && isMotion() && !desktopMq.matches && !dlMobileStarted) {
        dlMobileStarted = true;
        dlMobileActive = true;
        dlMobileLastTs = 0;
        requestTick();
      }
      if (el === searchSection && !searchEntered) {
        searchEntered = true;
        startSearchDemo(performance.now());
      }
      if (el === soundSection && !soundEntered && !soundTouched && isMotion()) {
        soundEntered = true;
        soundTimer = window.setTimeout(() => {
          soundTimer = 0;
          if (!soundTouched) setNightMode(true);
        }, 950);
      }
      if (el === tvSection && !castEntered && !castTouched && isMotion()) {
        castEntered = true;
        measureCast();
        castTimer = window.setTimeout(() => {
          castTimer = 0;
          if (!castTouched) setCast('tv', false);
        }, 850);
      }
      requestTick();
    });
  }

  // ---- Event listeners ----
  if (dlStage) {
    $$('[data-jump-step]', dlStage).forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = Number(btn.dataset.jumpStep);
        const targets = { 1: 0.16, 2: 0.44, 3: 0.84 };
        const targetP = targets[s] || 0.16;
        dlManualPlayer = null;
        if (isMotion() && desktopMq.matches && dlRunway) {
          const top = dlRunway.getBoundingClientRect().top + window.scrollY;
          const span = Math.max(0, dlRunway.offsetHeight - window.innerHeight);
          window.scrollTo({ top: top + span * targetP, behavior: 'smooth' });
        } else {
          dlMobileActive = false;
          renderDownloads(targetP);
        }
      });
    });

    if (dlSeasonBtn) {
      dlSeasonBtn.addEventListener('click', () => {
        dlManualPlayer = null;
        if (isMotion() && desktopMq.matches && dlRunway) {
          const top = dlRunway.getBoundingClientRect().top + window.scrollY;
          const span = Math.max(0, dlRunway.offsetHeight - window.innerHeight);
          window.scrollTo({ top: top + span * 0.20, behavior: 'smooth' });
        } else {
          dlMobileActive = false;
          renderDownloads(0.24);
        }
      });
    }

    $$('[data-play-row]', dlStage).forEach((btn) => {
      btn.addEventListener('click', () => {
        dlManualPlayer = true;
        dlWindow.classList.add('is-playing');
        if (dlPlayer) { dlPlayer.setAttribute('aria-hidden', 'false'); dlPlayer.inert = false; }
      });
    });

    if (dlPlayerClose) {
      dlPlayerClose.addEventListener('click', () => {
        dlManualPlayer = false;
        dlWindow.classList.remove('is-playing');
        if (dlPlayer) { dlPlayer.setAttribute('aria-hidden', 'true'); dlPlayer.inert = true; }
      });
    }
  }

  if (findKeys) {
    findKeys.addEventListener('click', () => startSearchDemo(performance.now()));
  }

  document.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || e.key.toLowerCase() !== 'k' || e.repeat) return;
    if (!visible.has(searchSection)) return;
    e.preventDefault();
    startSearchDemo(performance.now());
  });

  if (nightMode) {
    nightMode.addEventListener('change', () => {
      soundTouched = true;
      if (soundTimer) {
        window.clearTimeout(soundTimer);
        soundTimer = 0;
      }
      setNightMode(nightMode.checked);
    });
  }

  castButtons.forEach((btn) => {
    btn.addEventListener('click', () => setCast(btn.dataset.cast, true));
  });

  if (hud && 'MutationObserver' in window) {
    new MutationObserver(requestTick).observe(hud, { attributes: true, attributeFilter: ['class'] });
  }

  // ---- Init & mode sync ----
  function syncMode() {
    setupWave();
    measureCast();
    if (isMotion()) {
      if (dlStage) dlStage.classList.add('is-scripted');
      if (!desktopMq.matches && !dlMobileStarted) renderDownloads(0);
      if (!soundTouched && !soundEntered) setNightMode(false);
      if (!castTouched && !castEntered) setCast('pc', false);
      if (!searchEntered && palette) {
        palette.classList.remove('is-hit');
        setText(typedText, '');
      }
    } else {
      dlMobileActive = false;
      typingActive = false;
      resetDownloadsStatic();
      setNightMode(true);
      setCast('tv', false);
      if (palette) {
        palette.classList.add('is-open', 'is-hit');
        setText(typedText, 'general');
      }
    }
    updateClock();
    requestTick();
  }

  setupSubtitles();
  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(onIntersect, { threshold: 0.08 });
    [topEl, dlSection, dlTiles, trainWindow, searchSection, soundSection, tvSection, homeSection, lastSection]
      .filter(Boolean)
      .forEach((el) => observer.observe(el));
  }
  syncMode();

  window.addEventListener('scroll', requestTick, { passive: true });
  window.addEventListener('resize', () => {
    setupWave();
    measureCast();
    requestTick();
  }, { passive: true });
  window.addEventListener('load', () => {
    measureCast();
    requestTick();
  }, { once: true });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    } else if (!document.hidden) {
      requestTick();
    }
  });

  if (typeof reduceMotion.addEventListener === 'function') {
    reduceMotion.addEventListener('change', syncMode);
  }
  if (typeof desktopMq.addEventListener === 'function') {
    desktopMq.addEventListener('change', syncMode);
  }
})();
