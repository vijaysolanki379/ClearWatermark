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

  const EXPORT_WORKER_URL = "./js/export-worker.js?v=8";
  const PREVIEW_WORKER_URL = "./js/video-worker.js?v=8";
  const DEFAULT_PREVIEW_TIMEOUT_MS = 4500;
  const DEFAULT_EXPORT_STALL_TIMEOUT_MS = 45000;
  const capabilityCache = new Map();

  function supportsMediaRecorder() {
    return typeof MediaRecorder !== "undefined";
  }

  function supportsWebCodecsExport() {
    return (
      typeof Worker === "function" &&
      typeof OffscreenCanvas === "function" &&
      typeof VideoDecoder === "function" &&
      typeof VideoEncoder === "function" &&
      typeof VideoFrame === "function"
    );
  }

  /**
   * Strict container MIME selection for MediaRecorder fallback.
   * NEVER silently falls back from MP4 to WebM or from WebM to MP4.
   * Returns a supported MIME string for the requested container, or null if unsupported.
   */
  function pickSupportedMimeType(preferredFormat) {
    if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
      return null;
    }
    const normalized = preferredFormat === "mp4" ? "mp4" : "webm";
    const candidates =
      normalized === "mp4"
        ? [
            "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
            "video/mp4;codecs=avc1.640028,mp4a.40.2",
            "video/mp4;codecs=avc1.42E01E",
            "video/mp4",
          ]
        : [
            "video/webm;codecs=vp9,opus",
            "video/webm;codecs=vp9",
            "video/webm;codecs=vp8,opus",
            "video/webm;codecs=vp8",
            "video/webm",
          ];

    for (const mime of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(mime)) {
          return mime;
        }
      } catch {
        // ignore invalid codec query
      }
    }
    return null;
  }

  /**
   * Inspect raw container header bytes (ISO-BMFF ftyp for MP4, EBML header for WebM).
   */
  function inspectContainerBytes(buffer) {
    if (!buffer || buffer.byteLength < 12) {
      return { container: "unknown", validMp4: false, validWebm: false };
    }
    const bytes = new Uint8Array(buffer, 0, Math.min(64, buffer.byteLength));
    const validMp4 =
      bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
    const validWebm =
      bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
    return {
      container: validMp4 ? "mp4" : validWebm ? "webm" : "unknown",
      validMp4,
      validWebm,
    };
  }

  /**
   * Probe actual browser export capabilities for MP4 and WebM BEFORE export starts.
   * Prefers WebCodecs + Mediabunny (via export-worker.js), falling back to strict MediaRecorder check.
   */
  async function getExportCapabilities(width = 1280, height = 720, bitrate = 12_000_000, probeOptions = {}) {
    const safeW = Math.max(2, Math.round(width || 1280));
    const safeH = Math.max(2, Math.round(height || 720));
    const cacheKey = `${safeW}x${safeH}_${Math.round(bitrate || 12_000_000)}`;
    if (!probeOptions.bypassCache && capabilityCache.has(cacheKey)) {
      return capabilityCache.get(cacheKey);
    }

    const mrMp4Mime = pickSupportedMimeType("mp4");
    const mrWebmMime = pickSupportedMimeType("webm");

    let wcProbe = null;
    if (supportsWebCodecsExport() && !probeOptions.skipWorkerProbe) {
      wcProbe = await new Promise((resolve) => {
        let probeWorker = null;
        let settled = false;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (probeWorker) {
            try {
              probeWorker.terminate();
            } catch {
              // ignore
            }
            probeWorker = null;
          }
          resolve(val);
        };
        const timer = setTimeout(() => finish(null), 4000);
        try {
          probeWorker = probeOptions.customExportWorkerFactory
            ? probeOptions.customExportWorkerFactory(EXPORT_WORKER_URL)
            : new Worker(EXPORT_WORKER_URL, { type: "module" });
          probeWorker.onmessage = (evt) => {
            if (evt.data && evt.data.type === "capabilities") {
              finish(evt.data.capabilities);
            }
          };
          probeWorker.onerror = () => finish(null);
          probeWorker.postMessage({
            type: "probeCapabilities",
            requestId: 1,
            width: safeW,
            height: safeH,
            bitrate,
          });
        } catch {
          finish(null);
        }
      });
    }

    const mp4WebCodecs = Boolean(wcProbe && wcProbe.mp4 && wcProbe.mp4.supported);
    const webmWebCodecs = Boolean(wcProbe && wcProbe.webm && wcProbe.webm.supported);

    const result = {
      webcodecsAvailable: Boolean(wcProbe && wcProbe.webcodecsAvailable),
      mp4: mp4WebCodecs
        ? {
            supported: true,
            engine: "webcodecs-mediabunny",
            videoCodec: wcProbe.mp4.videoCodec,
            audioCodec: wcProbe.mp4.audioCodec,
            mimeType: "video/mp4",
            reason: null,
          }
        : mrMp4Mime
          ? {
              supported: true,
              engine: "mediarecorder-fallback",
              videoCodec: "avc",
              audioCodec: mrMp4Mime.includes("mp4a") ? "aac" : null,
              mimeType: mrMp4Mime,
              reason: "WebCodecs MP4 encoder unavailable; using MediaRecorder MP4 compatibility fallback.",
            }
          : {
              supported: false,
              engine: "none",
              videoCodec: null,
              audioCodec: null,
              mimeType: null,
              reason:
                (wcProbe && wcProbe.mp4 && wcProbe.mp4.reason) ||
                "MP4 encoding is not supported in this browser. Please choose WebM instead.",
            },
      webm: webmWebCodecs
        ? {
            supported: true,
            engine: "webcodecs-mediabunny",
            videoCodec: wcProbe.webm.videoCodec,
            audioCodec: wcProbe.webm.audioCodec,
            mimeType: "video/webm",
            reason: null,
          }
        : mrWebmMime
          ? {
              supported: true,
              engine: "mediarecorder-fallback",
              videoCodec: mrWebmMime.includes("vp9") ? "vp9" : "vp8",
              audioCodec: mrWebmMime.includes("opus") ? "opus" : null,
              mimeType: mrWebmMime,
              reason: "WebCodecs WebM encoder unavailable; using MediaRecorder WebM compatibility fallback.",
            }
          : {
              supported: false,
              engine: "none",
              videoCodec: null,
              audioCodec: null,
              mimeType: null,
              reason:
                (wcProbe && wcProbe.webm && wcProbe.webm.reason) ||
                "WebM encoding is not supported in this browser.",
            },
    };

    if (!probeOptions.bypassCache) {
      capabilityCache.set(cacheKey, result);
    }
    return result;
  }

  /**
   * Mandatory post-export validation BEFORE enabling/triggering download:
   *  1. Non-zero Blob size
   *  2. Matching MIME type & genuine container header magic bytes (ftyp for MP4, EBML for WebM)
   *  3. Temporary Object URL + temporary <video> metadata load (valid width, height, duration)
   *  4. Confirmed first-frame decode (and end-frame seek probe where possible)
   *  5. Guaranteed cleanup of temporary video element and Object URL
   */
  async function validateExportedVideoBlob(blob, expectedFormat, meta = {}) {
    const normalizedFormat = expectedFormat === "mp4" ? "mp4" : "webm";
    if (!blob || typeof blob.size !== "number" || blob.size <= 0) {
      throw new Error("Export validation failed: output file is empty (0 bytes).");
    }

    const mimeLower = String(blob.type || "").toLowerCase();
    if (normalizedFormat === "mp4" && mimeLower && !mimeLower.includes("mp4")) {
      throw new Error(`Export validation failed: expected video/mp4 MIME type but got "${blob.type}".`);
    }
    if (normalizedFormat === "webm" && mimeLower && !mimeLower.includes("webm")) {
      throw new Error(`Export validation failed: expected video/webm MIME type but got "${blob.type}".`);
    }

    const headerBuf = await blob.slice(0, Math.min(64, blob.size)).arrayBuffer();
    const magic = inspectContainerBytes(headerBuf);
    if (normalizedFormat === "mp4" && !magic.validMp4) {
      throw new Error(
        `Export validation failed: file does not have a valid MP4 (ftyp) header (detected "${magic.container}").`
      );
    }
    if (normalizedFormat === "webm" && !magic.validWebm) {
      throw new Error(
        `Export validation failed: file does not have a valid WebM (EBML) header (detected "${magic.container}").`
      );
    }

    // In headless Node test environments without HTMLVideoElement/URL.createObjectURL,
    // allow injected custom validator or return container-verified metadata cleanly.
    if (typeof meta.customPlaybackValidator === "function") {
      return meta.customPlaybackValidator(blob, normalizedFormat, magic);
    }

    if (
      typeof document === "undefined" ||
      typeof document.createElement !== "function" ||
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function"
    ) {
      return {
        valid: true,
        container: magic.container,
        size: blob.size,
        mimeType: blob.type || (normalizedFormat === "mp4" ? "video/mp4" : "video/webm"),
        width: meta.width || 0,
        height: meta.height || 0,
        duration: meta.duration || 0,
        firstFrameDecoded: false,
        endFrameDecoded: false,
        playbackVerified: false,
      };
    }

    const tempUrl = URL.createObjectURL(blob);
    const probeVideo = document.createElement("video");
    probeVideo.muted = true;
    probeVideo.playsInline = true;
    probeVideo.preload = "auto";

    let probeCanvas = null;

    try {
      const result = await new Promise((resolve, reject) => {
        let settled = false;
        const done = (err, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          probeVideo.onloadedmetadata = null;
          probeVideo.onloadeddata = null;
          probeVideo.onseeked = null;
          probeVideo.onerror = null;
          if (err) reject(err);
          else resolve(val);
        };

        const timeoutId = setTimeout(() => {
          done(new Error("Export validation timed out while verifying exported video playback."));
        }, meta.validationTimeoutMs || 10000);

        let metadataReady = false;
        let firstFrameDecoded = false;
        let endFrameDecoded = false;

        const verifyDrawFrame = () => {
          if (probeVideo.readyState < 2 || !probeVideo.videoWidth || !probeVideo.videoHeight) {
            return false;
          }
          try {
            if (!probeCanvas) {
              probeCanvas = document.createElement("canvas");
              probeCanvas.width = 16;
              probeCanvas.height = 16;
            }
            const pctx = probeCanvas.getContext("2d");
            if (pctx) {
              pctx.drawImage(probeVideo, 0, 0, 16, 16);
            }
            return true;
          } catch {
            return false;
          }
        };

        const finalizeValidation = () => {
          const hasAudio =
            typeof probeVideo.mozHasAudio === "boolean"
              ? probeVideo.mozHasAudio
              : probeVideo.audioTracks && typeof probeVideo.audioTracks.length === "number"
                ? probeVideo.audioTracks.length > 0
                : Boolean(meta.audioPreserved);

          done(null, {
            valid: true,
            container: magic.container,
            size: blob.size,
            mimeType: blob.type || (normalizedFormat === "mp4" ? "video/mp4" : "video/webm"),
            width: probeVideo.videoWidth,
            height: probeVideo.videoHeight,
            duration: probeVideo.duration,
            firstFrameDecoded,
            endFrameDecoded,
            hasAudio,
            playbackVerified: true,
          });
        };

        const handleFirstFrame = () => {
          if (!metadataReady || firstFrameDecoded) return;
          if (!verifyDrawFrame()) {
            done(new Error("Export validation failed: could not decode the first frame of the exported video."));
            return;
          }
          firstFrameDecoded = true;

          // Probe near-end frame seekability when duration is finite & > 0.3s
          const dur = probeVideo.duration;
          if (Number.isFinite(dur) && dur > 0.3) {
            const endProbeTimer = setTimeout(() => {
              // Do not fail a valid video solely on slow end-seek, record endFrameDecoded = false
              finalizeValidation();
            }, 2500);

            probeVideo.onseeked = () => {
              clearTimeout(endProbeTimer);
              endFrameDecoded = verifyDrawFrame();
              finalizeValidation();
            };
            try {
              probeVideo.currentTime = Math.max(0.05, dur - 0.12);
            } catch {
              clearTimeout(endProbeTimer);
              finalizeValidation();
            }
          } else {
            endFrameDecoded = true;
            finalizeValidation();
          }
        };

        probeVideo.onloadedmetadata = () => {
          const vw = probeVideo.videoWidth;
          const vh = probeVideo.videoHeight;
          const dur = probeVideo.duration;
          if (!vw || !vh) {
            done(new Error("Export validation failed: exported video reported invalid dimensions (0×0)."));
            return;
          }
          // Note: MediaRecorder WebM occasionally reports Infinity until seek; WebCodecs MP4/WebM must be finite > 0
          if (meta.engine === "webcodecs-mediabunny" && (!Number.isFinite(dur) || dur <= 0)) {
            done(new Error("Export validation failed: exported video has invalid or missing duration metadata."));
            return;
          }
          if (Number.isNaN(dur) || dur <= 0) {
            done(new Error("Export validation failed: exported video has zero or NaN duration."));
            return;
          }
          metadataReady = true;
          if (probeVideo.readyState >= 2) {
            handleFirstFrame();
          }
        };

        probeVideo.onloadeddata = handleFirstFrame;
        probeVideo.onerror = () => {
          done(
            new Error(
              `Export validation failed: browser could not play the generated ${normalizedFormat.toUpperCase()} file.`
            )
          );
        };

        probeVideo.src = tempUrl;
        probeVideo.load();
      });

      return result;
    } finally {
      try {
        probeVideo.pause();
        probeVideo.removeAttribute("src");
        probeVideo.load();
      } catch {
        // ignore
      }
      if (probeCanvas) {
        probeCanvas.width = 0;
        probeCanvas.height = 0;
        probeCanvas = null;
      }
      URL.revokeObjectURL(tempUrl);
    }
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
   *  - Configurable worker timeout watchdog with automatic terminate-and-respawn recovery
   *  - Safe degraded preview mode (NEVER runs synchronous full-resolution processing on the
   *    main thread during active playback; only low-frequency paused/seek inspection)
   *  - Strict latest-frame-only processing queue (<= 1 active task, <= 1 newest pending slot)
   *  - Sequence number + sessionId + timestamp gating (never applies stale or out-of-order results)
   *  - Adaptive preview pacing driven by resolution, EWMA worker duration, FPS, confidence & cores
   */
  function createVideoPreviewScheduler(config = {}) {
    const workerUrl = config.workerUrl || PREVIEW_WORKER_URL;
    const workerTimeoutMs = Number.isFinite(config.workerTimeoutMs)
      ? Math.max(100, config.workerTimeoutMs)
      : DEFAULT_PREVIEW_TIMEOUT_MS;
    const maxWorkerRestarts = Number.isFinite(config.maxWorkerRestarts)
      ? Math.max(0, config.maxWorkerRestarts)
      : 2;
    const allowMainThreadPlaybackFallback = Boolean(config.allowMainThreadPlaybackFallback);
    const onResult = typeof config.onResult === "function" ? config.onResult : () => {};
    const onStatusChange = typeof config.onStatusChange === "function" ? config.onStatusChange : () => {};
    const useWorker =
      config.forceFallback ? false : config.customWorkerFactory ? true : supportsWorkerPreview();

    let worker = null;
    let workerReady = false;
    let workerFailed = false;
    let consecutiveWorkerFailures = 0;
    let fallbackTracker = null;
    let fallbackCanvas = null;
    let fallbackCtx = null;
    let fallbackTimer = null;
    let throttleTimer = null;
    let workerWatchdogTimer = null;
    let degradedNotified = false;
    let disposed = false;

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
      frameErrors: 0,
      workerTimeouts: 0,
      workerRestarts: 0,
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

    function clearWorkerWatchdog() {
      if (workerWatchdogTimer) {
        clearTimeout(workerWatchdogTimer);
        workerWatchdogTimer = null;
      }
    }

    function armWorkerWatchdog(req) {
      clearWorkerWatchdog();
      const watchedSession = req.sessionId;
      const watchedSeq = req.seq;
      workerWatchdogTimer = setTimeout(() => {
        workerWatchdogTimer = null;
        if (disposed || !inFlight || !activeRequest) return;
        if (activeRequest.sessionId !== watchedSession || activeRequest.seq !== watchedSeq) return;
        stats.workerTimeouts++;
        handleWorkerFailure("Worker timed out while processing preview frame.", true);
      }, workerTimeoutMs);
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
      // degraded fallback mode runs low-frequency only (>= 350ms) to protect playback smoothness.
      const effectiveCost =
        stats.mode === "fallback" ? Math.max(350, avgTrackedMs * 4.0 + 120) : avgTrackedMs * 1.15;
      const intervalMs = Math.max(resMinInterval, Math.min(600, Math.round(effectiveCost * slowDeviceFactor)));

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

    function terminateWorkerInstance() {
      clearWorkerWatchdog();
      workerReady = false;
      if (worker) {
        try {
          worker.onmessage = null;
          worker.onerror = null;
          worker.onmessageerror = null;
          worker.terminate();
        } catch {
          // ignore
        }
        worker = null;
      }
    }

    function switchToFallback(reason) {
      workerFailed = true;
      terminateWorkerInstance();
      stats.mode = "fallback";
      if (!fallbackTracker) {
        fallbackTracker = createVideoTracker();
      }
      if (!degradedNotified) {
        degradedNotified = true;
        onStatusChange({
          mode: "fallback",
          reason: reason || "Preview worker unavailable; original playback stays smooth.",
        });
      }
    }

    /**
     * Recover safely from worker timeout, crash, or message error:
     *  - Always clears inFlight & watchdog so the scheduler can NEVER hang.
     *  - Terminates and respawns a fresh worker up to maxWorkerRestarts consecutive failures.
     *  - After repeated failures, degrades gracefully to safe non-blocking fallback mode.
     */
    function handleWorkerFailure(reason, allowRespawn = true) {
      if (disposed) return;
      clearWorkerWatchdog();
      const recoverReq =
        !pendingRequest && activeRequest && activeRequest.sessionId === sessionId
          ? activeRequest
          : null;
      activeRequest = null;
      inFlight = false;
      consecutiveWorkerFailures++;

      if (allowRespawn && useWorker && !workerFailed && consecutiveWorkerFailures <= maxWorkerRestarts) {
        stats.workerRestarts++;
        terminateWorkerInstance();
        onStatusChange({
          mode: "recovering",
          reason: `${reason || "Preview worker stalled."} Recovering worker (${stats.workerRestarts}/${maxWorkerRestarts})...`,
        });
        if (recoverReq) {
          pendingRequest = { ...recoverReq, forceRedetect: true };
        }
        initWorker();
        flushPending();
        return;
      }

      switchToFallback(reason);
      if (recoverReq && (recoverReq.forceRedetect || recoverReq.isPaused || allowMainThreadPlaybackFallback)) {
        pendingRequest = recoverReq;
      }
      flushPending();
    }

    function handleWorkerMessage(evt) {
      if (disposed) return;
      const msg = evt.data;
      if (!msg || !msg.type) return;

      if (msg.type === "ready") {
        workerReady = true;
        flushPending();
        return;
      }

      if (msg.type === "error") {
        handleWorkerFailure(msg.error || "Worker initialization error.", false);
        return;
      }

      if (msg.type === "frameError" || msg.type === "frameDiscarded") {
        clearWorkerWatchdog();
        if (msg.type === "frameDiscarded") {
          stats.discardedStale++;
        } else {
          stats.frameErrors++;
        }
        activeRequest = null;
        inFlight = false;
        flushPending();
        return;
      }

      if (msg.type === "frameResult") {
        clearWorkerWatchdog();
        consecutiveWorkerFailures = 0;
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
      if (disposed || !useWorker || workerFailed || worker) return;
      try {
        worker = config.customWorkerFactory
          ? config.customWorkerFactory(workerUrl)
          : new Worker(workerUrl);
        worker.onmessage = handleWorkerMessage;
        worker.onerror = () => {
          handleWorkerFailure("Preview worker crashed.", true);
        };
        worker.onmessageerror = () => {
          handleWorkerFailure("Preview worker message deserialization failed.", true);
        };
        const masks =
          GLOBAL_SCOPE.WatermarkEngine &&
          typeof GLOBAL_SCOPE.WatermarkEngine.exportMasksForWorker === "function"
            ? GLOBAL_SCOPE.WatermarkEngine.exportMasksForWorker()
            : null;
        worker.postMessage({ type: "init", masks });
      } catch (err) {
        switchToFallback((err && err.message) || "Could not create preview worker.");
      }
    }

    /**
     * Safe fallback mode when Web Worker / OffscreenCanvas is unavailable or disabled.
     * NEVER runs synchronous full-resolution scanning on the main thread during active playback:
     *  - During active playback: skips heavy work so original <video> playback stays smooth.
     *  - When paused or seeking (forceRedetect / isPaused): runs low-frequency macrotask inspection.
     */
    function dispatchFallback(req) {
      const reqSession = req.sessionId;
      const reqSeq = req.seq;
      const source = req.sourceVideo;
      const isPlaying =
        source && typeof source.paused === "boolean" && !source.paused && !source.ended;

      // Never block active video playback with synchronous full-resolution main-thread scanning
      if (isPlaying && !req.forceRedetect && !allowMainThreadPlaybackFallback) {
        activeRequest = null;
        inFlight = false;
        if (!degradedNotified) {
          degradedNotified = true;
          onStatusChange({
            mode: "fallback",
            reason: "Live preview restoration paused (worker unavailable); playback remains smooth and Export cleans every frame.",
          });
        }
        onResult({
          sessionId: reqSession,
          seq: reqSeq,
          timestamp: req.timestamp,
          frameWidth: (source && (source.videoWidth || source.width)) || lastWidth,
          frameHeight: (source && (source.videoHeight || source.height)) || lastHeight,
          width: 0,
          height: 0,
          restored: false,
          detected: false,
          status: "preview_degraded",
          confidence: 0,
          regions: [],
          fallbackCanvas: null,
        });
        flushPending();
        return;
      }

      const runNow = () => {
        fallbackTimer = null;
        if (disposed || reqSession !== sessionId || reqSeq < lastAppliedSeq) {
          stats.discardedStale++;
          activeRequest = null;
          inFlight = false;
          flushPending();
          return;
        }

        if (!source || (typeof source.readyState === "number" && source.readyState < 2)) {
          activeRequest = null;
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
        if (disposed || reqSession !== sessionId || reqSeq < lastAppliedSeq) {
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

      // Yield to browser paint/playback via macrotask so UI remains responsive
      fallbackTimer = setTimeout(runNow, req.forceRedetect ? 16 : 60);
    }

    function dispatchToWorker(req) {
      const dispatchStart = performance.now();
      const source = req.sourceVideo;
      if (disposed || !source || (typeof source.readyState === "number" && source.readyState < 2)) {
        activeRequest = null;
        inFlight = false;
        return;
      }

      const w = source.videoWidth || source.width;
      const h = source.videoHeight || source.height;
      if (!w || !h) {
        activeRequest = null;
        inFlight = false;
        return;
      }
      lastWidth = w;
      lastHeight = h;

      const budget = computeAdaptiveBudget(w, h);
      const captureFn = config.captureBitmap || ((src) => createImageBitmap(src));
      armWorkerWatchdog(req);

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

          if (disposed || !worker || workerFailed || req.sessionId !== sessionId) {
            if (bitmap && typeof bitmap.close === "function") bitmap.close();
            if (req.sessionId !== sessionId) stats.discardedStale++;
            clearWorkerWatchdog();
            activeRequest = null;
            inFlight = false;
            flushPending();
            return;
          }

          try {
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
          } catch (transferErr) {
            if (bitmap && typeof bitmap.close === "function") bitmap.close();
            handleWorkerFailure(
              (transferErr && transferErr.message) || "Failed to transfer frame bitmap to worker.",
              true
            );
          }
        })
        .catch(() => {
          clearWorkerWatchdog();
          captureFailures++;
          stats.frameErrors++;
          activeRequest = null;
          inFlight = false;
          if (captureFailures >= 2) {
            switchToFallback("Failed to capture frame bitmap from video element.");
            if (!pendingRequest && req.sessionId === sessionId && (req.forceRedetect || req.isPaused)) {
              pendingRequest = req;
            }
          }
          flushPending();
        });
    }

    function startRequest(req) {
      if (disposed) return;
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
      if (disposed || inFlight || !pendingRequest) return;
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
      if (disposed || !sourceVideo) return false;
      const w = sourceVideo.videoWidth || sourceVideo.width || 0;
      const h = sourceVideo.videoHeight || sourceVideo.height || 0;
      if (!w || !h) return false;

      const isPaused = Boolean(sourceVideo.paused || sourceVideo.ended);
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
          const prevForce = Boolean(pendingRequest && pendingRequest.forceRedetect);
          if (pendingRequest) {
            stats.droppedPending++;
          }
          pendingRequest = {
            sessionId,
            seq: nextSeq++,
            timestamp: ts,
            sourceVideo,
            isPaused,
            options: { ...options },
            manualPickedGeo: manualPickedGeo ? { ...manualPickedGeo } : null,
            forceRedetect: Boolean(forceRedetect || prevForce),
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
        isPaused,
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
          try {
            worker.postMessage({ type: "reset", sessionId });
          } catch {
            // ignore
          }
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
      disposed = true;
      invalidate(true);
      clearWorkerWatchdog();
      if (worker) {
        try {
          worker.postMessage({ type: "release", sessionId });
        } catch {
          // ignore
        }
        terminateWorkerInstance();
      }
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
      activeRequest = null;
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

  function stripRegionsForTransfer(regions) {
    if (!Array.isArray(regions)) return [];
    return regions.filter(Boolean).map((r) => ({
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      baseSize: r.baseSize || r.width,
      defaultMargin: r.defaultMargin || 0,
    }));
  }

  function stripGeometryForTransfer(geo) {
    if (!geo) return null;
    return {
      x: geo.x,
      y: geo.y,
      width: geo.width,
      height: geo.height,
      baseSize: geo.baseSize || geo.width,
      defaultMargin: geo.defaultMargin || 0,
    };
  }

  /**
   * Controlled MediaRecorder compatibility fallback (ONLY used when WebCodecs is unavailable).
   * Strictly enforces requested format (NEVER silently falls back from MP4 to WebM),
   * emits structured stage updates, and validates the completed Blob before resolving.
   */
  function exportViaMediaRecorderFallback(sourceUrl, requestedFormat, options, callbacks, emitStage) {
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
    const tracker = createVideoTracker({ periodicFullScanInterval: 30, trackSearchRadius: 12 });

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
      const mimeType = pickSupportedMimeType(requestedFormat);
      if (!mimeType) {
        const altWebm = requestedFormat === "mp4" ? pickSupportedMimeType("webm") : null;
        const err = new Error(
          requestedFormat === "mp4"
            ? altWebm
              ? "This browser does not support WebCodecs or native MP4 MediaRecorder encoding. Please select WebM instead."
              : "This browser does not support MP4 video encoding."
            : "This browser does not support WebM video encoding."
        );
        err.code = requestedFormat === "mp4" ? "MP4_UNSUPPORTED" : "WEBM_UNSUPPORTED";
        reject(err);
        return;
      }

      emitStage({
        stage: "preparing",
        progress: 0.03,
        label: `Preparing ${requestedFormat.toUpperCase()} compatibility export...`,
        detail: "WebCodecs unavailable — using strict MediaRecorder fallback",
      });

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

        mediaStream = workCanvas.captureStream(30);
        let audioPreserved = false;

        if (mediaLikelyHasAudio(hiddenVideo)) {
          try {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (AudioContextClass) {
              audioCtx = new AudioContextClass();
              if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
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
            hiddenVideo.muted = true;
            audioPreserved = false;
          }
        } else {
          hiddenVideo.muted = true;
        }

        const bitrate = Number(options.videoBitrate) || 12_000_000;
        try {
          activeRecorder = new MediaRecorder(mediaStream, {
            mimeType,
            videoBitsPerSecond: bitrate,
          });
        } catch (err) {
          cleanup();
          reject(
            new Error(
              `Browser rejected strict ${requestedFormat.toUpperCase()} MediaRecorder configuration (${(err && err.message) || mimeType}).`
            )
          );
          return;
        }

        const chunks = [];
        activeRecorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };

        activeRecorder.onstop = async () => {
          const wasAborted = aborted;
          const finalMime = (activeRecorder && activeRecorder.mimeType) || mimeType;
          cleanup();
          if (wasAborted) {
            reject(new Error("Export cancelled."));
            return;
          }

          emitStage({
            stage: "finalizing_container",
            progress: 0.92,
            label: `Finalizing ${requestedFormat.toUpperCase()} container...`,
            processedTime: duration,
            duration,
          });

          const blob = new Blob(chunks, { type: finalMime });

          try {
            emitStage({
              stage: "validating_output",
              progress: 0.96,
              label: `Validating ${requestedFormat.toUpperCase()} playback & container...`,
              processedTime: duration,
              duration,
            });
            const validation = await validateExportedVideoBlob(blob, requestedFormat, {
              width: w,
              height: h,
              duration,
              audioPreserved,
              engine: "mediarecorder-fallback",
              customPlaybackValidator: options.customPlaybackValidator,
            });
            emitStage({
              stage: "download_ready",
              progress: 1,
              label: "Validated — download ready",
              processedTime: duration,
              duration,
            });
            resolve({
              blob,
              mimeType: finalMime,
              extension: requestedFormat,
              format: requestedFormat,
              container: validation.container,
              audioPreserved,
              engine: "mediarecorder-fallback",
              validation,
              width: w,
              height: h,
              duration: validation.duration || duration,
            });
          } catch (valErr) {
            reject(valErr);
          }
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
        let framesProcessed = 0;

        const processWorkFrame = (forceScan = false) => {
          if (!hiddenVideo || !workCanvas) return;
          const curTime = hiddenVideo.currentTime;
          if (!forceScan && Math.abs(curTime - lastExportTime) < 0.0005) return;
          lastExportTime = curTime;
          ctx.drawImage(hiddenVideo, 0, 0, w, h);
          tracker.processFrame(ctx, w, h, options, forceScan);
          framesProcessed++;
        };

        const renderStep = () => {
          if (aborted || !hiddenVideo) return;
          if (hiddenVideo.readyState >= 2) {
            processWorkFrame(false);
            if (typeof callbacks.onFrame === "function" && workCanvas) {
              callbacks.onFrame(workCanvas);
            }
          }

          const ratio = Math.min(1, Math.max(0, (hiddenVideo.currentTime || 0) / duration));
          emitStage({
            stage: "restoring_frames",
            progress: Math.min(0.88, 0.08 + ratio * 0.8),
            label: `Restoring & encoding frame ${framesProcessed}...`,
            framesProcessed,
            processedTime: hiddenVideo.currentTime || 0,
            duration,
            detail: `${requestedFormat.toUpperCase()} MediaRecorder compatibility fallback`,
          });

          if (!hiddenVideo.paused && !hiddenVideo.ended) {
            if (typeof hiddenVideo.requestVideoFrameCallback === "function") {
              vfcHandle = hiddenVideo.requestVideoFrameCallback(renderStep);
            } else {
              rafId = requestAnimationFrame(renderStep);
            }
          }
        };

        hiddenVideo.onended = () => {
          if (activeRecorder && activeRecorder.state === "recording") {
            activeRecorder.stop();
          }
        };

        const beginRecording = () => {
          if (aborted || !hiddenVideo) return;
          emitStage({
            stage: "detecting_watermark",
            progress: 0.08,
            label: "Detecting watermark across full frame...",
          });
          if (hiddenVideo.readyState >= 2) {
            processWorkFrame(true);
          }
          if (audioCtx && audioCtx.state === "suspended") {
            audioCtx.resume().catch(() => {});
          }
          activeRecorder.start(200);
          hiddenVideo
            .play()
            .then(() => renderStep())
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

  /**
   * Rebuilt frame-accurate video export pipeline.
   *
   * Primary engine:
   *  - Dedicated ES Module Web Worker (export-worker.js) using WebCodecs VideoDecoder/VideoEncoder
   *    + Mediabunny demuxing/muxing (genuine Fast-Start MP4 or WebM, exact timestamps, preserved audio,
   *    zero main-thread blocking, zero frame dropping).
   *
   * Fallback engine (ONLY if WebCodecs is unavailable in the browser):
   *  - Strict-format MediaRecorder compatibility fallback (NEVER silently converts MP4 to WebM).
   *
   * Both paths validate container magic bytes, Blob size, metadata, duration, and first-frame decode
   * via validateExportedVideoBlob() BEFORE resolving download-ready output.
   */
  let nextExportId = 1;

  function exportCleanVideo(sourceInput, options = {}, callbacks = {}) {
    const requestedFormat = options.videoFormat === "mp4" ? "mp4" : "webm";
    const file =
      sourceInput && typeof sourceInput === "object" && sourceInput.file
        ? sourceInput.file
        : typeof Blob !== "undefined" && sourceInput instanceof Blob
          ? sourceInput
          : null;
    const sourceUrl =
      typeof sourceInput === "string"
        ? sourceInput
        : sourceInput && sourceInput.sourceUrl
          ? sourceInput.sourceUrl
          : null;

    const emitStage = (info) => {
      const pct = Math.max(0, Math.min(100, Math.round((info.progress || 0) * 100)));
      if (typeof callbacks.onStage === "function") {
        callbacks.onStage({ ...info, pct });
      }
      if (typeof callbacks.onProgress === "function") {
        callbacks.onProgress(pct, info.processedTime || 0, info.duration || 0, info);
      }
    };

    const canUseWebCodecsWorker =
      !options.forceMediaRecorderFallback &&
      (Boolean(options.customExportWorkerFactory) || supportsWebCodecsExport());

    if (!canUseWebCodecsWorker) {
      if (!sourceUrl) {
        const err = new Error("Compatibility export requires a valid source video URL.");
        err.code = "INVALID_SOURCE";
        return { promise: Promise.reject(err), abort: () => {} };
      }
      return exportViaMediaRecorderFallback(sourceUrl, requestedFormat, options, callbacks, emitStage);
    }

    const exportId = nextExportId++;
    const stallTimeoutMs = Number.isFinite(options.stallTimeoutMs)
      ? Math.max(1000, options.stallTimeoutMs)
      : DEFAULT_EXPORT_STALL_TIMEOUT_MS;

    let worker = null;
    let aborted = false;
    let settled = false;
    let stallTimer = null;
    let abortForceTimer = null;
    let rejectFn = null;

    const clearTimers = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      if (abortForceTimer) {
        clearTimeout(abortForceTimer);
        abortForceTimer = null;
      }
    };

    const terminateWorker = () => {
      clearTimers();
      if (worker) {
        try {
          worker.onmessage = null;
          worker.onerror = null;
          worker.onmessageerror = null;
          worker.terminate();
        } catch {
          // ignore
        }
        worker = null;
      }
    };

    const resetStallWatchdog = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (settled || aborted) return;
      stallTimer = setTimeout(() => {
        if (settled || aborted) return;
        settled = true;
        terminateWorker();
        emitStage({
          stage: "failed",
          progress: 0,
          label: "Export stalled and was safely aborted.",
        });
        const err = new Error(
          "Video export stalled with no worker progress. Resources were released — try again or use a lower resolution/WebM."
        );
        err.code = "EXPORT_TIMEOUT";
        if (rejectFn) rejectFn(err);
      }, stallTimeoutMs);
    };

    const promise = new Promise((resolve, reject) => {
      rejectFn = reject;

      const fail = (err) => {
        if (settled) return;
        settled = true;
        terminateWorker();
        const isCancel = aborted || (err && err.message === "Export cancelled.");
        emitStage({
          stage: isCancel ? "cancelled" : "failed",
          progress: 0,
          label: isCancel ? "Export cancelled." : (err && err.message) || "Export failed.",
        });
        reject(err);
      };

      try {
        worker = options.customExportWorkerFactory
          ? options.customExportWorkerFactory(EXPORT_WORKER_URL)
          : new Worker(EXPORT_WORKER_URL, { type: "module" });
      } catch (err) {
        // If module worker creation itself fails (e.g. legacy browser), fall back strictly if URL available
        if (sourceUrl && !options.disableFallbackOnWorkerError) {
          const fallbackJob = exportViaMediaRecorderFallback(
            sourceUrl,
            requestedFormat,
            options,
            callbacks,
            emitStage
          );
          fallbackJob.promise.then(resolve, reject);
          return;
        }
        fail(new Error(`Could not start export worker: ${(err && err.message) || "unsupported"}`));
        return;
      }

      resetStallWatchdog();

      worker.onerror = (evt) => {
        const msg = (evt && evt.message) || "Export worker encountered a fatal runtime error.";
        const err = new Error(msg);
        err.code = "WORKER_ERROR";
        fail(err);
      };

      worker.onmessageerror = () => {
        const err = new Error("Export worker failed to transfer message data.");
        err.code = "WORKER_MESSAGE_ERROR";
        fail(err);
      };

      worker.onmessage = async (evt) => {
        const msg = evt.data;
        if (!msg || (msg.exportId && msg.exportId !== exportId)) return;

        if (msg.type === "progress") {
          if (settled || aborted) return;
          resetStallWatchdog();
          emitStage({
            stage: msg.stage || "restoring_frames",
            progress: Math.min(0.95, msg.progress || 0),
            label: msg.label || "Processing video...",
            framesProcessed: msg.framesProcessed || 0,
            estimatedTotalFrames: msg.estimatedTotalFrames || 0,
            processedTime: msg.processedTime || 0,
            duration: msg.duration || 0,
            detail: msg.detail || "",
          });
          return;
        }

        if (msg.type === "cancelled") {
          const err = new Error("Export cancelled.");
          err.code = "EXPORT_CANCELLED";
          fail(err);
          return;
        }

        if (msg.type === "exportError") {
          const err = new Error(msg.error || "Video export failed.");
          err.code = msg.code || "EXPORT_FAILED";
          fail(err);
          return;
        }

        if (msg.type === "exportComplete") {
          if (settled || aborted) return;
          clearTimers();
          terminateWorker();

          const blob = new Blob([msg.buffer], { type: msg.mimeType });

          try {
            emitStage({
              stage: "validating_output",
              progress: 0.97,
              label: `Validating ${requestedFormat.toUpperCase()} playback & container...`,
              framesProcessed: msg.framesProcessed || 0,
              estimatedTotalFrames: msg.framesProcessed || 0,
              processedTime: msg.duration || 0,
              duration: msg.duration || 0,
            });

            const validation = await validateExportedVideoBlob(blob, requestedFormat, {
              width: msg.width,
              height: msg.height,
              duration: msg.duration,
              audioPreserved: msg.audioPreserved,
              engine: msg.engine || "webcodecs-mediabunny",
              customPlaybackValidator: options.customPlaybackValidator,
            });

            if (aborted) {
              const err = new Error("Export cancelled.");
              err.code = "EXPORT_CANCELLED";
              fail(err);
              return;
            }

            settled = true;
            emitStage({
              stage: "download_ready",
              progress: 1,
              label: "Validated — download ready",
              framesProcessed: msg.framesProcessed || 0,
              estimatedTotalFrames: msg.framesProcessed || 0,
              processedTime: validation.duration || msg.duration || 0,
              duration: validation.duration || msg.duration || 0,
            });

            resolve({
              blob,
              mimeType: msg.mimeType,
              extension: msg.extension,
              format: requestedFormat,
              container: validation.container,
              videoCodec: msg.videoCodec,
              audioCodec: msg.audioCodec,
              audioPreserved: Boolean(msg.audioPreserved),
              audioCopied: Boolean(msg.audioCopied),
              framesProcessed: msg.framesProcessed || 0,
              restoredFrames: msg.restoredFrames || 0,
              width: validation.width || msg.width,
              height: validation.height || msg.height,
              duration: validation.duration || msg.duration,
              engine: msg.engine || "webcodecs-mediabunny",
              validation,
            });
          } catch (valErr) {
            fail(valErr);
          }
        }
      };

      const masks =
        GLOBAL_SCOPE.WatermarkEngine &&
        typeof GLOBAL_SCOPE.WatermarkEngine.exportMasksForWorker === "function"
          ? GLOBAL_SCOPE.WatermarkEngine.exportMasksForWorker()
          : null;

      emitStage({
        stage: "preparing",
        progress: 0.01,
        label: "Preparing source video...",
        detail: `Starting WebCodecs ${requestedFormat.toUpperCase()} export worker`,
      });

      worker.postMessage({
        type: "startExport",
        exportId,
        file,
        sourceUrl,
        format: requestedFormat,
        options: {
          preset: options.preset || "auto",
          offsetX: Number.isFinite(options.offsetX) ? options.offsetX : 0,
          offsetY: Number.isFinite(options.offsetY) ? options.offsetY : 0,
          scale: Number.isFinite(options.scale) ? options.scale : 1.0,
          alphaGain: Number.isFinite(options.alphaGain) ? options.alphaGain : 1.0,
          watermarkValue: Number.isFinite(options.watermarkValue) ? options.watermarkValue : 255,
          isManualLock: Boolean(options.isManualLock),
        },
        masks,
        lockedRegions: stripRegionsForTransfer(options.lockedRegions),
        manualGeometry: stripGeometryForTransfer(options.lockedGeometry),
        videoBitrate: Number(options.videoBitrate) || 12_000_000,
      });
    });

    return {
      promise,
      abort: () => {
        if (aborted || settled) return;
        aborted = true;
        if (worker) {
          try {
            worker.postMessage({ type: "cancel", exportId });
          } catch {
            // ignore
          }
          // Guarantee worker termination even if currently inside a synchronous frame scan
          abortForceTimer = setTimeout(() => {
            if (!settled) {
              settled = true;
              terminateWorker();
              emitStage({
                stage: "cancelled",
                progress: 0,
                label: "Export cancelled.",
              });
              if (rejectFn) {
                const err = new Error("Export cancelled.");
                err.code = "EXPORT_CANCELLED";
                rejectFn(err);
              }
            }
          }, 250);
        } else if (!settled) {
          settled = true;
          clearTimers();
          if (rejectFn) {
            const err = new Error("Export cancelled.");
            err.code = "EXPORT_CANCELLED";
            rejectFn(err);
          }
        }
      },
    };
  }

  GLOBAL_SCOPE.VideoEngine = {
    supportsMediaRecorder,
    supportsWorkerPreview,
    supportsWebCodecsExport,
    pickSupportedMimeType,
    inspectContainerBytes,
    getExportCapabilities,
    validateExportedVideoBlob,
    createVideoTracker,
    createVideoPreviewScheduler,
    renderCleanVideoFrame,
    exportCleanVideo,
  };
})();
