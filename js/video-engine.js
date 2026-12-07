/**
 * video-engine.js
 * Client-side video frame reverse-alpha unblending & export engine.
 * Uses HTMLVideoElement + Canvas captureStream + MediaRecorder for 100% browser-local
 * video processing with audio preservation (re-encoded via AudioContext + MediaRecorder),
 * lightweight 16x9 scene-cut detection, and controlled tracking reacquisition.
 */
(function () {
  "use strict";

  const GLOBAL_SCOPE =
    typeof window !== "undefined"
      ? window
      : typeof self !== "undefined"
        ? self
        : globalThis;

  function createCanvasSurface(w, h) {
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      return c;
    }
    if (typeof OffscreenCanvas !== "undefined") {
      return new OffscreenCanvas(w, h);
    }
    throw new Error("Canvas surface unavailable in this runtime.");
  }

  const SCENE_SIG_W = 16;
  const SCENE_SIG_H = 9;
  const SCENE_SIG_LEN = SCENE_SIG_W * SCENE_SIG_H;
  const SCENE_CUT_THRESHOLD = 24; // Mean luma delta (0..255) indicating a scene cut

  function supportsMediaRecorder() {
    return typeof MediaRecorder !== "undefined";
  }

  function pickSupportedMimeType(preferredFormat) {
    if (typeof MediaRecorder === "undefined") return null;
    const mp4Candidates = [
      "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
      "video/mp4;codecs=avc1.42E01E",
      "video/mp4",
    ];
    const webmCandidates = [
      "video/webm;codecs=vp9,opus",
      "video/webm;codecs=vp9",
      "video/webm;codecs=vp8,opus",
      "video/webm;codecs=vp8",
      "video/webm",
    ];

    const list =
      preferredFormat === "mp4"
        ? [...mp4Candidates, ...webmCandidates]
        : [...webmCandidates, ...mp4Candidates];

    for (const mime of list) {
      if (MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    }
    return "";
  }

  /**
   * Detect whether a media element appears to have an audio track when browser APIs expose it.
   * Returns true if audio is detected or cannot be determined (safe default), false only when
   * the browser explicitly reports zero audio tracks.
   */
  function mediaLikelyHasAudio(videoEl) {
    if (!videoEl) return false;
    if (typeof videoEl.mozHasAudio === "boolean") {
      return videoEl.mozHasAudio;
    }
    if (videoEl.audioTracks && typeof videoEl.audioTracks.length === "number") {
      return videoEl.audioTracks.length > 0;
    }
    return true;
  }

  const PERIODIC_FULL_SCAN_INTERVAL = 24; // Re-run full-frame verification every ~24 frames (~0.8s @ 30fps)
  const DEFAULT_TRACK_SEARCH_RADIUS = 10; // Local motion window (±10px) between full-frame scans

  function copyRegionGeometry(r) {
    return {
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      baseSize: r.baseSize,
      defaultMargin: r.defaultMargin || 0,
      mask: r.mask,
    };
  }

  /**
   * Stateful full-frame, multi-watermark video tracker with:
   *  - Full-frame initial acquisition (zero fixed-position assumptions)
   *  - Multi-watermark tracking with ±10px local motion + ±2px scale adaptation
   *  - Periodic full-frame verification every 24 frames to eliminate drift and detect new/relocated watermarks
   *  - Lightweight 16x9 luma signature scene-cut detection (<0.05ms per frame)
   *  - Immediate full-frame re-scan on scene cut, disappearance, confidence drop, or out-of-window movement
   *  - Controlled backoff on clean frames (6 -> 12 -> 18 frames) that resets immediately on scene cut
   */
  function createVideoTracker(trackerOptions = {}) {
    let periodicFullScanInterval = Number.isFinite(trackerOptions.periodicFullScanInterval)
      ? Math.max(4, trackerOptions.periodicFullScanInterval)
      : PERIODIC_FULL_SCAN_INTERVAL;
    const trackSearchRadius = Number.isFinite(trackerOptions.trackSearchRadius)
      ? Math.max(2, trackerOptions.trackSearchRadius)
      : DEFAULT_TRACK_SEARCH_RADIUS;

    let sigCanvas = null;
    let sigCtx = null;
    let prevSig = new Float32Array(SCENE_SIG_LEN);
    let currSig = new Float32Array(SCENE_SIG_LEN);
    let hasPrevSig = false;

    let lockedRegions = [];
    let framesSinceScan = 999;
    let framesSinceFullScan = 999;
    let backoffInterval = 6;
    let consecutiveMisses = 0;

    function ensureSigCtx() {
      if (!sigCanvas) {
        sigCanvas = createCanvasSurface(SCENE_SIG_W, SCENE_SIG_H);
        sigCtx = sigCanvas.getContext("2d", { willReadFrequently: true });
        sigCtx.imageSmoothingEnabled = false;
      }
      return sigCtx;
    }

    function detectSceneCut(sourceCanvas) {
      const sctx = ensureSigCtx();
      sctx.drawImage(sourceCanvas, 0, 0, SCENE_SIG_W, SCENE_SIG_H);
      const data = sctx.getImageData(0, 0, SCENE_SIG_W, SCENE_SIG_H).data;

      let diffSum = 0;
      for (let i = 0; i < SCENE_SIG_LEN; i++) {
        const p = i * 4;
        const luma = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        currSig[i] = luma;
        if (hasPrevSig) {
          diffSum += Math.abs(luma - prevSig[i]);
        }
      }

      const isCut = hasPrevSig && diffSum / SCENE_SIG_LEN >= SCENE_CUT_THRESHOLD;
      // Swap buffers without allocating
      const tmp = prevSig;
      prevSig = currSig;
      currSig = tmp;
      hasPrevSig = true;
      return isCut;
    }

    function processFrame(ctx, w, h, options = {}, forceRedetect = false) {
      const isAuto = (options.preset || "auto") === "auto";
      const isManual = Boolean(options.isManualLock);

      if (isManual || !isAuto) {
        return GLOBAL_SCOPE.WatermarkEngine.removeWatermarkFromContext(ctx, w, h, {
          ...options,
          singlePass: true,
        });
      }

      const sceneCut = detectSceneCut(ctx.canvas);
      if (sceneCut || forceRedetect) {
        // Never blindly carry stale watermark geometry across a scene cut or forced re-scan
        lockedRegions = [];
        consecutiveMisses = 0;
        backoffInterval = 6;
        framesSinceScan = 999;
        framesSinceFullScan = 999;
      }

      const hasLock = lockedRegions.length > 0;
      const periodicVerifyDue = hasLock && framesSinceFullScan >= periodicFullScanInterval;
      const shouldAllowRedetect =
        forceRedetect || sceneCut || periodicVerifyDue || hasLock || framesSinceScan >= backoffInterval;

      if (!hasLock && !shouldAllowRedetect) {
        // Controlled clean-frame backoff: avoid burning CPU scanning every frame of clean video
        framesSinceScan++;
        framesSinceFullScan++;
        return {
          ...GLOBAL_SCOPE.WatermarkEngine.resolveGeometry(w, h, options),
          detectedAlpha: 0,
          detected: false,
          restored: false,
          confidence: 0,
          confidenceLevel: "insufficient",
          alphaSource: "unreliable",
          status: "no_watermark",
          lockValid: false,
          regions: [],
          sceneCut,
          fullFrameScan: false,
        };
      }

      const runFullFrameScan = !hasLock || periodicVerifyDue || forceRedetect || sceneCut;
      const frameOpts = {
        ...options,
        singlePass: true,
        verifyLocked: !runFullFrameScan,
        allowRedetect: shouldAllowRedetect,
        trackSearchRadius,
      };
      if (!runFullFrameScan) {
        frameOpts.lockedRegions = lockedRegions;
      }

      const res = GLOBAL_SCOPE.WatermarkEngine.removeWatermarkFromContext(ctx, w, h, frameOpts);

      const validRegions = Array.isArray(res && res.regions)
        ? res.regions.filter(
            (r) => r && r.restored && (r.zncc || 0) >= 0.48 && (r.confidence || 0) >= 0.44
          )
        : [];

      const didFullFrame = Boolean(runFullFrameScan || (res && res.fullFrameScanned));

      if (validRegions.length > 0) {
        lockedRegions = validRegions.map(copyRegionGeometry);
        framesSinceScan = 0;
        framesSinceFullScan = didFullFrame ? 0 : framesSinceFullScan + 1;
        backoffInterval = 6;
        consecutiveMisses = 0;
      } else if (hasLock) {
        consecutiveMisses++;
        if (consecutiveMisses >= 1 || sceneCut || runFullFrameScan) {
          // Tracked watermark disappeared or failed validation — release lock immediately
          lockedRegions = [];
          consecutiveMisses = 0;
        }
        framesSinceScan = 0;
        framesSinceFullScan = 0;
      } else {
        // Controlled backoff on consecutive clean full-frame scans (6 -> 12 -> 18 frames)
        framesSinceScan = 0;
        framesSinceFullScan = 0;
        backoffInterval = Math.min(18, backoffInterval + 6);
      }

      return { ...res, sceneCut, fullFrameScan: didFullFrame };
    }

    function setPeriodicFullScanInterval(interval) {
      if (Number.isFinite(interval)) {
        periodicFullScanInterval = Math.max(4, Math.round(interval));
      }
    }

    function getPeriodicFullScanInterval() {
      return periodicFullScanInterval;
    }

    function setLockedRegions(regions) {
      lockedRegions = Array.isArray(regions)
        ? regions.filter(Boolean).map(copyRegionGeometry)
        : [];
      framesSinceScan = 0;
      framesSinceFullScan = 0;
      backoffInterval = 6;
      consecutiveMisses = 0;
    }

    function getLockedRegions() {
      return lockedRegions.map(copyRegionGeometry);
    }

    function setLockedGeometry(geo) {
      setLockedRegions(geo ? [geo] : []);
    }

    function getLockedGeometry() {
      return lockedRegions.length > 0 ? lockedRegions[0] : null;
    }

    function reset() {
      lockedRegions = [];
      hasPrevSig = false;
      framesSinceScan = 999;
      framesSinceFullScan = 999;
      backoffInterval = 6;
      consecutiveMisses = 0;
    }

    function release() {
      reset();
      if (sigCanvas) {
        sigCanvas.width = 0;
        sigCanvas.height = 0;
        sigCanvas = null;
        sigCtx = null;
      }
    }

    return {
      processFrame,
      setPeriodicFullScanInterval,
      getPeriodicFullScanInterval,
      setLockedRegions,
      getLockedRegions,
      setLockedGeometry,
      getLockedGeometry,
      reset,
      release,
    };
  }

  /**
   * Render a single frame from sourceVideo onto targetCanvas and unblend watermark ROI.
   */
  function renderCleanVideoFrame(sourceVideo, targetCanvas, options, tracker = null, forceRedetect = false) {
    if (!sourceVideo || sourceVideo.readyState < 2) return null;
    const w = sourceVideo.videoWidth;
    const h = sourceVideo.videoHeight;
    if (!w || !h) return null;

    if (targetCanvas.width !== w || targetCanvas.height !== h) {
      targetCanvas.width = w;
      targetCanvas.height = h;
    }

    const ctx = targetCanvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(sourceVideo, 0, 0, w, h);

    if (tracker) {
      return tracker.processFrame(ctx, w, h, options, forceRedetect);
    }
    return GLOBAL_SCOPE.WatermarkEngine.removeWatermarkFromContext(ctx, w, h, options);
  }

  function supportsWorkerPreview() {
    return (
      typeof Worker === "function" &&
      typeof OffscreenCanvas === "function" &&
      typeof createImageBitmap === "function"
    );
  }

  /**
   * Decoupled asynchronous video preview processor with:
   *  - Dedicated Web Worker + OffscreenCanvas + transferable ImageBitmap execution
   *  - Automatic adaptive main-thread fallback when Worker/OffscreenCanvas are unavailable or error
   *  - Strict latest-frame-only processing queue (<= 1 active task, <= 1 newest pending slot)
   *  - Sequence number + sessionId + timestamp gating (never applies stale or out-of-order results)
   *  - Adaptive preview pacing driven by resolution, EWMA worker duration, FPS, confidence & cores
   */
  function createVideoPreviewScheduler(config = {}) {
    const workerUrl = config.workerUrl || "./js/video-worker.js?v=7";
    const onResult = typeof config.onResult === "function" ? config.onResult : () => {};
    const useWorker =
      config.forceFallback ? false : config.customWorkerFactory ? true : supportsWorkerPreview();

    let worker = null;
    let workerReady = false;
    let workerFailed = false;
    let fallbackTracker = null;
    let fallbackCanvas = null;
    let fallbackCtx = null;
    let fallbackTimer = null;
    let throttleTimer = null;

    let sessionId = 1;
    let nextSeq = 1;
    let lastAppliedSeq = 0;
    let inFlight = false;
    let activeRequest = null;
    let pendingRequest = null; // Strictly <= 1 newest pending request (latest-frame-only)
    let captureFailures = 0;
    let lastDispatchAt = 0;
    let lastFrameMediaTime = -1;
    let estimatedFps = 30;
    let lastLockedRegions = [];
    let lastConfidence = 0;

    // EWMA adaptive performance tracking
    let avgTrackedMs = 6;
    let avgFullScanMs = 90;
    let lastWidth = 0;
    let lastHeight = 0;

    const stats = {
      mode: useWorker ? "worker" : "fallback",
      submittedFrames: 0,
      completedFrames: 0,
      droppedPending: 0,
      discardedStale: 0,
      avgWorkerMs: 0,
      maxWorkerMs: 0,
      avgMainDispatchMs: 0,
      maxMainDispatchMs: 0,
      adaptiveIntervalMs: 0,
      periodicFullScanInterval: PERIODIC_FULL_SCAN_INTERVAL,
    };

    function getHardwareCores() {
      if (typeof navigator !== "undefined" && Number.isFinite(navigator.hardwareConcurrency)) {
        return navigator.hardwareConcurrency;
      }
      return 4;
    }

    /**
     * Compute adaptive preview dispatch interval (ms) & periodic full-frame verification
     * interval (frames) based on video resolution, measured worker latency, playback FPS,
     * detection confidence, and device core count.
     */
    function computeAdaptiveBudget(w, h) {
      const pixels = w * h;
      const cores = getHardwareCores();
      const slowDeviceFactor = cores <= 2 ? 1.65 : cores <= 4 ? 1.2 : 1.0;

      // Resolution tier baseline
      let resPeriodic = 24;
      let resMinInterval = 0;
      if (pixels >= 3840 * 2000) {
        // 4K UHD
        resPeriodic = 72;
        resMinInterval = 28;
      } else if (pixels >= 2560 * 1400) {
        // 1440p QHD
        resPeriodic = 54;
        resMinInterval = 18;
      } else if (pixels >= 1920 * 1000) {
        // 1080p FHD
        resPeriodic = 38;
        resMinInterval = 8;
      }

      // Scale periodic full-frame verification with measured full-scan latency & confidence
      const fullScanFactor = avgFullScanMs > 240 ? 1.75 : avgFullScanMs > 120 ? 1.35 : 1.0;
      const confBoost = lastConfidence >= 0.80 && lastLockedRegions.length > 0 ? 1.25 : 0.85;
      const fpsScale = estimatedFps > 45 ? 1.5 : 1.0;
      const periodicInterval = Math.max(
        18,
        Math.min(120, Math.round(resPeriodic * fullScanFactor * confBoost * fpsScale * slowDeviceFactor))
      );

      // Adaptive dispatch spacing: fast devices / fast tracked frames run near full FPS;
      // slower devices / heavy fallback mode pace automatically to protect main-thread smoothness.
      const effectiveCost = stats.mode === "fallback" ? avgTrackedMs * 3.0 + 18 : avgTrackedMs * 1.15;
      const intervalMs = Math.max(resMinInterval, Math.min(250, Math.round(effectiveCost * slowDeviceFactor)));

      stats.adaptiveIntervalMs = intervalMs;
      stats.periodicFullScanInterval = periodicInterval;
      return { intervalMs, periodicInterval };
    }

    function serializeOptionsForWorker(options, manualPickedGeo) {
      const clean = {
        preset: options.preset || "auto",
        offsetX: Number.isFinite(options.offsetX) ? options.offsetX : 0,
        offsetY: Number.isFinite(options.offsetY) ? options.offsetY : 0,
        scale: Number.isFinite(options.scale) ? options.scale : 1.0,
        alphaGain: Number.isFinite(options.alphaGain) ? options.alphaGain : 1.0,
        watermarkValue: Number.isFinite(options.watermarkValue) ? options.watermarkValue : 255,
      };
      if (manualPickedGeo) {
        clean.manualGeometry = {
          x: manualPickedGeo.x,
          y: manualPickedGeo.y,
          width: manualPickedGeo.width,
          height: manualPickedGeo.height,
          baseSize: manualPickedGeo.baseSize || manualPickedGeo.width,
          defaultMargin: manualPickedGeo.defaultMargin || 0,
        };
      }
      return clean;
    }

    function hydrateRegionsForMain(rawRegions) {
      if (!Array.isArray(rawRegions)) return [];
      return rawRegions.map((r) => ({
        ...r,
        mask: GLOBAL_SCOPE.WatermarkEngine.getResizedSquareMask(r.width || r.baseSize || 48),
      }));
    }

    function recordTiming(workerMs, fullFrameScan) {
      stats.completedFrames++;
      if (workerMs > stats.maxWorkerMs) stats.maxWorkerMs = workerMs;
      stats.avgWorkerMs =
        stats.completedFrames === 1
          ? workerMs
          : stats.avgWorkerMs * 0.8 + workerMs * 0.2;
      if (fullFrameScan) {
        avgFullScanMs = avgFullScanMs * 0.65 + workerMs * 0.35;
      } else {
        avgTrackedMs = avgTrackedMs * 0.75 + workerMs * 0.25;
      }
    }

    function switchToFallback() {
      workerFailed = true;
      workerReady = false;
      stats.mode = "fallback";
      if (worker) {
        try {
          worker.terminate();
        } catch {
          // ignore
        }
        worker = null;
      }
      if (!fallbackTracker) {
        fallbackTracker = createVideoTracker();
      }
    }

    function handleWorkerMessage(evt) {
      const msg = evt.data;
      if (!msg || !msg.type) return;

      if (msg.type === "ready") {
        workerReady = true;
        flushPending();
        return;
      }

      if (msg.type === "error") {
        const recoverReq = !pendingRequest && activeRequest && activeRequest.sessionId === sessionId ? activeRequest : null;
        activeRequest = null;
        switchToFallback();
        inFlight = false;
        if (recoverReq) pendingRequest = recoverReq;
        flushPending();
        return;
      }

      if (msg.type === "frameError" || msg.type === "frameDiscarded") {
        if (msg.type === "frameDiscarded") stats.discardedStale++;
        activeRequest = null;
        inFlight = false;
        flushPending();
        return;
      }

      if (msg.type === "frameResult") {
        activeRequest = null;
        inFlight = false;
        const stale = msg.sessionId !== sessionId || msg.seq < lastAppliedSeq;
        if (stale) {
          stats.discardedStale++;
          if (msg.bitmap && typeof msg.bitmap.close === "function") {
            msg.bitmap.close();
          }
          flushPending();
          return;
        }

        lastAppliedSeq = msg.seq;
        recordTiming(msg.workerMs || 0, Boolean(msg.fullFrameScan));
        lastConfidence = msg.confidence || 0;
        lastLockedRegions = msg.restored && Array.isArray(msg.regions) ? msg.regions : [];

        const result = {
          ...msg,
          width: msg.regionWidth || msg.width,
          height: msg.regionHeight || msg.height,
          frameWidth: msg.width,
          frameHeight: msg.height,
        };

        try {
          onResult(result);
        } finally {
          // Guarantee ImageBitmap cleanup even if callback did not close it
          if (msg.bitmap && typeof msg.bitmap.close === "function") {
            try {
              msg.bitmap.close();
            } catch {
              // already closed
            }
          }
        }

        flushPending();
      }
    }

    function initWorker() {
      if (!useWorker || workerFailed || worker) return;
      try {
        worker = config.customWorkerFactory
          ? config.customWorkerFactory(workerUrl)
          : new Worker(workerUrl);
        worker.onmessage = handleWorkerMessage;
        worker.onerror = () => {
          const recoverReq = !pendingRequest && activeRequest && activeRequest.sessionId === sessionId ? activeRequest : null;
          activeRequest = null;
          switchToFallback();
          inFlight = false;
          if (recoverReq) pendingRequest = recoverReq;
          flushPending();
        };
        const masks =
          GLOBAL_SCOPE.WatermarkEngine &&
          typeof GLOBAL_SCOPE.WatermarkEngine.exportMasksForWorker === "function"
            ? GLOBAL_SCOPE.WatermarkEngine.exportMasksForWorker()
            : null;
        worker.postMessage({ type: "init", masks });
      } catch {
        switchToFallback();
      }
    }

    function dispatchFallback(req) {
      const reqSession = req.sessionId;
      const reqSeq = req.seq;
      const runNow = () => {
        fallbackTimer = null;
        if (reqSession !== sessionId || reqSeq < lastAppliedSeq) {
          stats.discardedStale++;
          inFlight = false;
          flushPending();
          return;
        }

        const source = req.sourceVideo;
        if (!source || (typeof source.readyState === "number" && source.readyState < 2)) {
          inFlight = false;
          flushPending();
          return;
        }

        const w = source.videoWidth || source.width;
        const h = source.videoHeight || source.height;
        if (!w || !h) {
          activeRequest = null;
          inFlight = false;
          flushPending();
          return;
        }
        lastWidth = w;
        lastHeight = h;

        if (!fallbackTracker) fallbackTracker = createVideoTracker();
        const budget = computeAdaptiveBudget(w, h);
        fallbackTracker.setPeriodicFullScanInterval(budget.periodicInterval);

        if (!fallbackCanvas) {
          fallbackCanvas = createCanvasSurface(w, h);
          fallbackCtx = fallbackCanvas.getContext("2d", { willReadFrequently: true });
        } else if (fallbackCanvas.width !== w || fallbackCanvas.height !== h) {
          fallbackCanvas.width = w;
          fallbackCanvas.height = h;
        }

        const t0 = performance.now();
        fallbackCtx.drawImage(source, 0, 0, w, h);
        const frameOpts = { ...req.options };
        if (req.manualPickedGeo) {
          frameOpts.lockedGeometry = req.manualPickedGeo;
          frameOpts.isManualLock = true;
        }
        const res = fallbackTracker.processFrame(fallbackCtx, w, h, frameOpts, req.forceRedetect);
        const elapsed = performance.now() - t0;

        activeRequest = null;
        inFlight = false;
        if (reqSession !== sessionId || reqSeq < lastAppliedSeq) {
          stats.discardedStale++;
          flushPending();
          return;
        }

        lastAppliedSeq = reqSeq;
        recordTiming(elapsed, Boolean(res && res.fullFrameScan));
        lastConfidence = (res && res.confidence) || 0;
        lastLockedRegions = res && res.restored && Array.isArray(res.regions) ? res.regions : [];

        onResult({
          ...res,
          sessionId: reqSession,
          seq: reqSeq,
          timestamp: req.timestamp,
          frameWidth: w,
          frameHeight: h,
          workerMs: elapsed,
          fallbackCanvas: res && res.restored ? fallbackCanvas : null,
        });

        flushPending();
      };

      // Yield to browser paint/playback via macrotask so UI remains responsive in fallback mode
      fallbackTimer = setTimeout(runNow, req.forceRedetect ? 0 : 4);
    }

    function dispatchToWorker(req) {
      const dispatchStart = performance.now();
      const source = req.sourceVideo;
      if (!source || (typeof source.readyState === "number" && source.readyState < 2)) {
        inFlight = false;
        return;
      }

      const w = source.videoWidth || source.width;
      const h = source.videoHeight || source.height;
      if (!w || !h) {
        inFlight = false;
        return;
      }
      lastWidth = w;
      lastHeight = h;

      const budget = computeAdaptiveBudget(w, h);
      const captureFn = config.captureBitmap || ((src) => createImageBitmap(src));

      Promise.resolve()
        .then(() => captureFn(source))
        .then((bitmap) => {
          captureFailures = 0;
          const dispatchMs = performance.now() - dispatchStart;
          if (dispatchMs > stats.maxMainDispatchMs) stats.maxMainDispatchMs = dispatchMs;
          stats.avgMainDispatchMs =
            stats.submittedFrames <= 1
              ? dispatchMs
              : stats.avgMainDispatchMs * 0.8 + dispatchMs * 0.2;

          if (!worker || workerFailed || req.sessionId !== sessionId) {
            if (bitmap && typeof bitmap.close === "function") bitmap.close();
            if (req.sessionId !== sessionId) stats.discardedStale++;
            activeRequest = null;
            inFlight = false;
            flushPending();
            return;
          }

          worker.postMessage(
            {
              type: "processFrame",
              sessionId: req.sessionId,
              seq: req.seq,
              timestamp: req.timestamp,
              width: w,
              height: h,
              bitmap,
              options: serializeOptionsForWorker(req.options, req.manualPickedGeo),
              forceRedetect: req.forceRedetect,
              periodicInterval: budget.periodicInterval,
            },
            bitmap ? [bitmap] : []
          );
        })
        .catch(() => {
          captureFailures++;
          activeRequest = null;
          inFlight = false;
          if (captureFailures >= 2) {
            switchToFallback();
            if (!pendingRequest && req.sessionId === sessionId) {
              pendingRequest = req;
            }
          }
          flushPending();
        });
    }

    function startRequest(req) {
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      inFlight = true;
      activeRequest = req;
      lastDispatchAt = performance.now();
      stats.submittedFrames++;

      if (useWorker && !workerFailed) {
        if (!worker) initWorker();
        if (!workerFailed && worker) {
          dispatchToWorker(req);
          return;
        }
      }
      dispatchFallback(req);
    }

    function flushPending() {
      if (inFlight || !pendingRequest) return;
      if (useWorker && !workerFailed && !workerReady) return;

      const req = pendingRequest;
      pendingRequest = null;

      if (req.sessionId !== sessionId) {
        stats.discardedStale++;
        return;
      }

      startRequest(req);
    }

    /**
     * Submit a newly presented video frame to the latest-frame-only scheduler.
     * Never blocks the caller. Drops obsolete queued frames cleanly.
     */
    function submitFrame(sourceVideo, options, manualPickedGeo = null, forceRedetect = false, mediaTime = null) {
      if (!sourceVideo) return false;
      const w = sourceVideo.videoWidth || sourceVideo.width || 0;
      const h = sourceVideo.videoHeight || sourceVideo.height || 0;
      if (!w || !h) return false;

      const ts = Number.isFinite(mediaTime) ? mediaTime : sourceVideo.currentTime || 0;
      if (lastFrameMediaTime >= 0 && ts > lastFrameMediaTime) {
        const dt = ts - lastFrameMediaTime;
        if (dt > 0.005 && dt < 0.25) {
          const instFps = 1 / dt;
          estimatedFps = estimatedFps * 0.8 + instFps * 0.2;
        }
      }
      lastFrameMediaTime = ts;

      // Adaptive pacing during normal playback (never throttles forceRedetect/seek/pause frames)
      if (!forceRedetect && lastWidth === w && lastHeight === h) {
        const { intervalMs } = computeAdaptiveBudget(w, h);
        const elapsedSinceDispatch = performance.now() - lastDispatchAt;
        if (inFlight || elapsedSinceDispatch < intervalMs) {
          if (pendingRequest) {
            stats.droppedPending++;
          }
          pendingRequest = {
            sessionId,
            seq: nextSeq++,
            timestamp: ts,
            sourceVideo,
            options: { ...options },
            manualPickedGeo: manualPickedGeo ? { ...manualPickedGeo } : null,
            forceRedetect: Boolean(forceRedetect || (pendingRequest && pendingRequest.forceRedetect)),
          };
          if (!inFlight && !throttleTimer) {
            const delay = Math.max(1, Math.round(intervalMs - elapsedSinceDispatch));
            throttleTimer = setTimeout(() => {
              throttleTimer = null;
              flushPending();
            }, delay);
          }
          return false;
        }
      }

      const req = {
        sessionId,
        seq: nextSeq++,
        timestamp: ts,
        sourceVideo,
        options: { ...options },
        manualPickedGeo: manualPickedGeo ? { ...manualPickedGeo } : null,
        forceRedetect: Boolean(forceRedetect),
      };

      if (inFlight || (useWorker && !workerFailed && !workerReady)) {
        if (pendingRequest) {
          stats.droppedPending++;
        }
        pendingRequest = req;
        if (useWorker && !workerFailed && !worker) initWorker();
        return false;
      }

      startRequest(req);
      return true;
    }

    function syncCustomMasks() {
      if (worker && !workerFailed) {
        const masks =
          GLOBAL_SCOPE.WatermarkEngine &&
          typeof GLOBAL_SCOPE.WatermarkEngine.exportMasksForWorker === "function"
            ? GLOBAL_SCOPE.WatermarkEngine.exportMasksForWorker()
            : null;
        worker.postMessage({ type: "syncMasks", masks });
      }
      if (fallbackTracker) fallbackTracker.reset();
    }

    /**
     * Invalidate in-flight and pending preview work (called on seek, preset change, pause/reset).
     */
    function invalidate(resetTracker = true) {
      sessionId++;
      lastAppliedSeq = 0;
      if (pendingRequest) {
        stats.droppedPending++;
        pendingRequest = null;
      }
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
        activeRequest = null;
        inFlight = false;
      }
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (resetTracker) {
        lastLockedRegions = [];
        lastConfidence = 0;
        lastFrameMediaTime = -1;
        if (worker && !workerFailed) {
          worker.postMessage({ type: "reset", sessionId });
        }
        if (fallbackTracker) fallbackTracker.reset();
      }
    }

    function getLockedRegions() {
      return hydrateRegionsForMain(lastLockedRegions);
    }

    function getLockedGeometry() {
      const list = getLockedRegions();
      return list.length > 0 ? list[0] : null;
    }

    function getStats() {
      return {
        ...stats,
        inFlight,
        hasPending: Boolean(pendingRequest),
        estimatedFps: Math.round(estimatedFps),
        lockedRegionCount: lastLockedRegions.length,
      };
    }

    function dispose() {
      invalidate(true);
      if (worker) {
        try {
          worker.postMessage({ type: "release", sessionId });
          worker.terminate();
        } catch {
          // ignore
        }
        worker = null;
      }
      workerReady = false;
      if (fallbackTracker) {
        fallbackTracker.release();
        fallbackTracker = null;
      }
      if (fallbackCanvas) {
        fallbackCanvas.width = 0;
        fallbackCanvas.height = 0;
        fallbackCanvas = null;
        fallbackCtx = null;
      }
      inFlight = false;
    }

    // Eagerly spin up worker on creation so masks are hydrated before first playback frame
    if (useWorker) initWorker();

    return {
      submitFrame,
      syncCustomMasks,
      invalidate,
      reset: () => invalidate(true),
      getLockedRegions,
      getLockedGeometry,
      getStats,
      dispose,
    };
  }

  /**
   * Export full video with reverse-alpha watermark removal applied to every frame
   * via Canvas captureStream() + MediaRecorder, preserving audio (re-encoded) when present.
   * Returns an object with { promise, abort }.
   */
  function exportCleanVideo(sourceUrl, options, callbacks = {}) {
    let aborted = false;
    let activeRecorder = null;
    let hiddenVideo = null;
    let rafId = null;
    let vfcHandle = null;
    let audioCtx = null;
    let audioSourceNode = null;
    let audioDestNode = null;
    let mediaStream = null;
    let workCanvas = null;
    const tracker = createVideoTracker();

    const cleanup = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (
        vfcHandle !== null &&
        hiddenVideo &&
        typeof hiddenVideo.cancelVideoFrameCallback === "function"
      ) {
        try {
          hiddenVideo.cancelVideoFrameCallback(vfcHandle);
        } catch {
          // ignore
        }
        vfcHandle = null;
      }
      if (activeRecorder && activeRecorder.state !== "inactive") {
        try {
          activeRecorder.stop();
        } catch {
          // ignore
        }
      }
      if (mediaStream) {
        mediaStream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
            // ignore
          }
        });
        mediaStream = null;
      }
      if (audioSourceNode) {
        try {
          audioSourceNode.disconnect();
        } catch {
          // ignore
        }
        audioSourceNode = null;
      }
      if (audioDestNode) {
        try {
          audioDestNode.disconnect();
        } catch {
          // ignore
        }
        audioDestNode = null;
      }
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
      }
      if (hiddenVideo) {
        hiddenVideo.onloadedmetadata = null;
        hiddenVideo.onended = null;
        hiddenVideo.onerror = null;
        hiddenVideo.pause();
        hiddenVideo.removeAttribute("src");
        hiddenVideo.load();
        hiddenVideo = null;
      }
      if (workCanvas) {
        workCanvas.width = 0;
        workCanvas.height = 0;
        workCanvas = null;
      }
      tracker.release();
    };

    const promise = new Promise((resolve, reject) => {
      const mimeType = pickSupportedMimeType(options.videoFormat || "webm");
      if (mimeType === null) {
        reject(new Error("This browser does not support client-side MediaRecorder video export."));
        return;
      }

      hiddenVideo = document.createElement("video");
      hiddenVideo.src = sourceUrl;
      hiddenVideo.crossOrigin = "anonymous";
      hiddenVideo.playsInline = true;
      hiddenVideo.preload = "auto";
      hiddenVideo.muted = false;

      hiddenVideo.onloadedmetadata = () => {
        if (aborted) {
          cleanup();
          reject(new Error("Export cancelled."));
          return;
        }

        const w = hiddenVideo.videoWidth;
        const h = hiddenVideo.videoHeight;
        const duration = hiddenVideo.duration || 1;
        if (!w || !h) {
          cleanup();
          reject(new Error("Could not read video dimensions."));
          return;
        }

        workCanvas = document.createElement("canvas");
        workCanvas.width = w;
        workCanvas.height = h;
        const ctx = workCanvas.getContext("2d", { willReadFrequently: true });

        const fps = 30;
        mediaStream = workCanvas.captureStream(fps);
        let audioPreserved = false;

        // Audio preservation with re-encoding through AudioContext -> MediaStreamDestination -> MediaRecorder
        if (mediaLikelyHasAudio(hiddenVideo)) {
          try {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (AudioContextClass) {
              audioCtx = new AudioContextClass();
              if (audioCtx.state === "suspended") {
                audioCtx.resume().catch(() => {});
              }
              audioSourceNode = audioCtx.createMediaElementSource(hiddenVideo);
              audioDestNode = audioCtx.createMediaStreamDestination();
              audioSourceNode.connect(audioDestNode);
              const audioTracks = audioDestNode.stream.getAudioTracks();
              if (audioTracks.length > 0) {
                audioTracks.forEach((track) => mediaStream.addTrack(track));
                audioPreserved = true;
              }
            } else {
              hiddenVideo.muted = true;
            }
          } catch {
            // Gracefully fall back to video-only export when source has no decodable audio
            hiddenVideo.muted = true;
            audioPreserved = false;
          }
        } else {
          hiddenVideo.muted = true;
        }

        const bitrate = Number(options.videoBitrate) || 12_000_000;
        const recorderOptions = { videoBitsPerSecond: bitrate };
        if (mimeType) recorderOptions.mimeType = mimeType;

        try {
          activeRecorder = new MediaRecorder(mediaStream, recorderOptions);
        } catch (err) {
          // Retry without explicit mimeType if audio/video codec combo was rejected
          try {
            activeRecorder = new MediaRecorder(mediaStream, { videoBitsPerSecond: bitrate });
          } catch {
            cleanup();
            reject(err);
            return;
          }
        }

        const chunks = [];
        activeRecorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };

        activeRecorder.onstop = () => {
          const wasAborted = aborted;
          const finalMime = (activeRecorder && activeRecorder.mimeType) || mimeType || "video/webm";
          cleanup();
          if (wasAborted) {
            reject(new Error("Export cancelled."));
            return;
          }
          const blob = new Blob(chunks, { type: finalMime });
          const ext = finalMime.includes("mp4") ? "mp4" : "webm";
          resolve({ blob, mimeType: finalMime, extension: ext, audioPreserved });
        };

        activeRecorder.onerror = (e) => {
          cleanup();
          reject((e && e.error) || new Error("Video encoding error."));
        };

        if (!options.isManualLock) {
          if (Array.isArray(options.lockedRegions) && options.lockedRegions.length > 0) {
            tracker.setLockedRegions(options.lockedRegions);
          } else if (options.lockedGeometry) {
            tracker.setLockedGeometry(options.lockedGeometry);
          }
        }

        let lastExportTime = -1;

        const processWorkFrame = (forceScan = false) => {
          if (!hiddenVideo || !workCanvas) return;
          const curTime = hiddenVideo.currentTime;
          if (!forceScan && Math.abs(curTime - lastExportTime) < 0.0005) {
            return;
          }
          lastExportTime = curTime;
          ctx.drawImage(hiddenVideo, 0, 0, w, h);
          tracker.processFrame(ctx, w, h, options, forceScan);
        };

        const renderStep = () => {
          if (aborted || !hiddenVideo) return;
          if (hiddenVideo.readyState >= 2) {
            processWorkFrame(false);

            if (typeof callbacks.onFrame === "function" && workCanvas) {
              callbacks.onFrame(workCanvas);
            }
          }

          const pct = Math.min(99, Math.round((hiddenVideo.currentTime / duration) * 100));
          if (typeof callbacks.onProgress === "function") {
            callbacks.onProgress(pct, hiddenVideo.currentTime, duration);
          }

          if (!hiddenVideo.paused && !hiddenVideo.ended) {
            if (typeof hiddenVideo.requestVideoFrameCallback === "function") {
              vfcHandle = hiddenVideo.requestVideoFrameCallback(renderStep);
            } else {
              rafId = requestAnimationFrame(renderStep);
            }
          }
        };

        hiddenVideo.onended = () => {
          if (typeof callbacks.onProgress === "function") {
            callbacks.onProgress(100, duration, duration);
          }
          if (activeRecorder && activeRecorder.state === "recording") {
            activeRecorder.stop();
          }
        };

        const beginRecording = () => {
          if (aborted || !hiddenVideo) return;
          if (hiddenVideo.readyState >= 2) {
            processWorkFrame(true);
          }
          if (audioCtx && audioCtx.state === "suspended") {
            audioCtx.resume().catch(() => {});
          }
          activeRecorder.start(200);
          hiddenVideo
            .play()
            .then(() => {
              renderStep();
            })
            .catch((err) => {
              cleanup();
              reject(err);
            });
        };

        if (hiddenVideo.currentTime > 0.01) {
          hiddenVideo.addEventListener("seeked", beginRecording, { once: true });
          hiddenVideo.currentTime = 0;
        } else if (hiddenVideo.readyState >= 2) {
          beginRecording();
        } else {
          hiddenVideo.addEventListener("loadeddata", beginRecording, { once: true });
        }
      };

      hiddenVideo.onerror = () => {
        cleanup();
        reject(new Error("Could not decode video file in this browser."));
      };
    });

    return {
      promise,
      abort: () => {
        aborted = true;
        cleanup();
      },
    };
  }

  GLOBAL_SCOPE.VideoEngine = {
    supportsMediaRecorder,
    supportsWorkerPreview,
    pickSupportedMimeType,
    createVideoTracker,
    createVideoPreviewScheduler,
    renderCleanVideoFrame,
    exportCleanVideo,
  };
})();
