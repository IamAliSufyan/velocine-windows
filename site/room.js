(() => {
  'use strict';

  // Pixel-measured geometry from c/room.png (1344 x 756)
  // TV inner black glass: x=[442..902], y=[182..443]
  const ROOM_W = 1344;
  const ROOM_H = 756;
  const ROOM_ASPECT = ROOM_W / ROOM_H;
  const TV_X = 442 / ROOM_W;
  const TV_Y = 182 / ROOM_H;
  const TV_W = 461 / ROOM_W;
  const TV_H = 262 / ROOM_H;
  const TV_CX = (442 + 461 / 2) / ROOM_W;
  const TV_CY = (182 + 262 / 2) / ROOM_H;
  const TV_ASPECT = 461 / 262;

  // Walnut sideboard open top surface directly below TV
  const SIDEBOARD_X = 672 / ROOM_W;
  const SIDEBOARD_Y = 530 / ROOM_H;

  const root = document.documentElement;
  const runway = document.getElementById('top');
  const roomCamera = document.getElementById('roomCamera');
  const roomBlur = document.getElementById('roomBlur');
  const lampEdgeGlow = document.getElementById('lampEdgeGlow');
  const cinemaVignette = document.getElementById('cinemaVignette');

  const tvScreen = document.getElementById('tvScreen');
  const heroContent = document.getElementById('heroContent');
  const tvLibrary = document.getElementById('tvLibrary');
  const appSearch = document.getElementById('appSearch');
  const tvReflection = document.getElementById('tvReflection');

  const searchSection = document.getElementById('searchSection');
  const s2Text = document.getElementById('s2Text');
  const sideboardKeycaps = document.getElementById('sideboardKeycaps');
  const keycapTrigger = document.getElementById('keycapTrigger');
  const keyK = document.getElementById('keyK');

  const sofaCamera = document.getElementById('sofaCamera');
  const sofaBlurLayer = document.getElementById('sofaBlur');

  const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

  // Utility math
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const invLerp = (a, b, v) => clamp((v - a) / (b - a), 0, 1);
  const smoothstep = (t) => t * t * (3 - 2 * t);
  const easeOutCubic = (t) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
  const easeInOutQuart = (t) => {
    const x = clamp(t, 0, 1);
    return x < 0.5 ? 8 * x * x * x * x : 1 - Math.pow(-2 * x + 2, 4) / 2;
  };

  // Prepare word-by-word reveal spans safely via DOM API (no innerHTML, never cuts a word in half)
  let charSpans = [];
  let s2OriginalText = s2Text ? s2Text.textContent.trim() : '';

  function buildCharSpans() {
    if (!s2Text || charSpans.length > 0) return;
    const words = s2OriginalText.split(/\s+/);
    const frag = document.createDocumentFragment();
    charSpans = [];

    words.forEach((word, wi) => {
      const wordSpan = document.createElement('span');
      wordSpan.className = 's2-char';
      wordSpan.textContent = word;
      frag.appendChild(wordSpan);
      charSpans.push(wordSpan);

      if (wi < words.length - 1) {
        frag.appendChild(document.createTextNode(' '));
      }
    });

    s2Text.replaceChildren(frag);
  }

  // State
  let motionEnabled = false;
  let vw = window.innerWidth;
  let vh = window.innerHeight;
  let isPortrait = vw < vh && vw <= 820;

  // Base layout sizes for full-res elements (always scaled <= 1.0 to stay razor sharp)
  let baseRoomW = 1600;
  let baseRoomH = 900;
  let baseTvW = 1120;
  let baseTvH = 636;
  let baseSofaW = 1600;
  let baseSofaH = 900;

  // Scroll & opening animation state
  let rawProgress = 0;
  let smoothProgress = 0;
  let openingStart = 0;
  let openingWarmth = 0;
  let openingDone = false;
  let rafId = 0;

  // Search state (scroll-driven + real Enter key)
  let searchOpen = false;
  let manualOverride = null; // null | boolean
  let lastScrollSearchState = false;
  let section2InView = false;
  let staticSearchOpen = true;
  let revealedCharCount = 0;

  function setSearchUI(isOpen, instant, pressPhase) {
    searchOpen = isOpen;
    if (keycapTrigger) {
      keycapTrigger.setAttribute('aria-pressed', isOpen ? 'true' : 'false');
    }

    if (appSearch) {
      appSearch.classList.toggle('is-instant', Boolean(instant));
      appSearch.classList.toggle('is-open', isOpen);
      if (!motionEnabled) {
        appSearch.classList.toggle('is-closed-static', !isOpen);
      }
    }

    if (keyK) {
      keyK.classList.toggle('is-instant', Boolean(instant));
      const kDown = pressPhase !== undefined ? pressPhase > 0.45 : isOpen;
      keyK.classList.toggle('is-pressed', kDown);
    }
  }

  function computeLayoutMetrics() {
    vw = window.innerWidth;
    vh = window.innerHeight;
    isPortrait = vw < vh && vw <= 820;

    if (!motionEnabled) {
      // Clear any inline styles left from motion mode
      [
        roomCamera, roomBlur, lampEdgeGlow, cinemaVignette,
        tvScreen, heroContent, tvLibrary, tvReflection,
        searchSection, sideboardKeycaps, sofaCamera, sofaBlurLayer
      ].forEach((el) => {
        if (el) el.removeAttribute('style');
      });
      return;
    }

    // Determine largest base size needed so elements only ever scale <= 1.0
    if (isPortrait) {
      baseTvW = Math.round(vh * 0.6 * TV_ASPECT);
      baseTvH = Math.round(baseTvW / TV_ASPECT);
      baseRoomW = Math.round(baseTvW / TV_W);
      baseRoomH = Math.round(baseRoomW / ROOM_ASPECT);
      baseSofaW = Math.round(Math.max(vw * 2.15, 860));
      baseSofaH = Math.round(baseSofaW / ROOM_ASPECT);
    } else {
      baseTvW = Math.round(Math.min(vw * 0.78, vh * 0.64 * TV_ASPECT));
      baseTvH = Math.round(baseTvW / TV_ASPECT);
      baseRoomW = Math.round(baseTvW / TV_W);
      baseRoomH = Math.round(baseRoomW / ROOM_ASPECT);
      const coverW = Math.max(vw, vh * ROOM_ASPECT) * 1.04;
      baseSofaW = Math.round(Math.max(vw * 1.28, coverW * 1.24));
      baseSofaH = Math.round(baseSofaW / ROOM_ASPECT);
    }

    // Photo layers never get bigger than the photos themselves: cheaper to move, same sharpness
    baseRoomW = Math.min(baseRoomW, ROOM_W);
    baseRoomH = Math.round(baseRoomW / ROOM_ASPECT);
    baseSofaW = Math.min(baseSofaW, ROOM_W);
    baseSofaH = Math.round(baseSofaW / ROOM_ASPECT);

    roomCamera.style.width = `${baseRoomW}px`;
    roomCamera.style.height = `${baseRoomH}px`;
    tvScreen.style.width = `${baseTvW}px`;
    tvScreen.style.height = `${baseTvH}px`;
    sofaCamera.style.width = `${baseSofaW}px`;
    sofaCamera.style.height = `${baseSofaH}px`;
    measureCopy();
  }

  // Bottom edge of the section 2 text: the TV always hangs below it
  let copyBottom = 0;
  function measureCopy() {
    copyBottom = searchSection.offsetTop + searchSection.offsetHeight;
  }

  function getScrollProgress() {
    if (!runway) return 0;
    const rect = runway.getBoundingClientRect();
    const maxScroll = Math.max(1, runway.offsetHeight - vh);
    return clamp(-rect.top / maxScroll, 0, 1);
  }

  // Compute the 3 keyframe camera geometries for current viewport
  function getKeyframes() {
    if (isPortrait) {
      // Opening: so close that the glass runs past both sides of the phone
      // KF1: Pulled back behind sofa — real 16:9 TV
      const tvW1 = vw * 0.88;
      const tvH1 = tvW1 / TV_ASPECT;
      const tvCY1 = vh * 0.46;

      // KF2: Section 2 — centre the heading + TV + Enter key group cleanly below the nav
      const tvW2 = vw * 0.92;
      const tvH2 = tvW2 / TV_ASPECT;
      const tvCY2 = copyBottom + 24 + tvH2 * 0.5;

      return {
        kf0: { tvW: baseTvW, tvCY: vh * 0.47 },
        kf1: { tvW: tvW1, tvH: tvH1, tvCY: tvCY1 },
        kf2: { tvW: tvW2, tvH: tvH2, tvCY: tvCY2 }
      };
    }

    // Desktop (1440x900, 1920x1080, etc.)
    const tvW0 = baseTvW;
    // Keep clear air between the nav pill (ends at 80px) and the TV
    const tvCY0 = Math.max(vh * 0.478, 116 + tvW0 / TV_ASPECT * 0.5);

    const coverRoomW = Math.max(vw, vh * ROOM_ASPECT) * 1.04;
    const coverRoomH = coverRoomW / ROOM_ASPECT;
    const tvW1 = coverRoomW * TV_W;
    const tvCY1 = (vh - coverRoomH) * 0.5 + TV_CY * coverRoomH;

    // Section 2: generous dark plaster wall above TV for h2+text, large crisp TV, walnut sideboard visible below
    const tvTop2 = copyBottom + 24;
    // Tall enough that the wall still reaches the top of the window
    const minTvH2 = (tvTop2 + 6) / (TV_CY / TV_H - 0.5);
    const tvH2 = Math.max(Math.min(vh * 0.445, vw * 0.64 / TV_ASPECT), minTvH2);
    const tvW2 = tvH2 * TV_ASPECT;
    const actualTvH2 = tvH2;
    const roomH2 = actualTvH2 / TV_H;
    // Ensure top of room never shows a gap while keeping sideboard visible
    const maxTvCY2 = TV_CY * roomH2 - 6;
    const tvCY2 = Math.min(clamp(vh * 0.522, tvTop2 + tvH2 * 0.5, tvTop2 + 32 + tvH2 * 0.5), maxTvCY2);

    return {
      kf0: { tvW: tvW0, tvCY: tvCY0 },
      kf1: { tvW: tvW1, tvCY: tvCY1 },
      kf2: { tvW: tvW2, tvCY: tvCY2 }
    };
  }

  function renderFrame(progress, warmth) {
    const kf = getKeyframes();

    // Split total scroll runway [0..1]:
    // p1 [0.00 -> 0.50]: Section 1 pinned stretch (~220vh) — pull back & sit down behind sofa
    // p2 [0.50 -> 1.00]: Section 2 — push back in to TV, h2/text on wall, Ctrl+K on sideboard
    const p1 = invLerp(0.0, 0.48, progress);
    const p2 = invLerp(0.48, 0.94, progress);

    const e1 = easeInOutQuart(p1);
    const e2Push = easeInOutQuart(invLerp(0.0, 0.46, p2));

    // Interpolate room camera (tvW, tvCY)
    let curTvW;
    let curTvCY;
    if (p2 <= 0) {
      curTvW = lerp(kf.kf0.tvW, kf.kf1.tvW, e1);
      curTvCY = lerp(kf.kf0.tvCY, kf.kf1.tvCY, e1);
    } else {
      curTvW = lerp(kf.kf1.tvW, kf.kf2.tvW, e2Push);
      curTvCY = lerp(kf.kf1.tvCY, kf.kf2.tvCY, e2Push);
    }

    // Project room plane from (curTvW, curTvCY)
    const roomRenderW = curTvW / TV_W;
    const roomRenderH = roomRenderW / ROOM_ASPECT;
    const roomScale = roomRenderW / baseRoomW;
    const roomLeft = vw * 0.5 - TV_CX * roomRenderW;
    const roomTop = curTvCY - TV_CY * roomRenderH;

    roomCamera.style.transform = `translate3d(${roomLeft.toFixed(2)}px, ${roomTop.toFixed(2)}px, 0) scale(${roomScale.toFixed(5)})`;

    // Shallow depth-of-field blur & darkness on room wall to hide small-photo softness when close
    const roomClarity = smoothstep(invLerp(0.0, 0.72, p1));
    roomBlur.style.opacity = (1 - roomClarity).toFixed(3);

    // Projected exact TV glass coordinates inside the room photo
    const photoTvX = roomLeft + TV_X * roomRenderW;
    const photoTvY = roomTop + TV_Y * roomRenderH;
    const photoTvW = curTvW;

    const tvScale = photoTvW / baseTvW;
    tvScreen.style.transform = `translate3d(${photoTvX.toFixed(2)}px, ${photoTvY.toFixed(2)}px, 0) scale(${tvScale.toFixed(5)})`;

    // 1. Hero HTML on the black glass: fades out cleanly with subtle optical blur bridge
    const heroFade = 1 - smoothstep(invLerp(0.04, 0.34, p1));
    const heroLift = lerp(0, -18, smoothstep(invLerp(0.04, 0.34, p1)));
    const heroBlur = lerp(0, 4, smoothstep(invLerp(0.06, 0.34, p1)));
    heroContent.style.opacity = heroFade.toFixed(3);
    heroContent.style.pointerEvents = heroFade > 0.2 ? 'auto' : 'none';
      heroContent.style.transform = `translate3d(0, ${heroLift.toFixed(2)}px, 0)`;
    heroContent.style.filter = heroBlur > 0.05 ? `blur(${heroBlur.toFixed(2)}px)` : 'none';

    // 2. TV Player (media/scene.webp): wakes up directly as camera pulls back behind sofa
    const playerIn = smoothstep(invLerp(0.24, 0.62, p1));
    tvLibrary.style.opacity = playerIn.toFixed(3);

    // Subtle OLED glass reflection
    tvReflection.style.opacity = lerp(0.72, 0.38, playerIn).toFixed(3);

    // 4. Lighting choreography (LIGHT is the idea of the page)
    // Left edge warm lamp glow warms up on load, fades out as camera pulls back to reveal real lamp
    const edgeLampFade = 1 - smoothstep(invLerp(0.0, 0.56, p1));
    lampEdgeGlow.style.opacity = (warmth * edgeLampFade).toFixed(3);

    // Deeper upper vignette in Section 2 so h2 & text have high AA contrast on the dark wall
    const vigAlpha = lerp(0.88, 0.62, e1) + 0.34 * e2Push;
    cinemaVignette.style.opacity = clamp(vigAlpha, 0, 1).toFixed(3);

    // 5. Foreground Parallax Sofa (moves at different rate & scale from wall for real depth!)
    let sofaRenderW;
    let sofaRenderH;
    let sofaTop;

    if (isPortrait) {
      const sW0 = Math.max(vw * 2.1, 840);
      const sW1 = Math.max(vw * 2, 740);
      const sW2 = sW1 * 1.25;
      sofaRenderW = p2 <= 0 ? lerp(sW0, sW1, e1) : lerp(sW1, sW2, easeInOutQuart(invLerp(0.0, 0.40, p2)));
      sofaRenderH = sofaRenderW / ROOM_ASPECT;

      // Top of sofa in sofa.webp is at ~0.735 * height
      const sofaTop0 = vh * 0.84 - 0.735 * (sW0 / ROOM_ASPECT);
      const sofaTop1 = vh * 0.755 - 0.735 * (sW1 / ROOM_ASPECT);
      const sofaDrop = lerp(0, vh * 0.36, easeInOutQuart(invLerp(0.0, 0.40, p2)));
      sofaTop = (p2 <= 0 ? lerp(sofaTop0, sofaTop1, e1) : sofaTop1 + sofaDrop);
    } else {
      const coverW = Math.max(vw, vh * ROOM_ASPECT) * 1.04;
      const sW0 = Math.max(vw * 1.22, coverW * 1.18);
      const sW1 = coverW * 1.075; // Slightly closer/larger than room (1.04) for real depth
      const sW2 = sW1 * 1.24;
      sofaRenderW = p2 <= 0 ? lerp(sW0, sW1, e1) : lerp(sW1, sW2, easeInOutQuart(invLerp(0.0, 0.38, p2)));
      sofaRenderH = sofaRenderW / ROOM_ASPECT;

      // At p1=0: sofa top edge & blanket peek cleanly at bottom ~14% of viewport
      const sofaTop0 = vh * 0.858 - 0.735 * (sW0 / ROOM_ASPECT);
      // At p1=1: settled solidly behind the sofa at the bottom edge of the room
      const sofaTop1 = vh - (sW1 / ROOM_ASPECT) + 10;
      const sofaDrop = lerp(0, vh * 0.34, easeInOutQuart(invLerp(0.0, 0.38, p2)));
      sofaTop = p2 <= 0 ? lerp(sofaTop0, sofaTop1, e1) : sofaTop1 + sofaDrop;
    }

    const sofaScale = sofaRenderW / baseSofaW;
    const sofaLeft = (vw - sofaRenderW) * 0.5;
    const sofaClarity = smoothstep(invLerp(0.0, 0.82, p1));
    const sofaAlpha = 1 - smoothstep(invLerp(0.08, 0.38, p2));

    sofaCamera.style.transform = `translate3d(${sofaLeft.toFixed(2)}px, ${sofaTop.toFixed(2)}px, 0) scale(${sofaScale.toFixed(5)})`;
    sofaCamera.style.opacity = sofaAlpha.toFixed(3);
    sofaBlurLayer.style.opacity = (1 - sofaClarity).toFixed(3);

    // 6. Section 2 Copy on the darkened plaster wall above the TV
    const s2CopyIn = easeOutCubic(invLerp(0.22, 0.44, p2));
    const s2Y = lerp(22, 0, s2CopyIn);
    searchSection.style.opacity = s2CopyIn.toFixed(3);
    searchSection.style.transform = `translate3d(-50%, ${s2Y.toFixed(2)}px, 0)`;
    searchSection.style.filter = 'none';
    searchSection.classList.toggle('is-active', s2CopyIn > 0.5);

    // Letter-by-letter reveal for Section 2 secondary text
    if (charSpans.length > 0) {
      const textReveal = invLerp(0.30, 0.56, p2);
      const targetCount = Math.round(textReveal * charSpans.length);
      if (targetCount !== revealedCharCount) {
        const lo = Math.min(targetCount, revealedCharCount);
        const hi = Math.max(targetCount, revealedCharCount);
        for (let i = lo; i < hi; i += 1) {
          charSpans[i].classList.toggle('is-visible', i < targetCount);
        }
        revealedCharCount = targetCount;
      }
    }

    // 7. The Enter keycap standing directly on the walnut sideboard line
    const sbX = roomLeft + SIDEBOARD_X * roomRenderW;
    const sbY = roomTop + SIDEBOARD_Y * roomRenderH;
    const keysIn = easeOutCubic(invLerp(0.28, 0.48, p2));
    const keysY = lerp(12, 0, keysIn);
    // Keep keycaps comfortably inside viewport above bottom edge
    const clampedSbY = Math.min(sbY, vh - 18);
    sideboardKeycaps.style.transform = `translate3d(${sbX.toFixed(2)}px, ${(clampedSbY + keysY).toFixed(2)}px, 0) translate3d(-50%, -100%, 0)`;
    sideboardKeycaps.style.opacity = keysIn.toFixed(3);
    sideboardKeycaps.classList.toggle('is-active', keysIn > 0.5);

    // Track whether Section 2 is currently in view (for the real Enter key)
    const nowInView = p2 > 0.25;
    if (!nowInView && section2InView) {
      // Clear manual override once user scrolls back out of Section 2
      manualOverride = null;
    }
    section2InView = nowInView;

    // 8. Scroll-driven Enter key press
    const scrollPressPhase = invLerp(0.56, 0.72, p2);
    const scrollWantsOpen = scrollPressPhase >= 0.48;

    // If user scrolls significantly past the threshold after manual override, re-sync
    if (manualOverride !== null && scrollWantsOpen !== lastScrollSearchState) {
      manualOverride = null;
    }
    lastScrollSearchState = scrollWantsOpen;

    if (manualOverride !== null) {
      setSearchUI(manualOverride, false);
    } else {
      setSearchUI(scrollWantsOpen, false, scrollPressPhase);
    }
  }

  function tick(now) {
    rafId = 0;
    if (!motionEnabled || document.hidden) return;

    // Single scroll read per animation frame
    rawProgress = getScrollProgress();

    // Opening warm-up (1.6s ease, once)
    if (!openingDone) {
      if (!openingStart) openingStart = now;
      const elapsed = (now - openingStart) / 1600;
      if (elapsed >= 1) {
        openingWarmth = 1;
        openingDone = true;
      } else {
        openingWarmth = easeOutCubic(elapsed);
      }
    }

    // Smooth scroll damping for cinematic camera feel
    const delta = rawProgress - smoothProgress;
    if (Math.abs(delta) < 0.00035) {
      smoothProgress = rawProgress;
    } else {
      smoothProgress += delta * 0.2;
    }

    renderFrame(smoothProgress, openingWarmth);

    // Keep ticking ONLY while opening is running or camera is still settling
    if (!openingDone || Math.abs(rawProgress - smoothProgress) >= 0.00035) {
      rafId = requestAnimationFrame(tick);
    }
  }

  function requestTick() {
    if (!motionEnabled || document.hidden) return;
    if (!rafId) {
      rafId = requestAnimationFrame(tick);
    }
  }

  // The real Enter key skips the intro too, but only when nothing on the page has focus
  function handleKeyDown(e) {
    if (e.key !== 'Enter' || e.repeat || document.activeElement !== document.body) return;
    if (!motionEnabled || !section2InView || runway.getBoundingClientRect().bottom < window.innerHeight * 0.5) return;
    e.preventDefault();
    manualOverride = !searchOpen;
    setSearchUI(manualOverride, true);
    requestTick();
  }

  // Click / tap on sculpted keycaps
  if (keycapTrigger) {
    keycapTrigger.addEventListener('click', () => {
      if (!motionEnabled) {
        staticSearchOpen = !staticSearchOpen;
        setSearchUI(staticSearchOpen, true);
        return;
      }
      manualOverride = !searchOpen;
      setSearchUI(manualOverride, false);
      requestTick();
    });
  }

  window.addEventListener('keydown', handleKeyDown);

  // Smooth anchor scrolling for pill nav links
  document.querySelectorAll('a[href^="#"]').forEach((link) => {
    link.addEventListener('click', (e) => {
      const id = link.getAttribute('href').slice(1);
      if (!id) return;
      const target = document.getElementById(id);
      if (!target) return;
      e.preventDefault();
      if (id === 'top') {
        window.scrollTo({ top: 0, behavior: motionEnabled ? 'smooth' : 'auto' });
      } else {
        target.scrollIntoView({ behavior: motionEnabled ? 'smooth' : 'auto', block: 'start' });
      }
    });
  });

  function applyMotionMode() {
    const allowMotion = !reducedMotionQuery.matches;
    motionEnabled = allowMotion;

    if (allowMotion) {
      root.classList.add('js-motion');
      buildCharSpans();
      computeLayoutMetrics();
      rawProgress = getScrollProgress();
      smoothProgress = rawProgress;
      renderFrame(smoothProgress, openingDone ? 1 : 0);

      // Play 1.6s opening once
      requestAnimationFrame(() => {
        root.classList.add('is-awake');
        requestTick();
      });
    } else {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      root.classList.remove('js-motion', 'is-awake');
      computeLayoutMetrics();
      setSearchUI(staticSearchOpen, true);
    }
  }

  // The text gets taller when the web font arrives or the window narrows
  new ResizeObserver(() => {
    if (!motionEnabled) return;
    measureCopy();
    renderFrame(smoothProgress, openingDone ? 1 : openingWarmth);
  }).observe(searchSection);

  window.addEventListener('scroll', requestTick, { passive: true });
  window.addEventListener('resize', () => {
    computeLayoutMetrics();
    if (motionEnabled) {
      rawProgress = getScrollProgress();
      smoothProgress = rawProgress;
      renderFrame(smoothProgress, openingDone ? 1 : openingWarmth);
    }
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    } else if (motionEnabled) {
      requestTick();
    }
  });

  if (typeof reducedMotionQuery.addEventListener === 'function') {
    reducedMotionQuery.addEventListener('change', applyMotionMode);
  }

  applyMotionMode();
})();
