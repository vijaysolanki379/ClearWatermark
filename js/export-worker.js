/**
 * export-worker.js
 * Dedicated ES Module Web Worker for frame-accurate, off-main-thread WebCodecs video export
 * using Mediabunny for demuxing, decoding, audio preservation/sync, VideoEncoder encoding,
 * and genuine MP4 (Fast-Start ISO-BMFF) or WebM container muxing.
 */
import * as MB from "./vendor/mediabunny.min.mjs";
import "./watermark-engine.js?v=8";
import "./video-engine.js?v=8";

const MP4_VIDEO_CODECS = ["avc", "hevc", "vp9", "av1"];
const MP4_AUDIO_CODECS = ["aac", "opus", "flac", "pcm-s16"];
const WEBM_VIDEO_CODECS = ["vp9", "vp8", "av1"];
const WEBM_AUDIO_CODECS = ["opus", "vorbis"];

let activeExportId = 0;
let activeConversion = null;
let cancelRequested = false;

function hasWebCodecsCore() {
  return (
    typeof VideoDecoder === "function" &&
    typeof VideoEncoder === "function" &&
    typeof VideoFrame === "function" &&
    typeof OffscreenCanvas === "function"
  );
}

/**
 * Inspect actual container magic bytes so we can mathematically guarantee
 * an MP4 export is genuine ISO-BMFF and a WebM export is genuine EBML/WebM.
 */
function inspectContainerMagic(buffer) {
  if (!buffer || buffer.byteLength < 12) {
    return { container: "unknown", validMp4: false, validWebm: false };
  }
  const bytes = new Uint8Array(buffer, 0, Math.min(64, buffer.byteLength));
  // ISO-BMFF / MP4: box size (4 bytes) + "ftyp" (0x66 0x74 0x79 0x70)
  const isMp4 =
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
  // EBML / WebM / Matroska: 0x1A 0x45 0xDF 0xA3
  const isWebm =
    bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  return {
    container: isMp4 ? "mp4" : isWebm ? "webm" : "unknown",
    validMp4: isMp4,
    validWebm: isWebm,
  };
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

function hydrateSeedRegions(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  return rawList
    .filter(Boolean)
    .map((r) => {
      const size = Math.max(10, Math.round(r.width || r.baseSize || 48));
      return {
        ...r,
        width: size,
        height: size,
        baseSize: size,
        mask: self.WatermarkEngine.getResizedSquareMask(size),
      };
    });
}

function formatCodecLabel(codec) {
  switch (codec) {
    case "avc":
      return "H.264 (AVC)";
    case "hevc":
      return "H.265 (HEVC)";
    case "vp9":
      return "VP9";
    case "vp8":
      return "VP8";
    case "av1":
      return "AV1";
    case "aac":
      return "AAC";
    case "opus":
      return "Opus";
    case "vorbis":
      return "Vorbis";
    case "flac":
      return "FLAC";
    case "pcm-s16":
      return "PCM";
    default:
      return codec || "unknown";
  }
}

async function probeFormatSupport(width, height, bitrate) {
  const safeW = Math.max(2, Math.round(width || 1280));
  const safeH = Math.max(2, Math.round(height || 720));
  const videoOpts = {
    width: safeW,
    height: safeH,
    quality: new MB.Quality("high"),
  };

  if (!hasWebCodecsCore()) {
    return {
      webcodecsAvailable: false,
      mp4: {
        supported: false,
        videoCodec: null,
        audioCodec: null,
        reason: "WebCodecs API (VideoDecoder/VideoEncoder/OffscreenCanvas) is unavailable in this browser.",
      },
      webm: {
        supported: false,
        videoCodec: null,
        audioCodec: null,
        reason: "WebCodecs API (VideoDecoder/VideoEncoder/OffscreenCanvas) is unavailable in this browser.",
      },
    };
  }

  const [mp4Video, mp4Audio, webmVideo, webmAudio] = await Promise.all([
    MB.getFirstEncodableVideoCodec(MP4_VIDEO_CODECS, videoOpts).catch(() => null),
    MB.getFirstEncodableAudioCodec(MP4_AUDIO_CODECS, {
      numberOfChannels: 2,
      sampleRate: 48000,
      quality: new MB.Quality("high"),
    }).catch(() => null),
    MB.getFirstEncodableVideoCodec(WEBM_VIDEO_CODECS, videoOpts).catch(() => null),
    MB.getFirstEncodableAudioCodec(WEBM_AUDIO_CODECS, {
      numberOfChannels: 2,
      sampleRate: 48000,
      quality: new MB.Quality("high"),
    }).catch(() => null),
  ]);

  const oddDims = safeW % 2 === 1 || safeH % 2 === 1;
  return {
    webcodecsAvailable: true,
    mp4: {
      supported: Boolean(mp4Video),
      videoCodec: mp4Video,
      audioCodec: mp4Audio,
      reason: mp4Video
        ? null
        : oddDims
          ? `MP4 H.264/HEVC encoding requires even video dimensions (source is ${safeW}×${safeH}), and no alternative MP4 video encoder is available.`
          : "This browser does not expose a WebCodecs MP4-compatible video encoder (H.264/HEVC/VP9/AV1).",
    },
    webm: {
      supported: Boolean(webmVideo),
      videoCodec: webmVideo,
      audioCodec: webmAudio,
      reason: webmVideo
        ? null
        : "This browser does not expose a WebCodecs WebM video encoder (VP9/VP8/AV1).",
    },
  };
}

function postProgress(exportId, payload) {
  self.postMessage({
    type: "progress",
    exportId,
    ...payload,
  });
}

async function runExportJob(msg) {
  const {
    exportId,
    file,
    sourceUrl,
    format,
    options,
    masks,
    lockedRegions,
    manualGeometry,
    videoBitrate,
  } = msg;

  activeExportId = exportId;
  activeConversion = null;
  cancelRequested = false;

  const requestedFormat = format === "mp4" ? "mp4" : "webm";
  let input = null;
  let workCanvas = null;
  let workCtx = null;
  let tracker = null;

  try {
    if (!hasWebCodecsCore()) {
      const err = new Error(
        "WebCodecs (VideoDecoder/VideoEncoder/OffscreenCanvas) is not available in this browser."
      );
      err.code = "WEBCODECS_UNAVAILABLE";
      throw err;
    }

    postProgress(exportId, {
      stage: "preparing",
      progress: 0.02,
      label: "Preparing source video...",
      detail: "Hydrating watermark masks and reading container headers",
    });

    if (masks) {
      self.WatermarkEngine.setPreloadedMasks(masks);
    } else {
      await self.WatermarkEngine.preloadMasks();
    }

    if (cancelRequested) {
      self.postMessage({ type: "cancelled", exportId });
      return;
    }

    const inputSource = file ? new MB.BlobSource(file) : new MB.UrlSource(sourceUrl);
    input = new MB.Input({
      source: inputSource,
      formats: MB.ALL_FORMATS,
    });

    postProgress(exportId, {
      stage: "initializing_decoder",
      progress: 0.06,
      label: "Initializing video decoder & checking codecs...",
      detail: `Inspecting tracks for strict ${requestedFormat.toUpperCase()} output`,
    });

    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      const err = new Error("No video track was found in this file.");
      err.code = "NO_VIDEO_TRACK";
      throw err;
    }

    const canDecodeVideoTrack = await videoTrack.canDecode();
    if (!canDecodeVideoTrack) {
      const err = new Error(
        `This browser's WebCodecs decoder cannot decode the source video codec (${videoTrack.codec || "unknown"}).`
      );
      err.code = "DECODER_UNSUPPORTED";
      throw err;
    }

    const [audioTrack, duration, packetStats] = await Promise.all([
      input.getPrimaryAudioTrack().catch(() => null),
      input.computeDuration().catch(() => 0),
      videoTrack.computePacketStats(120).catch(() => null),
    ]);

    const srcWidth = videoTrack.displayWidth || videoTrack.codedWidth || 0;
    const srcHeight = videoTrack.displayHeight || videoTrack.codedHeight || 0;
    if (!srcWidth || !srcHeight) {
      const err = new Error("Could not determine source video dimensions.");
      err.code = "INVALID_DIMENSIONS";
      throw err;
    }

    const estimatedFps =
      packetStats && Number.isFinite(packetStats.averagePacketRate) && packetStats.averagePacketRate > 0
        ? packetStats.averagePacketRate
        : 30;
    const estimatedTotalFrames =
      duration > 0 ? Math.max(1, Math.round(duration * estimatedFps)) : Math.max(1, (packetStats && packetStats.packetCount) || 1);

    const outputFormat =
      requestedFormat === "mp4"
        ? new MB.Mp4OutputFormat({ fastStart: "in-memory" })
        : new MB.WebMOutputFormat();

    const targetVideoCodecs = requestedFormat === "mp4" ? MP4_VIDEO_CODECS : WEBM_VIDEO_CODECS;
    const targetAudioCodecs = requestedFormat === "mp4" ? MP4_AUDIO_CODECS : WEBM_AUDIO_CODECS;
    const bitrateNum = Number(videoBitrate) > 0 ? Math.round(Number(videoBitrate)) : 12_000_000;
    const videoQuality = new MB.Quality({
      bitrate: bitrateNum,
      bitrateMode: "variable",
    });

    // Strict encoder capability check for the requested container — NEVER silently switch containers
    const selectedVideoCodec = await MB.getFirstEncodableVideoCodec(targetVideoCodecs, {
      width: srcWidth,
      height: srcHeight,
      quality: videoQuality,
    });

    if (!selectedVideoCodec) {
      const altCheck =
        requestedFormat === "mp4"
          ? await MB.getFirstEncodableVideoCodec(WEBM_VIDEO_CODECS, {
              width: srcWidth,
              height: srcHeight,
              quality: videoQuality,
            })
          : null;
      const err = new Error(
        requestedFormat === "mp4"
          ? altCheck
            ? `MP4 video encoding is not supported by this browser at ${srcWidth}×${srcHeight}. Please select WebM (${formatCodecLabel(altCheck)}) instead.`
            : `MP4 video encoding is not supported by this browser at ${srcWidth}×${srcHeight}.`
          : `WebM video encoding is not supported by this browser at ${srcWidth}×${srcHeight}.`
      );
      err.code = requestedFormat === "mp4" ? "MP4_UNSUPPORTED" : "WEBM_UNSUPPORTED";
      throw err;
    }

    // Audio plan: preserve exact synced audio by direct packet copy when container-compatible,
    // or transcode with WebCodecs AudioEncoder into a compatible codec for the target container.
    let audioOptions = undefined;
    let audioPreserved = false;
    let selectedAudioCodec = null;
    let audioCopied = false;

    if (audioTrack) {
      const supportedContainerAudio = outputFormat.getSupportedAudioCodecs();
      const srcAudioCodec = audioTrack.codec;
      if (srcAudioCodec && supportedContainerAudio.includes(srcAudioCodec)) {
        // Mediabunny will copy compatible audio packets directly with exact timeline sync!
        audioOptions = {};
        audioPreserved = true;
        audioCopied = true;
        selectedAudioCodec = srcAudioCodec;
      } else {
        const canDecodeAudio = await audioTrack.canDecode().catch(() => false);
        const encAudioCodec = canDecodeAudio
          ? await MB.getFirstEncodableAudioCodec(targetAudioCodecs, {
              numberOfChannels: audioTrack.numberOfChannels || 2,
              sampleRate: audioTrack.sampleRate || 48000,
              quality: new MB.Quality("high"),
            }).catch(() => null)
          : null;

        if (encAudioCodec) {
          audioOptions = {
            codec: encAudioCodec,
            quality: new MB.Quality("high"),
            forceTranscode: true,
          };
          audioPreserved = true;
          selectedAudioCodec = encAudioCodec;
        } else {
          // Do not fail video-only silently without noting it; discard incompatible undecodable audio explicitly
          audioOptions = { discard: true };
          audioPreserved = false;
        }
      }
    }

    if (cancelRequested) {
      self.postMessage({ type: "cancelled", exportId });
      return;
    }

    const bufferTarget = new MB.BufferTarget();
    const output = new MB.Output({
      format: outputFormat,
      target: bufferTarget,
    });

    // Dedicated export tracker — processes EVERY source frame at full native resolution (zero frame dropping)
    tracker = self.VideoEngine.createVideoTracker({
      periodicFullScanInterval: 30,
      trackSearchRadius: 12,
    });

    const baseOpts = { ...(options || {}) };
    const hydratedManual = hydrateManualGeometry(manualGeometry);
    let hasSeededRegions = false;
    if (hydratedManual) {
      baseOpts.lockedGeometry = hydratedManual;
      baseOpts.isManualLock = true;
    } else if (!baseOpts.isManualLock && (baseOpts.preset || "auto") === "auto") {
      const seeded = hydrateSeedRegions(lockedRegions);
      if (seeded.length > 0) {
        tracker.setLockedRegions(seeded);
        hasSeededRegions = true;
      }
    }

    let framesProcessed = 0;
    let restoredFrames = 0;
    let lastTimestamp = 0;
    let lastProgressSentAt = 0;

    const processVideoFrame = (sample) => {
      if (cancelRequested) {
        return null;
      }

      const w = sample.displayWidth || sample.codedWidth || srcWidth;
      const h = sample.displayHeight || sample.codedHeight || srcHeight;

      if (!workCanvas) {
        workCanvas = new OffscreenCanvas(w, h);
        workCtx = workCanvas.getContext("2d", { willReadFrequently: true });
      } else if (workCanvas.width !== w || workCanvas.height !== h) {
        workCanvas.width = w;
        workCanvas.height = h;
      }

      // Draw decoded VideoSample at full original resolution (rotation & flip already baked)
      sample.draw(workCtx, 0, 0);

      const isFirstFrame = framesProcessed === 0;
      if (isFirstFrame) {
        postProgress(exportId, {
          stage: "detecting_watermark",
          progress: 0.11,
          label: "Detecting watermark across full frame...",
          framesProcessed: 0,
          estimatedTotalFrames,
          processedTime: sample.timestamp || 0,
          duration,
          detail: `${srcWidth}×${srcHeight} · ${formatCodecLabel(selectedVideoCodec)}`,
        });
      }

      const res = tracker.processFrame(
        workCtx,
        w,
        h,
        baseOpts,
        isFirstFrame && !hasSeededRegions
      );

      framesProcessed++;
      if (res && res.restored) {
        restoredFrames++;
      }
      if (Number.isFinite(sample.timestamp)) {
        lastTimestamp = Math.max(lastTimestamp, sample.timestamp);
      }

      const now = performance.now();
      if (isFirstFrame || now - lastProgressSentAt >= 110) {
        lastProgressSentAt = now;
        const rawRatio =
          duration > 0 && Number.isFinite(sample.timestamp)
            ? Math.min(1, Math.max(0, sample.timestamp / duration))
            : Math.min(0.99, framesProcessed / Math.max(1, estimatedTotalFrames));
        const mappedProgress = 0.12 + rawRatio * 0.74;
        postProgress(exportId, {
          stage: res && res.restored ? "restoring_frames" : "encoding_video",
          progress: Math.min(0.86, mappedProgress),
          label:
            res && res.restored
              ? `Restoring & encoding frame ${framesProcessed}${estimatedTotalFrames > 1 ? ` / ~${estimatedTotalFrames}` : ""}...`
              : `Encoding frame ${framesProcessed}${estimatedTotalFrames > 1 ? ` / ~${estimatedTotalFrames}` : ""}...`,
          framesProcessed,
          estimatedTotalFrames,
          processedTime: sample.timestamp || 0,
          duration,
          detail: `${requestedFormat.toUpperCase()} · ${formatCodecLabel(selectedVideoCodec)}${
            audioPreserved ? ` + ${formatCodecLabel(selectedAudioCodec)}${audioCopied ? " (copy)" : ""}` : ""
          }`,
        });
      }

      // If watermark pixels were restored, pass workCanvas so Mediabunny snapshots & encodes
      // with the original sample.timestamp and sample.duration preserved exactly.
      // If the frame had no watermark, return original sample directly (zero extra copy).
      return res && res.restored ? workCanvas : sample;
    };

    const conversion = await MB.Conversion.init({
      input,
      output,
      tracks: "primary",
      showWarnings: false,
      video: {
        codec: selectedVideoCodec,
        quality: videoQuality,
        forceTranscode: true,
        allowTransformationMetadata: false,
        keyFrameInterval: 2,
        process: processVideoFrame,
      },
      audio: audioOptions,
    });

    activeConversion = conversion;

    if (!conversion.isValid) {
      const reasons = (conversion.discardedTracks || [])
        .map((d) => `${d.track && d.track.type ? d.track.type : "track"}: ${d.reason}`)
        .join("; ");
      const err = new Error(
        `Could not initialize ${requestedFormat.toUpperCase()} export pipeline${reasons ? ` (${reasons})` : ""}.`
      );
      err.code = "CONVERSION_INVALID";
      throw err;
    }

    conversion.onProgress = (p, processedTime) => {
      if (cancelRequested) return;
      const now = performance.now();
      if (p >= 0.96) {
        postProgress(exportId, {
          stage: audioPreserved && !audioCopied ? "encoding_audio" : "finalizing_container",
          progress: Math.min(0.92, 0.86 + (p - 0.96) * 1.5),
          label:
            audioPreserved && !audioCopied
              ? "Encoding & synchronizing audio track..."
              : `Finalizing ${requestedFormat.toUpperCase()} container...`,
          framesProcessed,
          estimatedTotalFrames,
          processedTime: processedTime || lastTimestamp,
          duration,
        });
      } else if (now - lastProgressSentAt >= 180) {
        lastProgressSentAt = now;
        postProgress(exportId, {
          stage: "encoding_video",
          progress: Math.min(0.86, 0.12 + p * 0.74),
          label: `Encoding video (${framesProcessed} frames processed)...`,
          framesProcessed,
          estimatedTotalFrames,
          processedTime: processedTime || lastTimestamp,
          duration,
        });
      }
    };

    await conversion.execute();

    if (cancelRequested) {
      self.postMessage({ type: "cancelled", exportId });
      return;
    }

    postProgress(exportId, {
      stage: "finalizing_container",
      progress: 0.94,
      label: `Finalizing ${requestedFormat.toUpperCase()} container & verifying headers...`,
      framesProcessed,
      estimatedTotalFrames: framesProcessed,
      processedTime: duration || lastTimestamp,
      duration,
    });

    const outBuffer = bufferTarget.buffer;
    if (!outBuffer || outBuffer.byteLength === 0) {
      const err = new Error("Export produced an empty output buffer.");
      err.code = "EMPTY_OUTPUT";
      throw err;
    }

    const magic = inspectContainerMagic(outBuffer);
    if (requestedFormat === "mp4" && !magic.validMp4) {
      const err = new Error(
        `MP4 container verification failed (detected "${magic.container}" header instead of ISO-BMFF ftyp).`
      );
      err.code = "INVALID_CONTAINER";
      throw err;
    }
    if (requestedFormat === "webm" && !magic.validWebm) {
      const err = new Error(
        `WebM container verification failed (detected "${magic.container}" header instead of EBML).`
      );
      err.code = "INVALID_CONTAINER";
      throw err;
    }

    const mimeType = requestedFormat === "mp4" ? "video/mp4" : "video/webm";
    const extension = requestedFormat === "mp4" ? "mp4" : "webm";

    self.postMessage(
      {
        type: "exportComplete",
        exportId,
        buffer: outBuffer,
        mimeType,
        extension,
        format: requestedFormat,
        container: magic.container,
        videoCodec: selectedVideoCodec,
        audioCodec: selectedAudioCodec,
        audioPreserved,
        audioCopied,
        framesProcessed,
        restoredFrames,
        width: srcWidth,
        height: srcHeight,
        duration,
        engine: "webcodecs-mediabunny",
      },
      [outBuffer]
    );
  } catch (err) {
    if (cancelRequested || (err && err.name === "ConversionCanceledError")) {
      self.postMessage({ type: "cancelled", exportId });
      return;
    }
    self.postMessage({
      type: "exportError",
      exportId,
      code: (err && err.code) || "EXPORT_FAILED",
      error: (err && err.message) || "Video export failed unexpectedly.",
    });
  } finally {
    activeConversion = null;
    if (input) {
      try {
        input.dispose();
      } catch {
        // ignore
      }
      input = null;
    }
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
    if (self.WatermarkEngine && typeof self.WatermarkEngine.releaseBuffers === "function") {
      self.WatermarkEngine.releaseBuffers();
    }
  }
}

self.onmessage = async function (evt) {
  const msg = evt.data;
  if (!msg || !msg.type) return;

  if (msg.type === "probeCapabilities") {
    try {
      const caps = await probeFormatSupport(msg.width, msg.height, msg.bitrate);
      self.postMessage({ type: "capabilities", requestId: msg.requestId, capabilities: caps });
    } catch (err) {
      self.postMessage({
        type: "capabilities",
        requestId: msg.requestId,
        capabilities: {
          webcodecsAvailable: false,
          mp4: { supported: false, reason: (err && err.message) || "Capability probe failed." },
          webm: { supported: false, reason: (err && err.message) || "Capability probe failed." },
        },
      });
    }
    return;
  }

  if (msg.type === "cancel") {
    if (!msg.exportId || msg.exportId === activeExportId) {
      cancelRequested = true;
      if (activeConversion) {
        try {
          await activeConversion.cancel();
        } catch {
          // ignore
        }
      }
    }
    return;
  }

  if (msg.type === "startExport") {
    await runExportJob(msg);
  }
};
