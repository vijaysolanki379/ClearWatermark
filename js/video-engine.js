/**
 * video-engine.js
 * Client-side video frame reverse-alpha unblending & export engine.
 * Uses HTMLVideoElement + Canvas captureStream + MediaRecorder for 100% browser-local
 * video processing with audio preservation (re-encoded via AudioContext + MediaRecorder),
 * lightweight 16x9 scene-cut detection, and controlled tracking reacquisition.
 */
(function () {
  "use strict";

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
    const periodicFullScanInterval = Number.isFinite(trackerOptions.periodicFullScanInterval)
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
        sigCanvas = document.createElement("canvas");
        sigCanvas.width = SCENE_SIG_W;
        sigCanvas.height = SCENE_SIG_H;
        sigCtx = sigCanvas.getContext("2d", { willReadFrequently: true });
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
        return window.WatermarkEngine.removeWatermarkFromContext(ctx, w, h, {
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
          ...window.WatermarkEngine.resolveGeometry(w, h, options),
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

      const res = window.WatermarkEngine.removeWatermarkFromContext(ctx, w, h, frameOpts);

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
    return window.WatermarkEngine.removeWatermarkFromContext(ctx, w, h, options);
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

  window.VideoEngine = {
    supportsMediaRecorder,
    pickSupportedMimeType,
    createVideoTracker,
    renderCleanVideoFrame,
    exportCleanVideo,
  };
})();
