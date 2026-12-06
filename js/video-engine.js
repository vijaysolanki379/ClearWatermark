/**
 * video-engine.js
 * Client-side video frame reverse-alpha unblending & export engine.
 * Supports WebCodecs feature detection + full-resolution Canvas/MediaRecorder pipeline
 * with live progress callbacks, audio track passthrough, and clean cancellation.
 */
(function () {
  "use strict";

  function supportsWebCodecs() {
    return (
      typeof window.VideoEncoder !== "undefined" &&
      typeof window.VideoDecoder !== "undefined" &&
      typeof window.VideoFrame !== "undefined"
    );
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
   * Render a single frame from sourceVideo onto targetCanvas and unblend watermark ROI.
   */
  function renderCleanVideoFrame(sourceVideo, targetCanvas, options) {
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
    return window.WatermarkEngine.removeWatermarkFromContext(ctx, w, h, options);
  }

  /**
   * Export full video with reverse-alpha watermark removal applied to every frame.
   * Returns an object with { promise, abort }.
   */
  function exportCleanVideo(sourceUrl, options, callbacks = {}) {
    let aborted = false;
    let activeRecorder = null;
    let hiddenVideo = null;
    let rafId = null;
    let audioCtx = null;

    const cleanup = () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (activeRecorder && activeRecorder.state !== "inactive") {
        try {
          activeRecorder.stop();
        } catch {
          // ignore
        }
      }
      if (hiddenVideo) {
        hiddenVideo.pause();
        hiddenVideo.src = "";
        hiddenVideo.load();
      }
      if (audioCtx) {
        audioCtx.close().catch(() => {});
      }
    };

    const promise = new Promise((resolve, reject) => {
      const mimeType = pickSupportedMimeType(options.videoFormat || "webm");
      if (mimeType === null) {
        reject(new Error("This browser does not support client-side video recording."));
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

        const workCanvas = document.createElement("canvas");
        workCanvas.width = w;
        workCanvas.height = h;
        const ctx = workCanvas.getContext("2d", { willReadFrequently: true });

        const fps = 30;
        const stream = workCanvas.captureStream(fps);

        // Attempt lossless audio track passthrough when video has audio
        try {
          const AudioContextClass = window.AudioContext || window.webkitAudioContext;
          if (AudioContextClass) {
            audioCtx = new AudioContextClass();
            const sourceNode = audioCtx.createMediaElementSource(hiddenVideo);
            const destNode = audioCtx.createMediaStreamDestination();
            sourceNode.connect(destNode);
            const audioTracks = destNode.stream.getAudioTracks();
            audioTracks.forEach((track) => stream.addTrack(track));
          } else {
            hiddenVideo.muted = true;
          }
        } catch {
          hiddenVideo.muted = true;
        }

        const bitrate = Number(options.videoBitrate) || 12_000_000;
        const recorderOptions = { videoBitsPerSecond: bitrate };
        if (mimeType) recorderOptions.mimeType = mimeType;

        try {
          activeRecorder = new MediaRecorder(stream, recorderOptions);
        } catch (err) {
          cleanup();
          reject(err);
          return;
        }

        const chunks = [];
        activeRecorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };

        activeRecorder.onstop = () => {
          const wasAborted = aborted;
          const finalMime = activeRecorder.mimeType || mimeType || "video/webm";
          cleanup();
          if (wasAborted) {
            reject(new Error("Export cancelled."));
            return;
          }
          const blob = new Blob(chunks, { type: finalMime });
          const ext = finalMime.includes("mp4") ? "mp4" : "webm";
          resolve({ blob, mimeType: finalMime, extension: ext });
        };

        activeRecorder.onerror = (e) => {
          cleanup();
          reject(e.error || new Error("Video encoding error."));
        };

        let cachedVideoGeo = options.lockedGeometry || null;
        let framesSinceScan = 99;

        const processWorkFrame = () => {
          ctx.drawImage(hiddenVideo, 0, 0, w, h);
          const isAuto = (options.preset || "auto") === "auto";
          // Always allow instant re-detection if a locked watermark just moved/cut;
          // when on clean frames with no lock, throttle full wide scans to every 3rd frame.
          const hasLock = Boolean(cachedVideoGeo);
          const allowRedetect = !options.isManualLock && (hasLock || framesSinceScan >= 3);

          const frameOpts = {
            ...options,
            singlePass: true,
            verifyLocked: isAuto && !options.isManualLock,
            allowRedetect,
          };
          if (cachedVideoGeo && (isAuto || options.isManualLock)) {
            frameOpts.lockedGeometry = cachedVideoGeo;
          }

          const res = window.WatermarkEngine.removeWatermarkFromContext(ctx, w, h, frameOpts);

          if (isAuto && !options.isManualLock) {
            if (res && res.detected && (res.zncc || 0) >= 0.52) {
              cachedVideoGeo = {
                x: res.x,
                y: res.y,
                width: res.width,
                height: res.height,
                baseSize: res.baseSize,
                defaultMargin: res.defaultMargin,
                mask: res.mask,
              };
              framesSinceScan = 0;
            } else if (res && res.lockValid === false && allowRedetect) {
              cachedVideoGeo = null;
              framesSinceScan = 0;
            } else {
              framesSinceScan++;
            }
          }
        };

        const renderStep = () => {
          if (aborted) return;
          if (hiddenVideo.readyState >= 2) {
            processWorkFrame();

            // Keep live preview updated if requested
            if (typeof callbacks.onFrame === "function") {
              callbacks.onFrame(workCanvas);
            }
          }

          const pct = Math.min(99, Math.round((hiddenVideo.currentTime / duration) * 100));
          if (typeof callbacks.onProgress === "function") {
            callbacks.onProgress(pct, hiddenVideo.currentTime, duration);
          }

          if (!hiddenVideo.paused && !hiddenVideo.ended) {
            if (typeof hiddenVideo.requestVideoFrameCallback === "function") {
              hiddenVideo.requestVideoFrameCallback(renderStep);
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
          if (aborted) return;
          if (hiddenVideo.readyState >= 2) {
            processWorkFrame();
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
    supportsWebCodecs,
    pickSupportedMimeType,
    renderCleanVideoFrame,
    exportCleanVideo,
  };
})();
