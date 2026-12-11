/**
 * video-worker.js
 * Dedicated Web Worker for asynchronous, off-main-thread video watermark
 * detection, tracking, opacity estimation, and full-resolution reverse-alpha restoration.
 *
 * Uses reusable OffscreenCanvas + transferable ImageBitmap objects to keep main-thread
 * video decoding, audio playback, and UI interactions completely unblocked.
 */
/* global importScripts, OffscreenCanvas, WatermarkEngine, VideoEngine */
(function () {
  "use strict";

  importScripts("./watermark-engine.js?v=8", "./video-engine.js?v=8");

  let workCanvas = null;
  let workCtx = null;
  let tracker = null;
  let currentWidth = 0;
  let currentHeight = 0;
  let activeSessionId = 0;

  function ensureWorkCanvas(w, h) {
    if (!workCanvas) {
      workCanvas = new OffscreenCanvas(w, h);
      workCtx = workCanvas.getContext("2d", { willReadFrequently: true });
      currentWidth = w;
      currentHeight = h;
    } else if (currentWidth !== w || currentHeight !== h) {
      workCanvas.width = w;
      workCanvas.height = h;
      currentWidth = w;
      currentHeight = h;
    }
    return workCtx;
  }

  function ensureTracker(periodicInterval, searchRadius) {
    if (!tracker) {
      tracker = self.VideoEngine.createVideoTracker({
        periodicFullScanInterval: periodicInterval || 24,
        trackSearchRadius: searchRadius || 10,
      });
    } else if (Number.isFinite(periodicInterval) && typeof tracker.setPeriodicFullScanInterval === "function") {
      tracker.setPeriodicFullScanInterval(periodicInterval);
    }
    return tracker;
  }

  function closeFrameSource(src) {
    if (src && typeof src.close === "function") {
      try {
        src.close();
      } catch {
        // already closed
      }
    }
  }

  function stripRegions(regions) {
    if (!Array.isArray(regions)) return [];
    return regions.map((r) => ({
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      baseSize: r.baseSize || r.width,
      defaultMargin: r.defaultMargin || 0,
      detectedAlpha: r.detectedAlpha || 0,
      detected: Boolean(r.detected),
      restored: Boolean(r.restored),
      confidence: r.confidence || 0,
      confidenceLevel: r.confidenceLevel || "insufficient",
      alphaSource: r.alphaSource || "unreliable",
      status: r.status || "no_watermark",
      zncc: r.zncc || 0,
    }));
  }

  function hydrateManualGeometry(raw) {
    if (!raw) return null;
    const size = Math.max(10, Math.round(raw.width || raw.baseSize || 48));
    return {
      x: raw.x,
      y: raw.y,
      width: size,
      height: size,
      baseSize: size,
      defaultMargin: raw.defaultMargin || 0,
      mask: self.WatermarkEngine.getResizedSquareMask(size),
    };
  }

  function releaseWorkerResources() {
    if (tracker) {
      tracker.release();
      tracker = null;
    }
    if (workCanvas) {
      workCanvas.width = 0;
      workCanvas.height = 0;
      workCanvas = null;
      workCtx = null;
    }
    currentWidth = 0;
    currentHeight = 0;
    if (self.WatermarkEngine && typeof self.WatermarkEngine.releaseBuffers === "function") {
      self.WatermarkEngine.releaseBuffers();
    }
  }

  self.onmessage = function (evt) {
    const msg = evt.data;
    if (!msg || !msg.type) return;

    if (msg.type === "init") {
      try {
        if (msg.masks) {
          self.WatermarkEngine.setPreloadedMasks(msg.masks);
        }
        if (msg.config) {
          self.WatermarkEngine.configure(msg.config);
        }
        self.postMessage({ type: "ready" });
      } catch (err) {
        self.postMessage({ type: "error", error: err && err.message ? err.message : "Worker init failed" });
      }
      return;
    }

    if (msg.type === "syncMasks") {
      if (msg.masks) {
        self.WatermarkEngine.setPreloadedMasks(msg.masks);
      }
      if (tracker) tracker.reset();
      return;
    }

    if (msg.type === "reset") {
      if (Number.isFinite(msg.sessionId)) {
        activeSessionId = Math.max(activeSessionId, msg.sessionId);
      }
      if (tracker) tracker.reset();
      return;
    }

    if (msg.type === "release") {
      if (Number.isFinite(msg.sessionId)) {
        activeSessionId = Math.max(activeSessionId, msg.sessionId);
      }
      releaseWorkerResources();
      return;
    }

    if (msg.type === "processFrame") {
      const { sessionId, seq, timestamp, width, height, bitmap, options, forceRedetect, periodicInterval } = msg;

      // Immediately discard obsolete session frames without wasting CPU,
      // and notify scheduler so inFlight state never wedges.
      if (sessionId < activeSessionId) {
        closeFrameSource(bitmap);
        self.postMessage({ type: "frameDiscarded", sessionId, seq });
        return;
      }
      activeSessionId = sessionId;

      const t0 = performance.now();
      let res = null;
      let cleanBitmap = null;

      try {
        if (!bitmap || !width || !height) {
          throw new Error("Invalid frame payload");
        }

        const ctx = ensureWorkCanvas(width, height);
        ctx.drawImage(bitmap, 0, 0, width, height);
      } catch (err) {
        self.postMessage({
          type: "frameError",
          sessionId,
          seq,
          error: err && err.message ? err.message : "Failed to copy frame onto OffscreenCanvas",
        });
        return;
      } finally {
        // Always release input ImageBitmap / VideoFrame immediately after copying
        closeFrameSource(bitmap);
      }

      try {
        const tr = ensureTracker(periodicInterval, 10);
        const frameOpts = { ...(options || {}) };
        if (frameOpts.manualGeometry) {
          frameOpts.lockedGeometry = hydrateManualGeometry(frameOpts.manualGeometry);
          frameOpts.isManualLock = true;
          delete frameOpts.manualGeometry;
        }

        res = tr.processFrame(workCtx, width, height, frameOpts, Boolean(forceRedetect));

        // Transfer full-resolution restored frame zero-copy back to main thread only when pixels changed
        if (res && res.restored && typeof workCanvas.transferToImageBitmap === "function") {
          cleanBitmap = workCanvas.transferToImageBitmap();
        }
      } catch (err) {
        if (cleanBitmap && typeof cleanBitmap.close === "function") cleanBitmap.close();
        self.postMessage({
          type: "frameError",
          sessionId,
          seq,
          error: err && err.message ? err.message : "Frame processing failed",
        });
        return;
      }

      const workerMs = performance.now() - t0;
      const regions = stripRegions(res && res.regions);
      const payload = {
        type: "frameResult",
        sessionId,
        seq,
        timestamp,
        width,
        height,
        workerMs,
        restored: Boolean(res && res.restored),
        detected: Boolean(res && res.detected),
        status: (res && res.status) || "no_watermark",
        confidence: (res && res.confidence) || 0,
        confidenceLevel: (res && res.confidenceLevel) || "insufficient",
        alphaSource: (res && res.alphaSource) || "unreliable",
        detectedAlpha: (res && res.detectedAlpha) || 0,
        x: (res && res.x) || 0,
        y: (res && res.y) || 0,
        regionWidth: (res && res.width) || 0,
        regionHeight: (res && res.height) || 0,
        sceneCut: Boolean(res && res.sceneCut),
        fullFrameScan: Boolean(res && res.fullFrameScan),
        regions,
        bitmap: cleanBitmap,
      };

      if (cleanBitmap) {
        self.postMessage(payload, [cleanBitmap]);
      } else {
        self.postMessage(payload);
      }
    }
  };
})();
