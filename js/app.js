/**
 * app.js
 * 2-Step Client-Side Watermark Remover UI Controller
 * Wires drag-and-drop upload, live reverse-alpha preview, before/after split compare,
 * collapsible alignment drawer, video playback/export, and window.QuotaGate gating.
 */
(function () {
  "use strict";

  const DEMO_IMAGE_PATH = "./src/assets/images/demo_architecture_scene_1796571547666.jpg";

  const state = {
    mediaType: null, // "image" | "video"
    fileName: "",
    sourceImage: null, // HTMLCanvasElement holding original image pixels
    sourceVideoFile: null,
    sourceVideoUrl: null,
    exportCapabilities: null,
    capabilityProbeSeq: 0,
    width: 0,
    height: 0,
    viewMode: "split", // "split" | "clean" | "original"
    splitPos: 50, // 0..100
    cornerZoom: false,
    drawerOpen: false,
    showReticle: false,
    reticleTimer: null,
    videoRafId: null,
    videoVfcHandle: null,
    videoUiRafId: null,
    activeVideoExport: null,
    videoPreview: null,
    lastVideoTime: -1,
    lastPreviewRestored: false,
    previewHasPainted: false,
    imageDetectedRegions: null,
    imageCacheKey: "",
    imageRenderDirty: true,
    manualPickedGeo: null,
    pickMode: false,
    options: {
      preset: "auto",
      offsetX: 0,
      offsetY: 0,
      scale: 1.0,
      alphaGain: 1.0,
      watermarkValue: 255,
    },
  };

  // DOM References
  const el = {
    uploadView: document.getElementById("upload-view"),
    editorView: document.getElementById("editor-view"),
    dropZone: document.getElementById("drop-zone"),
    fileInput: document.getElementById("file-input"),
    selectFileBtn: document.getElementById("select-file-btn"),
    loadDemoBtn: document.getElementById("load-demo-btn"),
    uploadError: document.getElementById("upload-error"),

    brandHomeLink: document.getElementById("brand-home-link"),
    backToUploadBtn: document.getElementById("back-to-upload-btn"),
    fileNameDisplay: document.getElementById("file-name-display"),
    fileDimensionsDisplay: document.getElementById("file-dimensions-display"),
    maskStatusDisplay: document.getElementById("mask-status-display"),

    modeButtons: document.querySelectorAll("[data-view-mode]"),
    cornerLoupeBtn: document.getElementById("corner-loupe-btn"),
    pickWatermarkBtn: document.getElementById("pick-watermark-btn"),

    canvasFrame: document.getElementById("canvas-frame"),
    previewCanvas: document.getElementById("preview-canvas"),
    originalCanvas: document.getElementById("original-canvas"),
    beforeLayer: document.getElementById("before-layer"),
    splitDivider: document.getElementById("split-divider"),
    labelBefore: document.getElementById("label-before"),
    labelAfter: document.getElementById("label-after"),
    roiReticle: document.getElementById("roi-reticle"),

    sourceVideo: document.getElementById("source-video"),
    videoControlsBar: document.getElementById("video-controls-bar"),
    videoPlayBtn: document.getElementById("video-play-btn"),
    iconPlay: document.getElementById("icon-play"),
    iconPause: document.getElementById("icon-pause"),
    videoScrubber: document.getElementById("video-scrubber"),
    videoTimeDisplay: document.getElementById("video-time-display"),
    videoMuteBtn: document.getElementById("video-mute-btn"),
    muteWaves: document.getElementById("mute-waves"),

    alignmentDrawerToggle: document.getElementById("alignment-drawer-toggle"),
    alignmentDrawer: document.getElementById("alignment-drawer"),
    exportFormatSelect: document.getElementById("export-format-select"),
    downloadImageBtn: document.getElementById("download-image-btn"),
    exportVideoBtn: document.getElementById("export-video-btn"),

    videoProgressPanel: document.getElementById("video-progress-panel"),
    videoProgressLabel: document.getElementById("video-progress-label"),
    videoProgressPct: document.getElementById("video-progress-pct"),
    videoProgressFill: document.getElementById("video-progress-fill"),
    videoEngineHint: document.getElementById("video-engine-hint"),
    cancelVideoExportBtn: document.getElementById("cancel-video-export-btn"),

    presetButtons: document.querySelectorAll("[data-mask-preset]"),
    presetCustomBtn: document.getElementById("preset-custom-btn"),
    customMaskInput: document.getElementById("custom-mask-input"),
    resetAlignmentBtn: document.getElementById("reset-alignment-btn"),

    offsetX: document.getElementById("offset-x"),
    offsetXVal: document.getElementById("offset-x-val"),
    offsetY: document.getElementById("offset-y"),
    offsetYVal: document.getElementById("offset-y-val"),
    maskScale: document.getElementById("mask-scale"),
    maskScaleVal: document.getElementById("mask-scale-val"),
    alphaGain: document.getElementById("alpha-gain"),
    alphaGainVal: document.getElementById("alpha-gain-val"),
    watermarkWhite: document.getElementById("watermark-white"),
    watermarkWhiteVal: document.getElementById("watermark-white-val"),

    navLicenseBtn: document.getElementById("nav-license-btn"),
    licenseModal: document.getElementById("license-modal"),
    closeLicenseModal: document.getElementById("close-license-modal"),
    toastRegion: document.getElementById("toast-region"),
  };

  function showToast(message) {
    const node = document.createElement("div");
    node.className = "toast-msg";
    node.textContent = message;
    el.toastRegion.appendChild(node);
    setTimeout(() => {
      node.remove();
    }, 3200);
  }

  function showUploadError(message) {
    if (!message) {
      el.uploadError.hidden = true;
      el.uploadError.textContent = "";
      return;
    }
    el.uploadError.textContent = message;
    el.uploadError.hidden = false;
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  function stripExtension(name) {
    return name.replace(/\.[^.]+$/, "") || "clearwatermark-export";
  }

  function formatDetectionStatus(geo, isVideo = false) {
    if (!geo) return isVideo ? "Clean frame" : "No watermark detected";
    const restoredRegions = Array.isArray(geo.regions)
      ? geo.regions.filter((r) => r && r.restored)
      : geo.restored
        ? [geo]
        : [];

    if (geo.status === "preview_degraded") {
      return "Live preview paused (export cleans all frames)";
    }
    if (geo.status === "skipped_low_confidence" && restoredRegions.length === 0) {
      return "Restoration skipped (low confidence)";
    }
    if (!geo.detected || restoredRegions.length === 0) {
      return isVideo ? "Clean frame" : "No watermark detected";
    }

    if (restoredRegions.length > 1) {
      const highCount = restoredRegions.filter((r) => r.status === "high_confidence_restored").length;
      const tier = highCount === restoredRegions.length ? "High-confidence" : "Validated";
      return `${restoredRegions.length} watermarks restored · ${tier}`;
    }

    const r = restoredRegions[0];
    const alphaPct = Math.round((r.detectedAlpha || 0) * 100);
    const dimLabel = `${r.width}×${r.height}`;

    if (r.status === "high_confidence_restored") {
      return `High-confidence · ${dimLabel} · ${alphaPct}% alpha`;
    }
    if (r.status === "low_confidence_restored" || r.alphaSource === "fallback") {
      return `Low-confidence · ${dimLabel} · est. ${alphaPct}%`;
    }
    return `Watermark detected · ${dimLabel} · ${alphaPct}% alpha`;
  }

  function formatCodecBadge(codec) {
    const map = {
      avc: "H.264",
      hevc: "H.265",
      vp9: "VP9",
      vp8: "VP8",
      av1: "AV1",
    };
    return map[codec] || (codec ? String(codec).toUpperCase() : "");
  }

  function populateFormatSelect(mediaType, caps = null) {
    const prevValue = el.exportFormatSelect.value;
    el.exportFormatSelect.innerHTML = "";
    if (mediaType === "video") {
      const mp4Cap = caps && caps.mp4 ? caps.mp4 : null;
      const webmCap = caps && caps.webm ? caps.webm : null;

      const mp4Label = !mp4Cap
        ? "MP4 (Checking support...)"
        : mp4Cap.supported
          ? mp4Cap.engine === "webcodecs-mediabunny"
            ? `MP4 (${formatCodecBadge(mp4Cap.videoCodec)} · WebCodecs)`
            : "MP4 (MediaRecorder Fallback)"
          : "MP4 (Unsupported — use WebM)";

      const webmLabel = !webmCap
        ? "WebM (Checking support...)"
        : webmCap.supported
          ? webmCap.engine === "webcodecs-mediabunny"
            ? `WebM (${formatCodecBadge(webmCap.videoCodec)} · WebCodecs)`
            : "WebM (MediaRecorder Fallback)"
          : "WebM (Unsupported)";

      const formats = [
        { value: "mp4", label: mp4Label },
        { value: "webm", label: webmLabel },
      ];
      formats.forEach((f) => {
        const opt = document.createElement("option");
        opt.value = f.value;
        opt.textContent = f.label;
        el.exportFormatSelect.appendChild(opt);
      });

      if (caps) {
        if (prevValue === "mp4" && mp4Cap && mp4Cap.supported) {
          el.exportFormatSelect.value = "mp4";
        } else if (prevValue === "webm" && webmCap && webmCap.supported) {
          el.exportFormatSelect.value = "webm";
        } else if (mp4Cap && mp4Cap.supported) {
          el.exportFormatSelect.value = "mp4";
        } else if (webmCap && webmCap.supported) {
          el.exportFormatSelect.value = "webm";
        }
      }
    } else {
      const formats = [
        { value: "image/png", label: "PNG (Lossless)" },
        { value: "image/jpeg", label: "JPG (95%)" },
        { value: "image/webp", label: "WebP (95%)" },
      ];
      formats.forEach((f) => {
        const opt = document.createElement("option");
        opt.value = f.value;
        opt.textContent = f.label;
        el.exportFormatSelect.appendChild(opt);
      });
    }
  }

  function switchToEditor(mediaType, fileName, width, height) {
    state.mediaType = mediaType;
    state.fileName = fileName;
    state.width = width;
    state.height = height;

    el.fileNameDisplay.textContent = fileName;
    el.fileDimensionsDisplay.textContent = `${width} × ${height}`;

    populateFormatSelect(mediaType);

    el.downloadImageBtn.hidden = mediaType !== "image";
    el.exportVideoBtn.hidden = mediaType !== "video";
    el.videoControlsBar.hidden = mediaType !== "video";
    el.videoProgressPanel.hidden = true;

    el.uploadView.hidden = true;
    el.editorView.hidden = false;
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function releaseSourceImageBuffer() {
    if (state.sourceImage) {
      state.sourceImage.width = 0;
      state.sourceImage.height = 0;
      state.sourceImage = null;
    }
    state.imageDetectedRegions = null;
    state.imageCacheKey = "";
    state.imageRenderDirty = true;
  }

  function stopVideoPlaybackLoops() {
    if (state.videoRafId) {
      cancelAnimationFrame(state.videoRafId);
      state.videoRafId = null;
    }
    if (state.videoUiRafId) {
      cancelAnimationFrame(state.videoUiRafId);
      state.videoUiRafId = null;
    }
    if (
      state.videoVfcHandle !== null &&
      el.sourceVideo &&
      typeof el.sourceVideo.cancelVideoFrameCallback === "function"
    ) {
      try {
        el.sourceVideo.cancelVideoFrameCallback(state.videoVfcHandle);
      } catch {
        // ignore
      }
      state.videoVfcHandle = null;
    }
  }

  function resetToUploadView() {
    if (state.activeVideoExport) {
      state.activeVideoExport.abort();
      state.activeVideoExport = null;
    }
    stopVideoPlaybackLoops();
    if (state.videoPreview) {
      state.videoPreview.dispose();
      state.videoPreview = null;
    }
    if (state.sourceVideoUrl) {
      el.sourceVideo.onloadedmetadata = null;
      el.sourceVideo.onseeked = null;
      el.sourceVideo.onpause = null;
      el.sourceVideo.onended = null;
      el.sourceVideo.onerror = null;
      el.sourceVideo.pause();
      el.sourceVideo.removeAttribute("src");
      el.sourceVideo.load();
      URL.revokeObjectURL(state.sourceVideoUrl);
      state.sourceVideoUrl = null;
    }
    state.sourceVideoFile = null;
    state.exportCapabilities = null;
    state.capabilityProbeSeq++;

    releaseSourceImageBuffer();
    el.originalCanvas.width = 0;
    el.originalCanvas.height = 0;
    el.previewCanvas.width = 0;
    el.previewCanvas.height = 0;
    if (window.WatermarkEngine && typeof window.WatermarkEngine.releaseBuffers === "function") {
      window.WatermarkEngine.releaseBuffers();
    }

    state.mediaType = null;
    state.lastVideoTime = -1;
    state.lastPreviewRestored = false;
    state.previewHasPainted = false;
    state.manualPickedGeo = null;
    state.pickMode = false;
    state.cornerZoom = false;
    el.cornerLoupeBtn.setAttribute("aria-pressed", "false");
    el.pickWatermarkBtn.setAttribute("aria-pressed", "false");
    el.canvasFrame.classList.remove("is-corner-zoom", "is-pick-mode");
    el.fileInput.value = "";

    el.editorView.hidden = true;
    el.uploadView.hidden = false;
    showUploadError("");
  }

  function updateReticle(geo) {
    if (!state.showReticle || !geo || !state.width || !state.height) {
      el.roiReticle.hidden = true;
      return;
    }
    const leftPct = (geo.x / state.width) * 100;
    const topPct = (geo.y / state.height) * 100;
    const widthPct = (geo.width / state.width) * 100;
    const heightPct = (geo.height / state.height) * 100;

    el.roiReticle.style.left = `${leftPct}%`;
    el.roiReticle.style.top = `${topPct}%`;
    el.roiReticle.style.width = `${widthPct}%`;
    el.roiReticle.style.height = `${heightPct}%`;
    el.roiReticle.hidden = false;
  }

  function flashReticleBriefly() {
    state.showReticle = true;
    clearTimeout(state.reticleTimer);
    state.reticleTimer = setTimeout(() => {
      state.showReticle = false;
      el.roiReticle.hidden = true;
    }, 1100);
  }

  function buildImageDetectionKey() {
    const customVer = window.WatermarkEngine.getCustomMaskVersion
      ? window.WatermarkEngine.getCustomMaskVersion()
      : 0;
    return `${state.fileName}_${state.width}x${state.height}_${state.options.preset}_cv${customVer}`;
  }

  function renderCurrentImage(forceRedetect = false) {
    if (state.mediaType !== "image" || !state.sourceImage) return;
    const w = state.width;
    const h = state.height;

    const dimsChanged =
      el.originalCanvas.width !== w ||
      el.originalCanvas.height !== h ||
      el.previewCanvas.width !== w ||
      el.previewCanvas.height !== h;

    if (dimsChanged) {
      el.originalCanvas.width = w;
      el.originalCanvas.height = h;
      el.previewCanvas.width = w;
      el.previewCanvas.height = h;
      const origCtx = el.originalCanvas.getContext("2d");
      origCtx.drawImage(state.sourceImage, 0, 0);
    }

    const prevCtx = el.previewCanvas.getContext("2d", { willReadFrequently: true });
    prevCtx.drawImage(state.sourceImage, 0, 0);

    const cacheKey = buildImageDetectionKey();
    if (forceRedetect || cacheKey !== state.imageCacheKey) {
      state.imageDetectedRegions = null;
      state.imageCacheKey = cacheKey;
    }

    const imgOpts = { ...state.options };
    if (state.manualPickedGeo) {
      imgOpts.lockedGeometry = state.manualPickedGeo;
      imgOpts.isManualLock = true;
    } else if (
      state.options.preset === "auto" &&
      Array.isArray(state.imageDetectedRegions) &&
      state.imageDetectedRegions.length > 0
    ) {
      // Reuse auto-detected full-frame coordinates when adjusting sliders to avoid redundant scans
      imgOpts.lockedRegions = state.imageDetectedRegions;
      imgOpts.verifyLocked = false;
    }

    const geo = window.WatermarkEngine.removeWatermarkFromContext(prevCtx, w, h, imgOpts);

    if (
      state.options.preset === "auto" &&
      !state.manualPickedGeo &&
      !state.imageDetectedRegions &&
      geo &&
      Array.isArray(geo.regions) &&
      geo.regions.length > 0
    ) {
      state.imageDetectedRegions = geo.regions.map((r) => ({
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        baseSize: r.baseSize,
        defaultMargin: r.defaultMargin || 0,
        mask: r.mask,
      }));
    }

    state.imageRenderDirty = false;
    el.maskStatusDisplay.textContent = formatDetectionStatus(geo, false);

    if (geo && geo.detected) {
      const ox = ((geo.x + geo.width / 2) / w) * 100;
      const oy = ((geo.y + geo.height / 2) / h) * 100;
      el.canvasFrame.style.transformOrigin = `${ox.toFixed(1)}% ${oy.toFixed(1)}%`;
    } else {
      el.canvasFrame.style.transformOrigin = "50% 50%";
    }
    updateReticle(geo);
  }

  function blitVideoToCanvas(canvas, w, h) {
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    ctx.drawImage(el.sourceVideo, 0, 0, w, h);
  }

  function handleVideoPreviewResult(res) {
    if (state.mediaType !== "video" || !res) return;
    const w = res.frameWidth || el.sourceVideo.videoWidth;
    const h = res.frameHeight || el.sourceVideo.videoHeight;
    if (!w || !h) return;

    if (el.previewCanvas.width !== w || el.previewCanvas.height !== h) {
      el.previewCanvas.width = w;
      el.previewCanvas.height = h;
    }

    const prevCtx = el.previewCanvas.getContext("2d");
    state.lastPreviewRestored = Boolean(res.restored);

    if (res.restored && res.bitmap) {
      prevCtx.drawImage(res.bitmap, 0, 0, w, h);
    } else if (res.restored && res.fallbackCanvas) {
      prevCtx.drawImage(res.fallbackCanvas, 0, 0, w, h);
    } else if (el.sourceVideo.readyState >= 2) {
      prevCtx.drawImage(el.sourceVideo, 0, 0, w, h);
    }

    state.previewHasPainted = true;
    el.maskStatusDisplay.textContent = formatDetectionStatus(res, true);

    if (res.detected && res.width > 0 && res.height > 0) {
      const ox = ((res.x + res.width / 2) / w) * 100;
      const oy = ((res.y + res.height / 2) / h) * 100;
      el.canvasFrame.style.transformOrigin = `${ox.toFixed(1)}% ${oy.toFixed(1)}%`;
    } else {
      el.canvasFrame.style.transformOrigin = "50% 50%";
    }
    updateReticle(res.detected ? res : null);
  }

  function ensureVideoPreviewScheduler() {
    if (!state.videoPreview) {
      state.videoPreview = window.VideoEngine.createVideoPreviewScheduler({
        onResult: handleVideoPreviewResult,
        onStatusChange: (statusInfo) => {
          if (state.mediaType !== "video" || !statusInfo) return;
          if (statusInfo.mode === "recovering") {
            el.maskStatusDisplay.textContent = "Recovering preview worker...";
          } else if (statusInfo.mode === "fallback") {
            el.maskStatusDisplay.textContent = "Live preview paused (export cleans all frames)";
            if (statusInfo.reason) {
              showToast(statusInfo.reason);
            }
          }
        },
      });
    }
    return state.videoPreview;
  }

  /**
   * Lightweight, non-blocking main-thread video frame presentation + async worker dispatch.
   * Never performs synchronous detection or getImageData() on the main thread during playback.
   */
  function renderCurrentVideoFrame(forceRedetect = false, presentedMediaTime = null) {
    if (state.mediaType !== "video" || el.sourceVideo.readyState < 2) return;
    const w = el.sourceVideo.videoWidth;
    const h = el.sourceVideo.videoHeight;
    if (!w || !h) return;

    const curTime = Number.isFinite(presentedMediaTime)
      ? presentedMediaTime
      : el.sourceVideo.currentTime;
    if (!forceRedetect && Math.abs(curTime - state.lastVideoTime) < 0.0005) {
      return;
    }
    state.lastVideoTime = curTime;

    // 1. Lightweight GPU blit for Original comparison layer (skipped when in Clean-only view)
    if (state.viewMode !== "clean") {
      blitVideoToCanvas(el.originalCanvas, w, h);
    }

    // 2. Keep preview canvas immediately populated on initial paint or clean (watermark-free) segments
    if (!state.previewHasPainted || !state.lastPreviewRestored) {
      blitVideoToCanvas(el.previewCanvas, w, h);
      state.previewHasPainted = true;
    }

    // 3. Submit newest frame asynchronously to latest-frame-only Web Worker (zero main-thread blocking)
    const scheduler = ensureVideoPreviewScheduler();
    scheduler.submitFrame(
      el.sourceVideo,
      state.options,
      state.manualPickedGeo,
      forceRedetect,
      curTime
    );
  }

  function renderActiveMedia(forceRedetect = false) {
    if (state.mediaType === "image") {
      state.imageRenderDirty = true;
      renderCurrentImage(forceRedetect);
    } else if (state.mediaType === "video") {
      state.lastVideoTime = -1;
      if (state.videoPreview) {
        state.videoPreview.invalidate(Boolean(forceRedetect));
      }
      renderCurrentVideoFrame(forceRedetect);
    }
  }

  function syncComparisonUI() {
    const mode = state.viewMode;
    el.modeButtons.forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.viewMode === mode);
    });

    if (mode !== "clean" && state.mediaType === "video" && el.sourceVideo.readyState >= 2) {
      const vw = el.sourceVideo.videoWidth;
      const vh = el.sourceVideo.videoHeight;
      if (vw && vh) blitVideoToCanvas(el.originalCanvas, vw, vh);
    }

    if (mode === "split") {
      el.beforeLayer.hidden = false;
      el.splitDivider.hidden = false;
      el.labelBefore.hidden = false;
      el.labelAfter.hidden = false;
      const rightClip = 100 - state.splitPos;
      el.beforeLayer.style.clipPath = `inset(0 ${rightClip}% 0 0)`;
      el.splitDivider.style.left = `${state.splitPos}%`;
      el.splitDivider.setAttribute("aria-valuenow", String(Math.round(state.splitPos)));
    } else if (mode === "original") {
      el.beforeLayer.hidden = false;
      el.beforeLayer.style.clipPath = "inset(0 0% 0 0)";
      el.splitDivider.hidden = true;
      el.labelBefore.hidden = false;
      el.labelAfter.hidden = true;
    } else {
      el.beforeLayer.hidden = true;
      el.splitDivider.hidden = true;
      el.labelBefore.hidden = true;
      el.labelAfter.hidden = false;
    }
  }

  async function loadImageFromElement(img, fileName, applyDemoWatermark = false) {
    await window.WatermarkEngine.preloadMasks();
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;

    releaseSourceImageBuffer();

    const offscreen = document.createElement("canvas");
    offscreen.width = w;
    offscreen.height = h;
    const ctx = offscreen.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);

    if (applyDemoWatermark) {
      window.WatermarkEngine.applyDemoWatermarkToContext(ctx, w, h, { preset: "auto" });
    }

    state.sourceImage = offscreen;
    resetAlignmentOptions(false);
    switchToEditor("image", fileName, w, h);
    state.viewMode = "split";
    state.splitPos = applyDemoWatermark ? 82 : 50;
    // Ensure originalCanvas draws the newly loaded image even if dimensions match the previous file
    el.originalCanvas.width = w;
    el.originalCanvas.height = h;
    el.originalCanvas.getContext("2d").drawImage(offscreen, 0, 0);
    renderCurrentImage(true);
    syncComparisonUI();
  }

  async function handleImageFile(file) {
    showUploadError("");
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = async () => {
      try {
        await loadImageFromElement(img, file.name, false);
      } catch (err) {
        showUploadError(err.message || "Failed to process image.");
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      showUploadError("Could not read this image file. Try PNG, JPG, or WebP.");
    };
    img.src = url;
  }

  async function handleVideoFile(file) {
    showUploadError("");
    await window.WatermarkEngine.preloadMasks();

    stopVideoPlaybackLoops();
    if (state.videoPreview) {
      state.videoPreview.dispose();
      state.videoPreview = null;
    }
    if (state.sourceVideoUrl) {
      URL.revokeObjectURL(state.sourceVideoUrl);
    }
    const url = URL.createObjectURL(file);
    state.sourceVideoFile = file;
    state.sourceVideoUrl = url;
    state.exportCapabilities = null;
    const probeSeq = ++state.capabilityProbeSeq;
    state.lastVideoTime = -1;
    state.lastPreviewRestored = false;
    state.previewHasPainted = false;

    el.sourceVideo.src = url;
    el.sourceVideo.muted = false;
    el.sourceVideo.load();

    el.sourceVideo.onloadedmetadata = () => {
      const w = el.sourceVideo.videoWidth;
      const h = el.sourceVideo.videoHeight;
      if (!w || !h) {
        showUploadError("Could not read video dimensions.");
        return;
      }
      ensureVideoPreviewScheduler();
      resetAlignmentOptions(false);
      switchToEditor("video", file.name, w, h);
      state.viewMode = "split";
      state.splitPos = 50;
      syncComparisonUI();
      el.videoTimeDisplay.textContent = `00:00 / ${formatTime(el.sourceVideo.duration)}`;
      el.videoScrubber.value = "0";
      el.sourceVideo.currentTime = Math.min(0.05, el.sourceVideo.duration || 0);

      if (typeof window.VideoEngine.getExportCapabilities === "function") {
        window.VideoEngine.getExportCapabilities(w, h, 12_000_000)
          .then((caps) => {
            if (probeSeq !== state.capabilityProbeSeq || state.mediaType !== "video") return;
            state.exportCapabilities = caps;
            populateFormatSelect("video", caps);
          })
          .catch(() => {});
      }
    };

    el.sourceVideo.onseeked = () => {
      state.lastVideoTime = -1;
      if (state.videoPreview) {
        state.videoPreview.invalidate(true);
      }
      renderCurrentVideoFrame(true);
    };

    el.sourceVideo.onpause = () => {
      stopVideoPlaybackLoops();
      syncVideoPlayIcon();
      if (state.mediaType === "video" && el.sourceVideo.readyState >= 2) {
        state.lastVideoTime = -1;
        if (state.videoPreview) {
          state.videoPreview.invalidate(false);
        }
        renderCurrentVideoFrame(false);
      }
    };

    el.sourceVideo.onended = () => {
      stopVideoPlaybackLoops();
      syncVideoPlayIcon();
    };

    el.sourceVideo.onerror = () => {
      showUploadError("This video codec is not supported by your browser. Try MP4 (H.264) or WebM.");
    };
  }

  function handleIncomingFile(file) {
    if (!file) return;
    if (file.type.startsWith("image/")) {
      handleImageFile(file);
    } else if (file.type.startsWith("video/")) {
      handleVideoFile(file);
    } else {
      showUploadError("Unsupported file format. Please choose a PNG, JPG, WebP, MP4, or WebM file.");
    }
  }

  function loadDemoImage() {
    showUploadError("");
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      loadImageFromElement(img, "coastal_pavilion_demo.png", true);
    };
    img.onerror = () => {
      const fallback = document.createElement("canvas");
      fallback.width = 1600;
      fallback.height = 900;
      const ctx = fallback.getContext("2d");
      const grad = ctx.createLinearGradient(0, 0, 1600, 900);
      grad.addColorStop(0, "#0f172a");
      grad.addColorStop(0.55, "#1e293b");
      grad.addColorStop(1, "#0b1120");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 1600, 900);
      loadImageFromElement(fallback, "studio_gradient_demo.png", true);
    };
    img.src = DEMO_IMAGE_PATH;
  }

  function resetAlignmentOptions(rerender = true) {
    if (state.videoPreview) {
      state.videoPreview.reset();
    }
    state.imageDetectedRegions = null;
    state.manualPickedGeo = null;
    state.options = {
      preset: "auto",
      offsetX: 0,
      offsetY: 0,
      scale: 1.0,
      alphaGain: 1.0,
      watermarkValue: 255,
    };

    el.offsetX.value = "0";
    el.offsetXVal.textContent = "0 px";
    el.offsetY.value = "0";
    el.offsetYVal.textContent = "0 px";
    el.maskScale.value = "100";
    el.maskScaleVal.textContent = "100%";
    el.alphaGain.value = "1.00";
    el.alphaGainVal.textContent = "1.00×";
    el.watermarkWhite.value = "255";
    el.watermarkWhiteVal.textContent = "255";

    el.presetButtons.forEach((b) => {
      b.classList.toggle("is-active", b.dataset.maskPreset === "auto");
    });

    if (rerender) {
      renderActiveMedia(true);
    }
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  // --------------------------------------------------------------------------
  // Image Download Click Handler (QuotaGate protected)
  // --------------------------------------------------------------------------
  function handleImageDownload() {
    if (!window.QuotaGate.canExportAndConsume()) return;

    if (state.mediaType !== "image" || !state.sourceImage) return;
    if (state.imageRenderDirty) {
      renderCurrentImage(false);
    }

    const mime = el.exportFormatSelect.value || "image/png";
    const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
    const quality = mime === "image/png" ? undefined : 0.95;
    const baseName = stripExtension(state.fileName);

    el.previewCanvas.toBlob(
      (blob) => {
        if (!blob) {
          showToast("Could not generate export image.");
          return;
        }
        triggerBlobDownload(blob, `${baseName}_clean.${ext}`);
        showToast(`Saved ${baseName}_clean.${ext}`);
      },
      mime,
      quality
    );
  }

  // --------------------------------------------------------------------------
  // Video Export Click Handler (QuotaGate protected, strict MP4/WebM + validation)
  // --------------------------------------------------------------------------
  async function handleVideoExport() {
    if (state.mediaType !== "video" || (!state.sourceVideoFile && !state.sourceVideoUrl)) return;
    if (state.activeVideoExport) return;

    const format = el.exportFormatSelect.value === "mp4" ? "mp4" : "webm";

    // Probe & verify real browser support BEFORE consuming quota or starting export
    let caps = state.exportCapabilities;
    if (!caps && typeof window.VideoEngine.getExportCapabilities === "function") {
      el.exportVideoBtn.disabled = true;
      try {
        caps = await window.VideoEngine.getExportCapabilities(state.width, state.height, 12_000_000);
        if (state.mediaType === "video") {
          state.exportCapabilities = caps;
          populateFormatSelect("video", caps);
          el.exportFormatSelect.value = format;
        }
      } catch {
        caps = null;
      } finally {
        el.exportVideoBtn.disabled = false;
      }
    }

    const formatCap = caps ? caps[format] : null;
    if (formatCap && !formatCap.supported) {
      if (format === "mp4" && caps && caps.webm && caps.webm.supported) {
        showToast("MP4 export is not supported in this browser. Switch format to WebM to export.");
      } else {
        showToast(formatCap.reason || `${format.toUpperCase()} export is not supported in this browser.`);
      }
      el.exportFormatSelect.focus();
      return;
    }

    if (!window.QuotaGate.canExportAndConsume()) return;

    el.sourceVideo.pause();
    syncVideoPlayIcon();

    const baseName = stripExtension(state.fileName);
    const trackedRegions = state.videoPreview ? state.videoPreview.getLockedRegions() : [];

    el.exportVideoBtn.disabled = true;
    el.videoProgressPanel.hidden = false;
    el.videoProgressFill.style.width = "0%";
    el.videoProgressPct.textContent = "0%";
    el.videoProgressLabel.textContent = "Preparing source video...";
    el.videoEngineHint.textContent =
      formatCap && formatCap.engine === "mediarecorder-fallback"
        ? `${format.toUpperCase()} compatibility fallback (MediaRecorder)`
        : `Off-main-thread WebCodecs ${format.toUpperCase()} frame-by-frame export`;

    const job = window.VideoEngine.exportCleanVideo(
      {
        file: state.sourceVideoFile,
        sourceUrl: state.sourceVideoUrl,
      },
      {
        ...state.options,
        lockedGeometry: state.manualPickedGeo || null,
        lockedRegions:
          !state.manualPickedGeo && state.options.preset === "auto" && trackedRegions.length > 0
            ? trackedRegions
            : null,
        isManualLock: Boolean(state.manualPickedGeo),
        videoFormat: format,
        videoBitrate: 12_000_000,
        forceMediaRecorderFallback: Boolean(
          formatCap && formatCap.engine === "mediarecorder-fallback"
        ),
      },
      {
        onStage: (info) => {
          const safePct =
            info.stage === "download_ready" ? 100 : Math.min(99, Math.max(0, info.pct || 0));
          el.videoProgressFill.style.width = `${safePct}%`;
          el.videoProgressPct.textContent = `${safePct}%`;

          if (info.label) {
            el.videoProgressLabel.textContent = info.label;
          } else if (info.duration > 0) {
            el.videoProgressLabel.textContent = `Processing ${formatTime(info.processedTime || 0)} / ${formatTime(info.duration)}`;
          }

          if (info.detail) {
            el.videoEngineHint.textContent = info.detail;
          }
        },
      }
    );

    state.activeVideoExport = job;

    job.promise
      .then((result) => {
        const ext = result.extension === "mp4" ? "mp4" : "webm";
        triggerBlobDownload(result.blob, `${baseName}_clean.${ext}`);
        const codecLabel = result.videoCodec ? ` (${formatCodecBadge(result.videoCodec)})` : "";
        showToast(`Exported validated ${ext.toUpperCase()}${codecLabel}: ${baseName}_clean.${ext}`);
      })
      .catch((err) => {
        if (err && (err.code === "EXPORT_CANCELLED" || err.message === "Export cancelled.")) {
          showToast("Video export cancelled.");
        } else {
          showToast((err && err.message) || "Video export failed.");
        }
      })
      .finally(() => {
        state.activeVideoExport = null;
        el.exportVideoBtn.disabled = false;
        el.videoProgressPanel.hidden = true;
      });
  }

  // --------------------------------------------------------------------------
  // Decoupled Video Playback Loops:
  //   1. requestVideoFrameCallback (or rAF fallback) for frame presentation & async worker submit
  //   2. Lightweight requestAnimationFrame for timeline scrubber & clock UI only
  // --------------------------------------------------------------------------
  function syncVideoPlayIcon() {
    const playing = !el.sourceVideo.paused && !el.sourceVideo.ended;
    el.iconPlay.hidden = playing;
    el.iconPause.hidden = !playing;
  }

  function startVideoPreviewLoop() {
    stopVideoPlaybackLoops();

    // Loop 1: Lightweight UI clock + scrubber sync (zero canvas/pixel work)
    const uiTick = () => {
      if (state.mediaType !== "video") return;
      const dur = el.sourceVideo.duration || 1;
      const cur = el.sourceVideo.currentTime || 0;
      el.videoScrubber.value = String((cur / dur) * 100);
      el.videoTimeDisplay.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
      if (!el.sourceVideo.paused && !el.sourceVideo.ended) {
        state.videoUiRafId = requestAnimationFrame(uiTick);
      } else {
        state.videoUiRafId = null;
        syncVideoPlayIcon();
      }
    };
    state.videoUiRafId = requestAnimationFrame(uiTick);

    // Loop 2: Presentation-driven frame notifications (requestVideoFrameCallback preferred)
    if (typeof el.sourceVideo.requestVideoFrameCallback === "function") {
      const onVideoFrame = (_now, metadata) => {
        if (state.mediaType !== "video") return;
        renderCurrentVideoFrame(false, metadata ? metadata.mediaTime : null);
        if (!el.sourceVideo.paused && !el.sourceVideo.ended) {
          state.videoVfcHandle = el.sourceVideo.requestVideoFrameCallback(onVideoFrame);
        } else {
          state.videoVfcHandle = null;
        }
      };
      state.videoVfcHandle = el.sourceVideo.requestVideoFrameCallback(onVideoFrame);
    } else {
      const onFallbackFrame = () => {
        if (state.mediaType !== "video") return;
        renderCurrentVideoFrame(false);
        if (!el.sourceVideo.paused && !el.sourceVideo.ended) {
          state.videoRafId = requestAnimationFrame(onFallbackFrame);
        } else {
          state.videoRafId = null;
        }
      };
      state.videoRafId = requestAnimationFrame(onFallbackFrame);
    }
  }

  // --------------------------------------------------------------------------
  // Event Wiring
  // --------------------------------------------------------------------------
  function bindEvents() {
    // Upload click / keyboard / drag-drop
    el.selectFileBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      el.fileInput.click();
    });

    el.loadDemoBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      loadDemoImage();
    });

    el.dropZone.addEventListener("click", () => {
      el.fileInput.click();
    });

    el.dropZone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        el.fileInput.click();
      }
    });

    el.fileInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) handleIncomingFile(file);
    });

    ["dragenter", "dragover"].forEach((evt) => {
      el.dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        el.dropZone.classList.add("is-dragover");
      });
    });

    ["dragleave", "drop"].forEach((evt) => {
      el.dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        el.dropZone.classList.remove("is-dragover");
      });
    });

    el.dropZone.addEventListener("drop", (e) => {
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) handleIncomingFile(file);
    });

    // Global paste support (Ctrl+V / Cmd+V image)
    window.addEventListener("paste", (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            handleIncomingFile(file);
            break;
          }
        }
      }
    });

    // Navigation & Reset
    el.backToUploadBtn.addEventListener("click", resetToUploadView);
    el.brandHomeLink.addEventListener("click", (e) => {
      e.preventDefault();
      if (!el.editorView.hidden) {
        resetToUploadView();
      } else {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    });

    // View mode tabs
    el.modeButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        state.viewMode = btn.dataset.viewMode;
        syncComparisonUI();
      });
    });

    // Corner zoom loupe
    el.cornerLoupeBtn.addEventListener("click", () => {
      state.cornerZoom = !state.cornerZoom;
      el.cornerLoupeBtn.setAttribute("aria-pressed", String(state.cornerZoom));
      el.canvasFrame.classList.toggle("is-corner-zoom", state.cornerZoom);
    });

    // Pick Watermark target mode (click directly on any sparkle anywhere on canvas)
    el.pickWatermarkBtn.addEventListener("click", () => {
      state.pickMode = !state.pickMode;
      el.pickWatermarkBtn.setAttribute("aria-pressed", String(state.pickMode));
      el.canvasFrame.classList.toggle("is-pick-mode", state.pickMode);
      if (state.pickMode) {
        showToast("Tap directly on the watermark to lock & remove it");
      }
    });

    el.canvasFrame.addEventListener("click", (e) => {
      if (!state.pickMode || !state.width || !state.height) return;
      if (e.target === el.splitDivider || el.splitDivider.contains(e.target)) return;
      const rect = el.previewCanvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      const cx = ((e.clientX - rect.left) / rect.width) * state.width;
      const cy = ((e.clientY - rect.top) / rect.height) * state.height;

      // Ensure originalCanvas has the live frame when picking in Clean-only mode on video
      if (state.mediaType === "video" && el.sourceVideo.readyState >= 2) {
        blitVideoToCanvas(el.originalCanvas, state.width, state.height);
      }
      const origCtx = el.originalCanvas.getContext("2d", { willReadFrequently: true });
      const hit = window.WatermarkEngine.detectSparkleNearPoint(
        origCtx,
        state.width,
        state.height,
        cx,
        cy,
        state.options
      );

      state.pickMode = false;
      el.pickWatermarkBtn.setAttribute("aria-pressed", "false");
      el.canvasFrame.classList.remove("is-pick-mode");

      if (hit && hit.geo) {
        state.manualPickedGeo = hit.geo;
        state.options.offsetX = 0;
        state.options.offsetY = 0;
        state.options.scale = 1.0;
        el.offsetX.value = "0";
        el.offsetXVal.textContent = "0 px";
        el.offsetY.value = "0";
        el.offsetYVal.textContent = "0 px";
        el.maskScale.value = "100";
        el.maskScaleVal.textContent = "100%";
        flashReticleBriefly();
        renderActiveMedia();
        showToast("Locked onto watermark");
      }
    });

    // Split divider dragging (mouse + touch + keyboard)
    const updateSplitFromClientX = (clientX) => {
      const rect = el.canvasFrame.getBoundingClientRect();
      if (!rect.width) return;
      const pct = ((clientX - rect.left) / rect.width) * 100;
      state.splitPos = Math.max(0, Math.min(100, pct));
      syncComparisonUI();
    };

    let draggingSplit = false;
    el.splitDivider.addEventListener("pointerdown", (e) => {
      draggingSplit = true;
      el.splitDivider.setPointerCapture(e.pointerId);
      updateSplitFromClientX(e.clientX);
    });

    el.splitDivider.addEventListener("pointermove", (e) => {
      if (!draggingSplit) return;
      updateSplitFromClientX(e.clientX);
    });

    const stopSplitDrag = () => {
      draggingSplit = false;
    };
    el.splitDivider.addEventListener("pointerup", stopSplitDrag);
    el.splitDivider.addEventListener("pointercancel", stopSplitDrag);

    el.splitDivider.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        state.splitPos = Math.max(0, state.splitPos - 3);
        syncComparisonUI();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        state.splitPos = Math.min(100, state.splitPos + 3);
        syncComparisonUI();
      }
    });

    // Collapsible "Adjust Alignment" Drawer
    el.alignmentDrawerToggle.addEventListener("click", () => {
      state.drawerOpen = !state.drawerOpen;
      el.alignmentDrawer.hidden = !state.drawerOpen;
      el.alignmentDrawerToggle.setAttribute("aria-expanded", String(state.drawerOpen));
    });

    // Preset mask buttons
    el.presetButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.disabled) return;
        state.options.preset = btn.dataset.maskPreset;
        state.manualPickedGeo = null;
        state.imageDetectedRegions = null;
        if (state.videoPreview) state.videoPreview.reset();
        el.presetButtons.forEach((b) =>
          b.classList.toggle("is-active", b.dataset.maskPreset === state.options.preset)
        );
        flashReticleBriefly();
        renderActiveMedia(true);
      });
    });

    // Custom Alpha Mask Upload
    el.customMaskInput.addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        await window.WatermarkEngine.loadCustomMaskFile(file);
        el.presetCustomBtn.disabled = false;
        state.options.preset = "custom";
        state.manualPickedGeo = null;
        state.imageDetectedRegions = null;
        if (state.videoPreview) {
          state.videoPreview.syncCustomMasks();
          state.videoPreview.reset();
        }
        el.presetButtons.forEach((b) =>
          b.classList.toggle("is-active", b.dataset.maskPreset === "custom")
        );
        flashReticleBriefly();
        renderActiveMedia(true);
        showToast(`Loaded custom mask: ${file.name}`);
      } catch (err) {
        showToast(err.message || "Could not load custom mask.");
      }
    });

    // Alignment Sliders
    el.offsetX.addEventListener("input", () => {
      state.options.offsetX = Number(el.offsetX.value);
      el.offsetXVal.textContent = `${state.options.offsetX} px`;
      flashReticleBriefly();
      renderActiveMedia();
    });

    el.offsetY.addEventListener("input", () => {
      state.options.offsetY = Number(el.offsetY.value);
      el.offsetYVal.textContent = `${state.options.offsetY} px`;
      flashReticleBriefly();
      renderActiveMedia();
    });

    el.maskScale.addEventListener("input", () => {
      const pct = Number(el.maskScale.value);
      state.options.scale = pct / 100;
      el.maskScaleVal.textContent = `${pct}%`;
      flashReticleBriefly();
      renderActiveMedia();
    });

    el.alphaGain.addEventListener("input", () => {
      state.options.alphaGain = Number(el.alphaGain.value);
      el.alphaGainVal.textContent = `${state.options.alphaGain.toFixed(2)}×`;
      renderActiveMedia();
    });

    el.watermarkWhite.addEventListener("input", () => {
      state.options.watermarkValue = Number(el.watermarkWhite.value);
      el.watermarkWhiteVal.textContent = String(state.options.watermarkValue);
      renderActiveMedia();
    });

    el.resetAlignmentBtn.addEventListener("click", () => {
      resetAlignmentOptions(true);
      showToast("Alignment reset to defaults");
    });

    // Download & Export buttons
    el.downloadImageBtn.addEventListener("click", handleImageDownload);
    el.exportVideoBtn.addEventListener("click", handleVideoExport);

    el.cancelVideoExportBtn.addEventListener("click", () => {
      if (state.activeVideoExport) {
        state.activeVideoExport.abort();
      }
    });

    // Video playback controls
    el.videoPlayBtn.addEventListener("click", () => {
      if (el.sourceVideo.paused || el.sourceVideo.ended) {
        el.sourceVideo
          .play()
          .then(() => {
            syncVideoPlayIcon();
            startVideoPreviewLoop();
          })
          .catch(() => {});
      } else {
        el.sourceVideo.pause();
        syncVideoPlayIcon();
      }
    });

    el.videoScrubber.addEventListener("input", () => {
      const dur = el.sourceVideo.duration || 0;
      if (!dur) return;
      if (state.videoPreview) {
        state.videoPreview.invalidate(true);
      }
      el.sourceVideo.currentTime = (Number(el.videoScrubber.value) / 100) * dur;
      el.videoTimeDisplay.textContent = `${formatTime(el.sourceVideo.currentTime)} / ${formatTime(dur)}`;
    });

    el.videoMuteBtn.addEventListener("click", () => {
      el.sourceVideo.muted = !el.sourceVideo.muted;
      el.muteWaves.style.opacity = el.sourceVideo.muted ? "0.2" : "1";
    });

    // License Modal
    el.navLicenseBtn.addEventListener("click", () => {
      el.licenseModal.hidden = false;
    });
    el.closeLicenseModal.addEventListener("click", () => {
      el.licenseModal.hidden = true;
    });
    el.licenseModal.addEventListener("click", (e) => {
      if (e.target === el.licenseModal) {
        el.licenseModal.hidden = true;
      }
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !el.licenseModal.hidden) {
        el.licenseModal.hidden = true;
      }
    });
  }

  function init() {
    window.WatermarkEngine.preloadMasks();
    bindEvents();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
