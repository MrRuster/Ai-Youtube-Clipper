import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Clapperboard,
  Eye,
  EyeOff,
  GripVertical,
  Loader2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Scissors,
  Sliders,
  Trash2,
  X,
} from "lucide-react";
import {
  formatDurationDetailed,
  type CaptionStyleConfig,
  type ClipAspectRatio,
  type ClipCandidate,
  type ClipFramePreview,
  type CustomCaptionCue,
  type LanguageMode,
  type Segment,
  type WebcamCropRect,
  type WebcamPosition,
} from "../types";
import {
  chunkTimedWordsToCues,
  clampCueTiming,
  computeSafeMargins,
  computeVerticalAlignment,
  createDefaultCaptionStyle,
  defaultWordsPerCueForAspect,
  extractClipTimedWords,
  getExportResolution,
  getFontSizeBounds,
  roundTenths,
  splitCaptionCue,
  wrapAndFitCaptionCue,
} from "../utils/captionLayout";

export interface CaptionModalPending {
  clip: ClipCandidate;
  startSec: number;
  endSec: number;
  aspectRatio: ClipAspectRatio;
  webcamPosition: WebcamPosition;
  webcamCrop?: WebcamCropRect;
  preloadedFrame?: ClipFramePreview | null;
}

interface CaptionPreviewModalProps {
  drafts: Map<string, { cues: CustomCaptionCue[]; style: CaptionStyleConfig }>;
  exportBlocked: boolean;
  active: boolean;
  pending: CaptionModalPending | null;
  segments: Segment[];
  selectedLanguage: LanguageMode;
  audioStreamUrl: string | null;
  onCancel: () => void;
  onExportWithoutCaptions: (pending: CaptionModalPending) => void;
  onExportWithCaptions: (
    pending: CaptionModalPending,
    customCaptions: CustomCaptionCue[],
    captionStyle: CaptionStyleConfig
  ) => void;
}

const CAPTION_STYLE_STORAGE_KEY = "clipdive.captionStyle.v1";
const LEGACY_CAPTION_STYLE_STORAGE_KEY = "yttcliper.captionStyle.v1";

function loadSavedCaptionStyle(
  aspect: ClipAspectRatio,
  playResY: number
): CaptionStyleConfig {
  const defaults = createDefaultCaptionStyle(aspect, playResY);
  const bounds = getFontSizeBounds(aspect, playResY);
  if (typeof window === "undefined") return defaults;
  try {
    const raw =
      window.localStorage.getItem(CAPTION_STYLE_STORAGE_KEY) ??
      window.localStorage.getItem(LEGACY_CAPTION_STYLE_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<CaptionStyleConfig>;
    if (!parsed || typeof parsed !== "object") return defaults;
    return {
      ...defaults,
      ...(typeof parsed.fontSize === "number" && Number.isFinite(parsed.fontSize)
        ? {
            fontSize: Math.min(
              bounds.max,
              Math.max(bounds.min, Math.round(parsed.fontSize))
            ),
          }
        : {}),
      ...(typeof parsed.bold === "boolean" ? { bold: parsed.bold } : {}),
      ...(typeof parsed.textColor === "string" ? { textColor: parsed.textColor } : {}),
      ...(typeof parsed.outlineColor === "string"
        ? { outlineColor: parsed.outlineColor }
        : {}),
      ...(typeof parsed.outlineWidth === "number" && Number.isFinite(parsed.outlineWidth)
        ? { outlineWidth: parsed.outlineWidth }
        : {}),
      ...(typeof parsed.shadow === "number" && Number.isFinite(parsed.shadow)
        ? { shadow: parsed.shadow }
        : {}),
      ...(typeof parsed.backgroundBox === "boolean"
        ? { backgroundBox: parsed.backgroundBox }
        : {}),
      ...(typeof parsed.backgroundColor === "string"
        ? { backgroundColor: parsed.backgroundColor }
        : {}),
      ...(typeof parsed.backgroundOpacity === "number" &&
      Number.isFinite(parsed.backgroundOpacity)
        ? { backgroundOpacity: parsed.backgroundOpacity }
        : {}),
      ...(typeof parsed.verticalPosition === "number" &&
      Number.isFinite(parsed.verticalPosition)
        ? { verticalPosition: Math.min(92, Math.max(8, parsed.verticalPosition)) }
        : {}),
    };
  } catch {
    return defaults;
  }
}

function saveCaptionStyle(style: CaptionStyleConfig): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(CAPTION_STYLE_STORAGE_KEY, JSON.stringify(style));
  } catch {
    // ignore storage quota / access errors
  }
}

function hexToRgba(hex: string, opacity: number): string {
  const clean = hex.replace("#", "").trim();
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return `rgba(${r}, ${g}, ${b}, ${opacity.toFixed(2)})`;
    }
  }
  return `rgba(0, 0, 0, ${opacity.toFixed(2)})`;
}

function buildOutlineTextShadow(
  outlineWidthPx: number,
  outlineColor: string,
  shadowPx: number
): string {
  const shadows: string[] = [];
  if (outlineWidthPx > 0.2) {
    const w = outlineWidthPx;
    const d = w * 0.72;
    const offsets: [number, number][] = [
      [-w, 0],
      [w, 0],
      [0, -w],
      [0, w],
      [-d, -d],
      [d, -d],
      [-d, d],
      [d, d],
    ];
    for (const [ox, oy] of offsets) {
      shadows.push(`${ox.toFixed(2)}px ${oy.toFixed(2)}px 0 ${outlineColor}`);
    }
  }
  if (shadowPx > 0.2) {
    shadows.push(
      `${shadowPx.toFixed(2)}px ${shadowPx.toFixed(2)}px ${(shadowPx * 0.8).toFixed(2)}px rgba(0, 0, 0, 0.85)`
    );
  }
  return shadows.join(", ");
}

function roundTimeValue(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 100) / 100;
}

function formatTimeInputValue(val: number): string {
  if (!Number.isFinite(val)) return "0";
  return String(roundTimeValue(val));
}

function parseTimestampInput(raw: string): number | null {
  const cleaned = raw
    .trim()
    .replace(/s(?:ec(?:onds?)?)?$/i, "")
    .trim();
  if (!cleaned) return null;

  if (cleaned.includes(":")) {
    const parts = cleaned.split(":").map((p) => p.trim());
    if (parts.length < 2 || parts.length > 3) return null;
    if (parts.some((p) => p === "")) return null;
    const nums = parts.map((p) => Number(p));
    if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
    if (parts.length === 2) {
      return roundTimeValue(nums[0] * 60 + nums[1]);
    }
    return roundTimeValue(nums[0] * 3600 + nums[1] * 60 + nums[2]);
  }

  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return null;
  return roundTimeValue(num);
}

interface CueDragState {
  draggedId: string;
  fromIndex: number;
  insertIndex: number;
}

interface EditingCueTime {
  cueId: string;
  field: "start" | "end";
  draft: string;
}

export function CaptionPreviewModal({
  drafts,
  exportBlocked,
  active,
  pending,
  segments,
  selectedLanguage,
  audioStreamUrl,
  onCancel,
  onExportWithoutCaptions,
  onExportWithCaptions,
}: CaptionPreviewModalProps) {
  const open = active && pending !== null;
  const startSec = pending?.startSec ?? 0;
  const endSec = pending?.endSec ?? 1;
  const clipDuration = Math.max(0.5, roundTenths(endSec - startSec));
  const aspectRatio = pending?.aspectRatio ?? "9:16";

  const [frame, setFrame] = useState<ClipFramePreview | null>(null);
  const [frameLoading, setFrameLoading] = useState(false);
  const [frameError, setFrameError] = useState<string | null>(null);

  const [playhead, setPlayhead] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [showSafeArea, setShowSafeArea] = useState(true);

  const [cues, setCues] = useState<CustomCaptionCue[]>([]);
  const [selectedCueId, setSelectedCueId] = useState<string | null>(null);
  const [editingTime, setEditingTime] = useState<EditingCueTime | null>(null);
  const [dragState, setDragState] = useState<CueDragState | null>(null);
  const [style, setStyle] = useState<CaptionStyleConfig>(() =>
    loadSavedCaptionStyle(aspectRatio, 1920)
  );
  const styleRef = useRef<CaptionStyleConfig>(style);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 300,
    height: 533,
  });
  const camCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const modalAudioRef = useRef<HTMLAudioElement | null>(null);
  const cuesListRef = useRef<HTMLDivElement | null>(null);
  const cueRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const cueTextareaRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());
  const cuesRef = useRef<CustomCaptionCue[]>([]);
  const dragStateRef = useRef<CueDragState | null>(null);
  const lastPointerYRef = useRef<number>(0);
  const autoScrollRafRef = useRef<number | null>(null);
  const skipBlurCommitRef = useRef<boolean>(false);
  const pendingFocusCueIdRef = useRef<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastTickRef = useRef<number>(0);
  const playheadRef = useRef<number>(0);
  const lastScrolledCueIdRef = useRef<string | null>(null);
  const frameRequestSeqRef = useRef<number>(0);

  useEffect(() => {
    playheadRef.current = playhead;
  }, [playhead]);

  useEffect(() => {
    styleRef.current = style;
  }, [style]);

  const updateStyle = useCallback(
    (updater: (prev: CaptionStyleConfig) => CaptionStyleConfig) => {
      const next = updater(styleRef.current);
      styleRef.current = next;
      setStyle(next);
      saveCaptionStyle(next);
    },
    []
  );

  useEffect(() => {
    cuesRef.current = cues;
    if (pendingFocusCueIdRef.current) {
      const targetId = pendingFocusCueIdRef.current;
      const textarea = cueTextareaRefs.current.get(targetId);
      if (textarea) {
        pendingFocusCueIdRef.current = null;
        textarea.focus();
        textarea.select();
        cueRowRefs.current.get(targetId)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  }, [cues]);

  useEffect(() => {
    dragStateRef.current = dragState;
  }, [dragState]);

  const isDragging = dragState !== null;

  const resolution = useMemo(
    () => getExportResolution(aspectRatio, frame?.width, frame?.height),
    [aspectRatio, frame?.width, frame?.height]
  );

  const fontBounds = useMemo(
    () => getFontSizeBounds(aspectRatio, resolution.height),
    [aspectRatio, resolution.height]
  );

  const timedWords = useMemo(() => {
    if (!pending) return [];
    return extractClipTimedWords(segments, pending.startSec, pending.endSec, selectedLanguage);
  }, [pending, segments, selectedLanguage]);

  // Initialize modal state whenever a new clip is opened
  useEffect(() => {
    if (!pending) {
      setIsPlaying(false);
      setPlayhead(0);
      setSelectedCueId(null);
      setEditingTime(null);
      dragStateRef.current = null;
      setDragState(null);
      return;
    }

    const defaultWords = defaultWordsPerCueForAspect(pending.aspectRatio);
    const res = getExportResolution(
      pending.aspectRatio,
      pending.preloadedFrame?.width,
      pending.preloadedFrame?.height
    );
    const dur = Math.max(0.5, roundTenths(pending.endSec - pending.startSec));
    const words = extractClipTimedWords(
      segments,
      pending.startSec,
      pending.endSec,
      selectedLanguage
    );

    const key = JSON.stringify([pending.clip.id, selectedLanguage, pending.startSec, pending.endSec]);
    const draft = drafts.get(key);
    const initialCues = draft?.cues ?? chunkTimedWordsToCues(words, dur, defaultWords);
    cuesRef.current = initialCues;
    setCues(initialCues);
    setSelectedCueId(null);
    setEditingTime(null);
    setDragState(null);
    dragStateRef.current = null;
    pendingFocusCueIdRef.current = null;
    const loadedStyle = draft?.style ?? loadSavedCaptionStyle(pending.aspectRatio, res.height);
    styleRef.current = loadedStyle;
    setStyle(loadedStyle);
    setPlayhead(0);
    setIsPlaying(false);
    setShowSafeArea(true);
    setFrame(pending.preloadedFrame ?? null);
    setFrameError(null);
    lastScrolledCueIdRef.current = null;
    return () => {
      drafts.set(key, { cues: cuesRef.current, style: styleRef.current });
    };
  }, [pending, segments, selectedLanguage, drafts]);

  // Fetch initial frame if not preloaded
  const fetchFrameAt = useCallback(async (absSec: number) => {
    const seq = ++frameRequestSeqRef.current;
    setFrameLoading(true);
    setFrameError(null);
    try {
      const nextFrame = await invoke<ClipFramePreview>("extract_clip_frame", {
        startSec: absSec,
      });
      if (frameRequestSeqRef.current === seq) {
        setFrame(nextFrame);
      }
    } catch (err) {
      if (frameRequestSeqRef.current === seq) {
        setFrameError(String(err));
      }
    } finally {
      if (frameRequestSeqRef.current === seq) {
        setFrameLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!pending) return;
    if (pending.preloadedFrame) return;
    void fetchFrameAt(pending.startSec);
  }, [pending, fetchFrameAt]);

  // Measure preview stage dimensions for exact proportional font/margin scaling
  useEffect(() => {
    const el = stageRef.current;
    if (!el || !open) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, aspectRatio]);

  // Draw 9:16+cam split or 1:1+cam corner overlay frame on canvas when needed
  useEffect(() => {
    if (
      !open ||
      (aspectRatio !== "9:16+cam" && aspectRatio !== "1:1+cam") ||
      !frame?.data_url
    ) {
      return;
    }
    const canvas = camCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const img = new Image();
    img.onload = () => {
      const cw = canvas.width;
      const ch = canvas.height;
      const crop = pending?.webcamCrop ?? {
        x: 0.02,
        y: 0.62,
        w: 0.28,
        h: 0.34,
        cam_out_h: 840,
      };

      ctx.clearRect(0, 0, cw, ch);

      const rawSx = crop.x * img.naturalWidth;
      const rawSy = crop.y * img.naturalHeight;
      const rawSw = Math.max(2, crop.w * img.naturalWidth);
      const rawSh = Math.max(2, crop.h * img.naturalHeight);

      if (aspectRatio === "1:1+cam") {
        // Base layer: center-crop gameplay to fill 1080×1080 square
        const gameSide = Math.min(img.naturalWidth, img.naturalHeight);
        const gx = (img.naturalWidth - gameSide) / 2;
        const gy = (img.naturalHeight - gameSide) / 2;
        ctx.drawImage(img, gx, gy, gameSide, gameSide, 0, 0, cw, ch);

        // Overlay layer: bottom-left corner webcam preserving exact pixel aspect ratio
        const camAr = rawSw / rawSh;
        const maxW = (380 / 1080) * cw;
        const maxH = (300 / 1080) * ch;
        const margin = (28 / 1080) * cw;
        let drawW = maxW;
        let drawH = drawW / camAr;
        if (drawH > maxH) {
          drawH = maxH;
          drawW = drawH * camAr;
        }
        const dx = margin;
        const dy = ch - margin - drawH;

        ctx.save();
        ctx.shadowColor = "rgba(0,0,0,0.45)";
        ctx.shadowBlur = 10;
        ctx.shadowOffsetY = 2;
        ctx.drawImage(img, rawSx, rawSy, rawSw, rawSh, dx, dy, drawW, drawH);
        ctx.restore();

        ctx.strokeStyle = "rgba(255,255,255,0.22)";
        ctx.lineWidth = 1;
        ctx.strokeRect(dx + 0.5, dy + 0.5, Math.max(0, drawW - 1), Math.max(0, drawH - 1));
        return;
      }

      const camOutH = Math.min(1120, Math.max(240, Math.round((crop.cam_out_h ?? 840) / 2) * 2));
      const gameOutH = Math.max(1, 1920 - camOutH);
      const previewCamH = Math.round((cw * camOutH) / 1080);
      const previewGameH = ch - previewCamH;

      const camTargetAr = 1080 / camOutH;
      const camDrawW = Math.min(rawSw, rawSh * camTargetAr);
      const camDrawH = Math.min(rawSh, rawSw / camTargetAr);
      const camDrawX = rawSx + (rawSw - camDrawW) / 2;
      const camDrawY = rawSy + (rawSh - camDrawH) / 2;
      ctx.drawImage(img, camDrawX, camDrawY, camDrawW, camDrawH, 0, 0, cw, previewCamH);

      const gameTargetAr = 1080 / gameOutH;
      const gameDrawW = Math.min(img.naturalWidth, img.naturalHeight * gameTargetAr);
      const gameDrawH = Math.min(img.naturalHeight, img.naturalWidth / gameTargetAr);
      const gx = (img.naturalWidth - gameDrawW) / 2;
      const gy = (img.naturalHeight - gameDrawH) / 2;
      ctx.drawImage(
        img,
        gx,
        gy,
        gameDrawW,
        gameDrawH,
        0,
        previewCamH,
        cw,
        previewGameH
      );

      ctx.fillStyle = "rgba(255,255,255,0.22)";
      ctx.fillRect(0, previewCamH - 1, cw, 1);
    };
    img.src = frame.data_url;
  }, [open, aspectRatio, frame, pending?.webcamCrop]);

  // Escape to cancel active drag/time edit, or close modal
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.defaultPrevented) return;
        const target = e.target;
        if (
          target instanceof HTMLInputElement &&
          target.dataset.cueTimeInput === "true"
        ) {
          return;
        }
        if (dragStateRef.current !== null) {
          e.preventDefault();
          e.stopPropagation();
          dragStateRef.current = null;
          setDragState(null);
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onCancel]);

  // Playback loop (synced to modalAudioRef if audioStreamUrl is present, otherwise RAF timer)
  useEffect(() => {
    if (!open || !isPlaying) {
      if (!open) setIsPlaying(false);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      const audioEl = modalAudioRef.current;
      if (audioEl && !audioEl.paused) {
        audioEl.pause();
      }
      return;
    }

    const audioEl = modalAudioRef.current;
    if (audioEl && audioStreamUrl) {
      const targetAbs = Math.min(endSec, Math.max(startSec, startSec + playheadRef.current));
      if (Math.abs(audioEl.currentTime - targetAbs) > 0.15) {
        try {
          audioEl.currentTime = targetAbs;
        } catch {
          // ignore if metadata not loaded yet
        }
      }
      void audioEl.play().catch(() => {});
    }

    lastTickRef.current = performance.now();
    const tick = (now: number) => {
      const audio = modalAudioRef.current;
      let nextRel: number;
      if (audio && audioStreamUrl && !audio.paused && audio.readyState >= 2) {
        nextRel = Math.max(0, audio.currentTime - startSec);
      } else {
        const dt = Math.min(0.2, Math.max(0, (now - lastTickRef.current) / 1000));
        nextRel = playheadRef.current + dt;
      }
      lastTickRef.current = now;

      if (nextRel >= clipDuration) {
        setPlayhead(clipDuration);
        setIsPlaying(false);
        return;
      }
      setPlayhead(nextRel);
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [open, isPlaying, audioStreamUrl, startSec, endSec, clipDuration]);

  const jumpToPlayhead = useCallback(
    (nextRel: number) => {
      const clamped = Math.min(clipDuration, Math.max(0, nextRel));
      setPlayhead(clamped);
      const audioEl = modalAudioRef.current;
      if (audioEl && audioStreamUrl && audioEl.readyState >= 1) {
        try {
          audioEl.currentTime = startSec + clamped;
        } catch {
          // ignore
        }
      }
    },
    [clipDuration, audioStreamUrl, startSec]
  );

  const togglePlayback = useCallback(() => {
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    setSelectedCueId(null);
    if (playhead >= clipDuration - 0.05) {
      jumpToPlayhead(0);
    }
    setIsPlaying(true);
  }, [isPlaying, playhead, clipDuration, jumpToPlayhead]);

  // Active cue lookup: exact selected cue when paused, otherwise half-open [start, end)
  const activeCue = useMemo(() => {
    if (!isPlaying && selectedCueId) {
      const selected = cues.find((c) => c.id === selectedCueId);
      if (
        selected &&
        playhead >= selected.start - 0.01 &&
        playhead <= selected.end + 0.01
      ) {
        return selected;
      }
    }
    return (
      cues.find(
        (c, idx) =>
          playhead >= c.start &&
          (idx === cues.length - 1 ? playhead <= c.end : playhead < c.end)
      ) ?? null
    );
  }, [cues, playhead, isPlaying, selectedCueId]);

  // Scroll active cue gently into view during playback
  useEffect(() => {
    if (!isPlaying || !activeCue) return;
    if (lastScrolledCueIdRef.current === activeCue.id) return;
    lastScrolledCueIdRef.current = activeCue.id;
    const el = cueRowRefs.current.get(activeCue.id);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [isPlaying, activeCue]);

  const handleResetToAuto = () => {
    const defWords = defaultWordsPerCueForAspect(aspectRatio);
    const next = chunkTimedWordsToCues(timedWords, clipDuration, defWords);
    cuesRef.current = next;
    setCues(next);
    setSelectedCueId(null);
    setEditingTime(null);
    const factoryStyle = createDefaultCaptionStyle(aspectRatio, resolution.height);
    styleRef.current = factoryStyle;
    setStyle(factoryStyle);
    saveCaptionStyle(factoryStyle);
  };

  const handleUpdateCueText = (id: string, text: string) => {
    setCues((prev) => {
      const next = prev.map((c) => (c.id === id ? { ...c, text } : c));
      cuesRef.current = next;
      return next;
    });
  };

  const commitCueTimeInput = useCallback(
    (id: string, field: "start" | "end", raw: string) => {
      const parsed = parseTimestampInput(raw);
      if (parsed === null) return;

      const prev = cuesRef.current;
      const idx = prev.findIndex((c) => c.id === id);
      if (idx < 0) return;

      const current = prev[idx];
      const next = [...prev];

      if (field === "start") {
        const maxStart =
          clipDuration > 0
            ? Math.max(0, roundTimeValue(clipDuration - 0.1))
            : Number.POSITIVE_INFINITY;
        const nextStart = roundTimeValue(Math.min(maxStart, Math.max(0, parsed)));
        let nextEnd = current.end;
        if (nextEnd < roundTimeValue(nextStart + 0.1)) {
          const minRequired = roundTimeValue(nextStart + 0.1);
          nextEnd =
            clipDuration > 0
              ? roundTimeValue(Math.min(clipDuration, minRequired))
              : minRequired;
        }
        next[idx] = { ...current, start: nextStart, end: nextEnd };
      } else {
        const maxEnd =
          clipDuration > 0 ? roundTimeValue(clipDuration) : Number.POSITIVE_INFINITY;
        const minEnd = roundTimeValue(current.start + 0.1);
        const upperBound = Math.max(minEnd, maxEnd);
        const nextEnd = roundTimeValue(
          Math.min(upperBound, Math.max(minEnd, parsed))
        );
        next[idx] = { ...current, end: nextEnd };

        // Auto-cascade: snap the next cue's start to this cue's new end
        if (idx + 1 < next.length) {
          const nextCue = next[idx + 1];
          const cascadedStart = nextEnd;
          let cascadedEnd = nextCue.end;
          if (cascadedEnd <= roundTimeValue(cascadedStart + 0.1)) {
            const bumped = roundTimeValue(cascadedStart + 0.5);
            cascadedEnd =
              clipDuration > 0
                ? roundTimeValue(
                    Math.max(cascadedStart, Math.min(clipDuration, bumped))
                  )
                : bumped;
          }
          next[idx + 1] = {
            ...nextCue,
            start: cascadedStart,
            end: cascadedEnd,
          };
        }
      }

      cuesRef.current = next;
      setCues(next);
    },
    [clipDuration]
  );

  const handleSplitCue = (id: string) => {
    setSelectedCueId((curr) => (curr === id ? null : curr));
    setCues((prev) => {
      const idx = prev.findIndex((c) => c.id === id);
      if (idx < 0) return prev;
      const target = prev[idx];
      if (target.end - target.start < 0.2) return prev;
      const [a, b] = splitCaptionCue(target, clipDuration);
      const next = [...prev];
      next.splice(idx, 1, a, b);
      cuesRef.current = next;
      return next;
    });
  };

  const handleDeleteCue = (id: string) => {
    setSelectedCueId((curr) => (curr === id ? null : curr));
    setCues((prev) => {
      const next = prev.filter((c) => c.id !== id);
      cuesRef.current = next;
      return next;
    });
  };

  const handleInsertCueAfter = (idx: number) => {
    const newId = `cue-manual-${Date.now().toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 6)}`;

    setCues((prev) => {
      if (prev.length === 0) {
        const startVal = roundTimeValue(
          Math.max(0, Math.min(clipDuration > 0 ? Math.max(0, clipDuration - 0.5) : playhead, playhead))
        );
        const endVal = roundTimeValue(
          clipDuration > 0
            ? Math.min(clipDuration, startVal + 1.5)
            : startVal + 2.0
        );
        const firstCue: CustomCaptionCue = {
          id: newId,
          start: startVal,
          end: Math.max(roundTimeValue(startVal + 0.1), endVal),
          text: "New caption",
        };
        const next = [firstCue];
        cuesRef.current = next;
        return next;
      }

      const safeIdx = Math.max(0, Math.min(prev.length - 1, idx));
      const current = prev[safeIdx];
      const nextCue = prev[safeIdx + 1];
      const newStart = roundTimeValue(current.end);
      let newEnd: number;
      if (nextCue && nextCue.start > newStart + 0.2) {
        newEnd = roundTimeValue(nextCue.start);
      } else {
        newEnd = roundTimeValue(
          Math.min(
            clipDuration > 0 ? clipDuration : newStart + 2.0,
            newStart + 1.5
          )
        );
      }
      if (newEnd < roundTimeValue(newStart + 0.1)) {
        newEnd = roundTimeValue(newStart + 0.1);
      }

      const newCue: CustomCaptionCue = {
        id: newId,
        start: newStart,
        end: newEnd,
        text: "New caption",
      };

      const next = [...prev];
      next.splice(safeIdx + 1, 0, newCue);
      cuesRef.current = next;
      return next;
    });

    // Keep playback position and play/pause state untouched when inserting a new cue.
    pendingFocusCueIdRef.current = newId;
    if (!isPlaying) {
      setSelectedCueId(newId);
    }
  };

  // Pointer-events drag-to-reorder (reliable in Tauri WebView2 on Windows)
  const computeInsertIndex = useCallback((clientY: number): number => {
    const list = cuesRef.current;
    for (let i = 0; i < list.length; i++) {
      const el = cueRowRefs.current.get(list[i].id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        return i;
      }
    }
    return list.length;
  }, []);

  useEffect(() => {
    if (!isDragging) {
      if (autoScrollRafRef.current !== null) {
        cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
      document.body.style.cursor = "";
      return;
    }

    document.body.style.cursor = "grabbing";

    const updateFromPointerY = (clientY: number) => {
      const current = dragStateRef.current;
      if (!current) return;
      const nextInsert = computeInsertIndex(clientY);
      if (nextInsert !== current.insertIndex) {
        const updated = { ...current, insertIndex: nextInsert };
        dragStateRef.current = updated;
        setDragState(updated);
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      lastPointerYRef.current = e.clientY;
      updateFromPointerY(e.clientY);
    };

    const handlePointerUp = () => {
      const current = dragStateRef.current;
      dragStateRef.current = null;
      setDragState(null);
      if (!current) return;

      const { fromIndex, insertIndex } = current;
      let toIndex = insertIndex;
      if (toIndex > fromIndex) {
        toIndex -= 1;
      }
      if (toIndex !== fromIndex) {
        setCues((prev) => {
          if (
            fromIndex < 0 ||
            fromIndex >= prev.length ||
            toIndex < 0 ||
            toIndex >= prev.length
          ) {
            return prev;
          }
          const next = [...prev];
          const [moved] = next.splice(fromIndex, 1);
          next.splice(toIndex, 0, moved);
          cuesRef.current = next;
          return next;
        });
      }
    };

    const handlePointerCancel = () => {
      dragStateRef.current = null;
      setDragState(null);
    };

    const autoScrollStep = () => {
      const container = cuesListRef.current;
      if (container && dragStateRef.current) {
        const rect = container.getBoundingClientRect();
        const edge = 48;
        const py = lastPointerYRef.current;
        let delta = 0;
        if (py < rect.top + edge) {
          const intensity = Math.min(1, (rect.top + edge - py) / edge);
          delta = -Math.ceil(2 + intensity * 10);
        } else if (py > rect.bottom - edge) {
          const intensity = Math.min(1, (py - (rect.bottom - edge)) / edge);
          delta = Math.ceil(2 + intensity * 10);
        }
        if (delta !== 0) {
          const prevScroll = container.scrollTop;
          container.scrollTop += delta;
          if (container.scrollTop !== prevScroll) {
            updateFromPointerY(py);
          }
        }
      }
      autoScrollRafRef.current = requestAnimationFrame(autoScrollStep);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    autoScrollRafRef.current = requestAnimationFrame(autoScrollStep);

    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      if (autoScrollRafRef.current !== null) {
        cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
      document.body.style.cursor = "";
    };
  }, [isDragging, computeInsertIndex]);

  const handleGripPointerDown = (
    e: ReactPointerEvent<HTMLButtonElement>,
    cueId: string,
    idx: number
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    if (
      document.activeElement instanceof HTMLInputElement &&
      document.activeElement.dataset.cueTimeInput === "true"
    ) {
      document.activeElement.blur();
    }

    lastPointerYRef.current = e.clientY;
    const initial: CueDragState = {
      draggedId: cueId,
      fromIndex: idx,
      insertIndex: idx,
    };
    dragStateRef.current = initial;
    setDragState(initial);
  };

  // Layout math for live preview caption & safe area border
  const scale = stageSize.width / Math.max(1, resolution.width);
  const margins = useMemo(
    () => computeSafeMargins(resolution.width, resolution.height),
    [resolution.width, resolution.height]
  );

  const fittedActiveCue = useMemo(() => {
    if (!activeCue || activeCue.text.trim().length === 0) return null;
    return wrapAndFitCaptionCue(activeCue.text, style, resolution.width, resolution.height);
  }, [activeCue, style, resolution.width, resolution.height]);

  const verticalAlign = useMemo(
    () => computeVerticalAlignment(style.verticalPosition, resolution.height, margins.minMarginV),
    [style.verticalPosition, resolution.height, margins.minMarginV]
  );

  if (!pending || typeof document === "undefined") return null;

  const previewStageContainerStyle: CSSProperties =
    aspectRatio === "9:16" || aspectRatio === "9:16+cam"
      ? { aspectRatio: "9 / 16", height: "min(66vh, 620px)", maxWidth: "100%" }
      : aspectRatio === "1:1" || aspectRatio === "1:1+cam"
        ? { aspectRatio: "1 / 1", height: "min(56vh, 480px)", maxWidth: "100%" }
        : { aspectRatio: `${resolution.width} / ${resolution.height}`, width: "100%", maxHeight: "52vh" };

  const safeAreaStyle: CSSProperties = {
    left: `${(margins.marginL / resolution.width) * 100}%`,
    right: `${(margins.marginR / resolution.width) * 100}%`,
    top: `${(margins.minMarginV / resolution.height) * 100}%`,
    bottom: `${(margins.minMarginV / resolution.height) * 100}%`,
  };

  const renderCaptionOverlay = () => {
    if (!fittedActiveCue || fittedActiveCue.lines.length === 0) return null;

    const scaledFs = Math.max(8, fittedActiveCue.effectiveFontSize * scale);
    const scaledOutline = style.outlineWidth * scale;
    const scaledShadow = style.shadow * scale;
    const marginLPct = (margins.marginL / resolution.width) * 100;
    const marginRPct = (margins.marginR / resolution.width) * 100;

    const verticalPosStyle: CSSProperties =
      verticalAlign.mode === "center"
        ? { top: "50%", transform: "translateY(-50%)" }
        : verticalAlign.mode === "top"
          ? { top: `${(verticalAlign.marginVPx / resolution.height) * 100}%` }
          : { bottom: `${(verticalAlign.marginVPx / resolution.height) * 100}%` };

    const textStyle: CSSProperties = {
      fontFamily: fittedActiveCue.hasDevanagari
        ? '"Nirmala UI", "Inter", sans-serif'
        : '"Inter", sans-serif',
      fontSize: `${scaledFs.toFixed(2)}px`,
      fontWeight: style.bold ? 700 : 400,
      lineHeight: 1.24,
      color: style.textColor,
      textShadow: style.backgroundBox
        ? scaledShadow > 0.2
          ? `${scaledShadow.toFixed(2)}px ${scaledShadow.toFixed(2)}px ${(scaledShadow * 0.8).toFixed(2)}px rgba(0,0,0,0.85)`
          : undefined
        : buildOutlineTextShadow(scaledOutline, style.outlineColor, scaledShadow),
      backgroundColor: style.backgroundBox
        ? hexToRgba(style.backgroundColor, style.backgroundOpacity)
        : undefined,
      padding: style.backgroundBox
        ? `${Math.max(2, scaledFs * 0.14).toFixed(1)}px ${Math.max(5, scaledFs * 0.28).toFixed(1)}px`
        : undefined,
      borderRadius: style.backgroundBox ? `${Math.max(3, scaledFs * 0.16).toFixed(1)}px` : undefined,
      display: "inline-block",
      maxWidth: "100%",
      wordBreak: "break-word",
    };

    return (
      <div
        style={{
          position: "absolute",
          left: `${marginLPct}%`,
          right: `${marginRPct}%`,
          ...verticalPosStyle,
          pointerEvents: "none",
          textAlign: "center",
          zIndex: 20,
        }}
      >
        <div style={textStyle}>
          {fittedActiveCue.lines.map((line, i) => (
            <div key={i}>{line}</div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <section aria-label="Caption Studio" className="flex min-h-0 w-full flex-1 justify-center">
      {audioStreamUrl && (
        <audio
          ref={modalAudioRef}
          src={audioStreamUrl}
          preload="metadata"
          onEnded={() => setIsPlaying(false)}
        />
      )}

      <div className="caption-studio flex min-h-[740px] w-full max-w-[1740px] flex-col overflow-hidden rounded-3xl glass-capsule shadow-omnibar">
        {/* Minimal Top Header (close button only; section name lives in top nav) */}
        <div className="flex items-center justify-end border-b border-white/[0.08] px-5 py-3">
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close Studio"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/[0.1] bg-white/[0.05] text-zinc-300 transition-colors hover:bg-white/[0.14] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Three-Pane Body: Live Preview (Left) | Captions (Center) | Caption Style (Right) */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-hidden p-4 lg:grid-cols-[minmax(360px,430px)_minmax(0,1fr)_minmax(320px,360px)] xl:gap-5 xl:p-5">
          {/* Left Pane: Ratio-Matched Live Preview + Play/Scrubber directly beneath Safe Area */}
          <div className="flex flex-col gap-3 overflow-y-auto rounded-2xl border border-white/[0.08] bg-black/40 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-zinc-300">
                Live Ratio Preview
              </span>
              <div className="flex items-center gap-2">
                {frame && (
                  <button
                    type="button"
                    disabled={frameLoading}
                    onClick={() => void fetchFrameAt(startSec + playhead)}
                    title="Capture video frame at current playhead"
                    className="inline-flex items-center gap-1 rounded-full border border-white/[0.1] bg-white/[0.05] px-2.5 py-1 text-[11px] font-medium text-zinc-300 hover:border-white/25 hover:text-white disabled:opacity-50"
                  >
                    {frameLoading ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <RotateCcw className="h-3 w-3" />
                    )}
                    <span>Sync Frame</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowSafeArea((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    showSafeArea
                      ? "studio-selected-soft"
                      : "border-white/[0.1] bg-white/[0.05] text-zinc-300 hover:text-white"
                  }`}
                >
                  {showSafeArea ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                  <span>Safe Area</span>
                </button>
              </div>
            </div>

            {/* Ratio Frame Stage + Attached Play/Scrubber Directly Below */}
            <div className="flex flex-1 flex-col items-center justify-center gap-3.5 py-1">
              <div
                ref={stageRef}
                style={previewStageContainerStyle}
                className="relative overflow-hidden rounded-xl border border-white/[0.16] bg-[#07070B] shadow-2xl"
              >
                {(aspectRatio === "9:16+cam" || aspectRatio === "1:1+cam") && frame ? (
                  <canvas
                    ref={camCanvasRef}
                    width={360}
                    height={aspectRatio === "1:1+cam" ? 360 : 640}
                    className="h-full w-full object-contain"
                  />
                ) : frame ? (
                  <img
                    src={frame.data_url}
                    alt="Clip preview frame"
                    className="h-full w-full object-cover select-none"
                    draggable={false}
                  />
                ) : (
                  <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[#07070B] px-4 text-center">
                    {frameLoading ? (
                      <>
                        <Loader2 className="h-6 w-6 animate-spin studio-accent-text" />
                        <span className="text-[11px] text-zinc-400">Loading preview frame...</span>
                      </>
                    ) : (
                      <>
                        <div className="h-12 w-3/4 rounded-full bg-white/[0.06] blur-md" />
                        <span className="text-[11px] font-medium text-zinc-400">
                          {frameError ? "Audio / Timeline Preview" : "Audio Waveform Canvas"}
                        </span>
                      </>
                    )}
                  </div>
                )}

                {/* Safe Area Margin Border */}
                {showSafeArea && (
                  <div
                    style={safeAreaStyle}
                    className="caption-safe-area pointer-events-none absolute z-10 rounded-lg border border-dashed border-cyan-300/60"
                  >
                    <span className="absolute left-1.5 top-1 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-cyan-200">
                      SAFE AREA
                    </span>
                  </div>
                )}

                {/* Active Caption Cue Overlay */}
                {renderCaptionOverlay()}
              </div>

              {/* Scrubber & Play/Pause Controls directly beneath Safe Area preview */}
              <div className="w-full space-y-2 rounded-2xl border border-white/[0.08] bg-black/35 px-3.5 py-3">
                <div className="flex items-center font-mono text-xs">
                  <span className="font-semibold text-white tabular-nums">
                    {formatDurationDetailed(playhead)} / {formatDurationDetailed(clipDuration)}
                  </span>
                </div>

                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={togglePlayback}
                    aria-label={isPlaying ? "Pause preview" : "Play preview"}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white text-[#0A0A0F] transition-colors hover:bg-zinc-200"
                  >
                    {isPlaying ? (
                      <Pause className="h-4 w-4 fill-current" />
                    ) : (
                      <Play className="h-4 w-4 fill-current ml-0.5" />
                    )}
                  </button>

                  <input
                    type="range"
                    min={0}
                    max={clipDuration}
                    step={0.05}
                    value={Math.min(clipDuration, Math.max(0, playhead))}
                    onChange={(e) => {
                      setSelectedCueId(null);
                      setIsPlaying(false);
                      jumpToPlayhead(parseFloat(e.target.value));
                    }}
                    aria-label="Caption preview scrubber"
                    style={{
                      background: `linear-gradient(to right, var(--studio-accent) ${(playhead / Math.max(0.1, clipDuration)) * 100}%, rgba(255,255,255,0.2) ${(playhead / Math.max(0.1, clipDuration)) * 100}%)`,
                    }}
                    className="mono-slider-lg flex-1 rounded-full"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Center Pane: Larger Caption Cues List */}
          <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
            <div
              ref={cuesListRef}
              className={`min-h-[240px] flex-1 space-y-3 overflow-y-auto pr-1 ${
                dragState ? "select-none" : ""
              }`}
            >
              {cues.length === 0 ? (
                <div className="flex h-full min-h-[200px] flex-col items-center justify-center rounded-2xl border border-dashed border-white/[0.12] bg-black/25 p-6 text-center">
                  <p className="text-sm font-medium text-zinc-300">
                    No caption cues in this clip range.
                  </p>
                  <button
                    type="button"
                    onClick={() => handleInsertCueAfter(0)}
                    className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.06] px-3 text-xs font-medium text-zinc-200 hover:border-white/25 hover:text-white"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>Add Cue</span>
                  </button>
                </div>
              ) : (
                cues.map((cue, idx) => {
                  const isActive =
                    activeCue?.id === cue.id ||
                    (!isPlaying && selectedCueId === cue.id);
                  const isDragged = dragState?.draggedId === cue.id;
                  const showDropBefore =
                    dragState !== null &&
                    dragState.insertIndex === idx &&
                    dragState.insertIndex !== dragState.fromIndex &&
                    dragState.insertIndex !== dragState.fromIndex + 1;
                  const showDropAfter =
                    dragState !== null &&
                    idx === cues.length - 1 &&
                    dragState.insertIndex === cues.length &&
                    dragState.fromIndex !== cues.length - 1;

                  const isEditingStart =
                    editingTime?.cueId === cue.id && editingTime.field === "start";
                  const isEditingEnd =
                    editingTime?.cueId === cue.id && editingTime.field === "end";

                  return (
                    <div
                      key={cue.id}
                      ref={(node) => {
                        if (node) cueRowRefs.current.set(cue.id, node);
                        else cueRowRefs.current.delete(cue.id);
                      }}
                      onClick={() => {
                        if (dragStateRef.current) return;
                        setSelectedCueId(cue.id);
                        setIsPlaying(false);
                        jumpToPlayhead(cue.start);
                      }}
                      className={`relative cursor-pointer rounded-2xl border p-4 transition-colors ${
                        isDragged
                          ? "z-10 scale-[1.01] border-cyan-400/70 bg-cyan-500/[0.12] opacity-80 ring-1 ring-cyan-400/60"
                          : isActive
                            ? "border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)]"
                            : dragState
                              ? "border-white/[0.08] bg-black/30"
                              : "border-white/[0.08] bg-black/30 hover:border-white/20"
                      }`}
                    >
                      {showDropBefore && (
                        <div className="pointer-events-none absolute -top-[5px] left-1 right-1 z-30 flex items-center">
                          <span className="h-2 w-2 rounded-full bg-cyan-300 shadow-[0_0_6px_rgba(34,211,238,0.95)]" />
                          <span className="h-[2px] flex-1 rounded-full bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.95)]" />
                        </div>
                      )}
                      {showDropAfter && (
                        <div className="pointer-events-none absolute -bottom-[5px] left-1 right-1 z-30 flex items-center">
                          <span className="h-2 w-2 rounded-full bg-cyan-300 shadow-[0_0_6px_rgba(34,211,238,0.95)]" />
                          <span className="h-[2px] flex-1 rounded-full bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.95)]" />
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2.5">
                        <div className="flex flex-wrap items-center gap-2.5">
                          <button
                            type="button"
                            onPointerDown={(e) => handleGripPointerDown(e, cue.id, idx)}
                            onClick={(e) => e.stopPropagation()}
                            title="Drag to reorder cue"
                            aria-label={`Drag to reorder cue #${idx + 1}`}
                            className="flex h-7 w-6 shrink-0 touch-none select-none cursor-grab items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/[0.08] hover:text-zinc-200 active:cursor-grabbing active:text-cyan-300"
                          >
                            <GripVertical className="h-4 w-4" />
                          </button>

                          <span className="font-mono text-xs font-semibold text-zinc-300">
                            #{idx + 1}
                          </span>
                          <span className="rounded-full bg-white/[0.06] px-3 py-1 font-mono text-xs text-zinc-200 tabular-nums">
                            {formatDurationDetailed(cue.start)} – {formatDurationDetailed(cue.end)}
                          </span>

                          <div
                            className="flex items-center gap-2 font-mono text-xs"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <label className="flex items-center gap-1.5 text-zinc-300 font-medium">
                              <span>Start</span>
                              <input
                                type="text"
                                inputMode="decimal"
                                data-cue-time-input="true"
                                value={
                                  isEditingStart
                                    ? editingTime.draft
                                    : formatTimeInputValue(cue.start)
                                }
                                onFocus={(e) => {
                                  const liveCue =
                                    cuesRef.current.find((c) => c.id === cue.id) ?? cue;
                                  setEditingTime({
                                    cueId: cue.id,
                                    field: "start",
                                    draft: formatTimeInputValue(liveCue.start),
                                  });
                                  e.currentTarget.select();
                                }}
                                onChange={(e) =>
                                  setEditingTime({
                                    cueId: cue.id,
                                    field: "start",
                                    draft: e.target.value,
                                  })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    skipBlurCommitRef.current = true;
                                    commitCueTimeInput(
                                      cue.id,
                                      "start",
                                      e.currentTarget.value
                                    );
                                    setEditingTime(null);
                                    e.currentTarget.blur();
                                  } else if (e.key === "Escape") {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    skipBlurCommitRef.current = true;
                                    setEditingTime(null);
                                    e.currentTarget.blur();
                                  }
                                }}
                                onBlur={(e) => {
                                  if (skipBlurCommitRef.current) {
                                    skipBlurCommitRef.current = false;
                                    return;
                                  }
                                  commitCueTimeInput(
                                    cue.id,
                                    "start",
                                    e.currentTarget.value
                                  );
                                  setEditingTime((curr) =>
                                    curr && curr.cueId === cue.id && curr.field === "start"
                                      ? null
                                      : curr
                                  );
                                }}
                                placeholder="0.0"
                                title="Seconds (e.g. 2.6, 10.25) or MM:SS (e.g. 0:12.5). Enter to apply, Esc to cancel."
                                className="w-[88px] rounded-xl border border-white/[0.14] bg-black/50 px-2.5 py-1.5 text-sm font-semibold text-white tabular-nums focus:border-[var(--studio-accent-border)] focus:outline-none"
                              />
                            </label>
                            <label className="flex items-center gap-1.5 text-zinc-300 font-medium">
                              <span>End</span>
                              <input
                                type="text"
                                inputMode="decimal"
                                data-cue-time-input="true"
                                value={
                                  isEditingEnd
                                    ? editingTime.draft
                                    : formatTimeInputValue(cue.end)
                                }
                                onFocus={(e) => {
                                  const liveCue =
                                    cuesRef.current.find((c) => c.id === cue.id) ?? cue;
                                  setEditingTime({
                                    cueId: cue.id,
                                    field: "end",
                                    draft: formatTimeInputValue(liveCue.end),
                                  });
                                  e.currentTarget.select();
                                }}
                                onChange={(e) =>
                                  setEditingTime({
                                    cueId: cue.id,
                                    field: "end",
                                    draft: e.target.value,
                                  })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    skipBlurCommitRef.current = true;
                                    commitCueTimeInput(
                                      cue.id,
                                      "end",
                                      e.currentTarget.value
                                    );
                                    setEditingTime(null);
                                    e.currentTarget.blur();
                                  } else if (e.key === "Escape") {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    skipBlurCommitRef.current = true;
                                    setEditingTime(null);
                                    e.currentTarget.blur();
                                  }
                                }}
                                onBlur={(e) => {
                                  if (skipBlurCommitRef.current) {
                                    skipBlurCommitRef.current = false;
                                    return;
                                  }
                                  commitCueTimeInput(
                                    cue.id,
                                    "end",
                                    e.currentTarget.value
                                  );
                                  setEditingTime((curr) =>
                                    curr && curr.cueId === cue.id && curr.field === "end"
                                      ? null
                                      : curr
                                  );
                                }}
                                placeholder="0.0"
                                title="Seconds (e.g. 4.8, 10.25) or MM:SS (e.g. 0:12.5). Cascades to next cue start. Enter to apply, Esc to cancel."
                                className="w-[88px] rounded-xl border border-white/[0.14] bg-black/50 px-2.5 py-1.5 text-sm font-semibold text-white tabular-nums focus:border-[var(--studio-accent-border)] focus:outline-none"
                              />
                            </label>
                          </div>
                        </div>

                        <div
                          className="flex items-center gap-1.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => handleInsertCueAfter(idx)}
                            title="Insert new cue below"
                            aria-label={`Add cue after #${idx + 1}`}
                            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.06] px-3 text-xs font-medium text-zinc-200 hover:border-white/25 hover:text-white"
                          >
                            <Plus className="h-3.5 w-3.5" />
                            <span>Add Cue</span>
                          </button>
                          <button
                            type="button"
                            disabled={cue.end - cue.start < 0.2}
                            onClick={() => handleSplitCue(cue.id)}
                            title="Split cue into two"
                            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.06] px-3 text-xs font-medium text-zinc-200 hover:border-white/25 hover:text-white disabled:opacity-40"
                          >
                            <Scissors className="h-3.5 w-3.5" />
                            <span>Split</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteCue(cue.id)}
                            title="Delete cue"
                            aria-label={`Delete cue #${idx + 1}`}
                            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.06] px-3 text-xs font-medium text-zinc-300 hover:border-rose-400/50 hover:bg-rose-500/15 hover:text-rose-200"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span>Delete</span>
                          </button>
                        </div>
                      </div>

                      <textarea
                        ref={(node) => {
                          if (node) cueTextareaRefs.current.set(cue.id, node);
                          else cueTextareaRefs.current.delete(cue.id);
                        }}
                        rows={2}
                        value={cue.text}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedCueId(cue.id);
                          setIsPlaying(false);
                          jumpToPlayhead(cue.start);
                        }}
                        onChange={(e) => handleUpdateCueText(cue.id, e.target.value)}
                        placeholder="Caption text..."
                        className="mt-3 w-full resize-none rounded-xl border border-white/[0.09] bg-black/45 px-4 py-3 text-[17px] leading-relaxed text-[#F5F5FA] placeholder:text-zinc-500 focus:border-[var(--studio-accent-border)] focus:outline-none"
                      />
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Right Pane: Caption Style Controls */}
          <div className="flex flex-col gap-3.5 overflow-y-auto rounded-2xl border border-white/[0.08] bg-black/35 p-4">
            <div className="space-y-1 border-b border-white/[0.07] pb-3">
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-wider text-zinc-200">
                <Sliders className="h-3.5 w-3.5 studio-accent-text" />
                <span>Caption Style</span>
              </span>
              <p className="font-mono text-[10px] text-zinc-400">
                Font: Inter (Auto-clamped to Safe Area)
              </p>
            </div>

            <div className="flex flex-col gap-3">
              {/* Font Size + Bold */}
              <div className="flex items-center gap-2.5 rounded-xl border border-white/[0.07] bg-black/30 px-3 py-2.5">
                <span className="w-12 shrink-0 text-xs text-zinc-300">Size</span>
                <input
                  type="range"
                  min={fontBounds.min}
                  max={fontBounds.max}
                  step={1}
                  value={Math.min(fontBounds.max, Math.max(fontBounds.min, style.fontSize))}
                  onChange={(e) =>
                    updateStyle((s) => ({ ...s, fontSize: parseInt(e.target.value, 10) }))
                  }
                  className="mono-slider flex-1"
                />
                <span className="w-10 text-right font-mono text-xs text-white tabular-nums">
                  {style.fontSize}px
                </span>
                <button
                  type="button"
                  onClick={() => updateStyle((s) => ({ ...s, bold: !s.bold }))}
                  title={style.bold ? "Bold: ON" : "Bold: OFF"}
                  aria-label="Toggle Bold"
                  aria-pressed={style.bold}
                  className={`flex h-7 w-7 items-center justify-center font-bold text-[16px] leading-none transition-colors ${
                    style.bold
                      ? "studio-accent-text hover:opacity-85"
                      : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  B
                </button>
              </div>

              {/* Vertical Position */}
              <div className="space-y-2 rounded-xl border border-white/[0.07] bg-black/30 px-3 py-2.5">
                <div className="flex items-center gap-2.5">
                  <span className="w-12 shrink-0 text-xs text-zinc-300">Pos Y</span>
                  <input
                    type="range"
                    min={8}
                    max={92}
                    step={1}
                    value={style.verticalPosition}
                    onChange={(e) =>
                      updateStyle((s) => ({
                        ...s,
                        verticalPosition: parseInt(e.target.value, 10),
                      }))
                    }
                    className="mono-slider flex-1"
                  />
                </div>
                <div className="flex items-center justify-end gap-1.5">
                  {[
                    { label: "Top", val: 14 },
                    { label: "Mid", val: 50 },
                    { label: "Bot", val: 84 },
                  ].map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() =>
                        updateStyle((s) => ({ ...s, verticalPosition: preset.val }))
                      }
                      className={`rounded-full px-2.5 py-0.5 font-mono text-[11px] ${
                        Math.abs(style.verticalPosition - preset.val) < 3
                          ? "studio-selected font-semibold"
                          : "bg-white/[0.05] text-zinc-400 hover:text-white"
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Text Color (Custom Color Picker Only) */}
              <div className="space-y-2 rounded-xl border border-white/[0.07] bg-black/30 px-3 py-2.5">
                <span className="block text-xs font-medium text-zinc-300">Text Color</span>
                <label
                  title="Pick any custom caption text color"
                  className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-white/[0.12] bg-white/[0.05] px-3 transition-colors hover:border-white/25 hover:bg-white/[0.1]"
                >
                  <span className="flex items-center gap-2 text-xs font-medium text-[#F5F5FA]">
                    <span
                      className="h-4 w-4 shrink-0 rounded-full border border-white/35 shadow-sm"
                      style={{
                        background:
                          "conic-gradient(from 0deg, #ff4d4d, #facc15, #4ade80, #22d3ee, #6366f1, #f472b6, #ff4d4d)",
                      }}
                    />
                    <span>Custom Color</span>
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span
                      className="h-4 w-4 rounded-md border border-white/30"
                      style={{ backgroundColor: style.textColor }}
                    />
                    <span className="font-mono text-[11px] font-semibold uppercase text-zinc-200 tabular-nums">
                      {style.textColor.toUpperCase()}
                    </span>
                  </span>
                  <input
                    type="color"
                    value={style.textColor}
                    onChange={(e) =>
                      updateStyle((s) => ({ ...s, textColor: e.target.value.toUpperCase() }))
                    }
                    aria-label="Custom text color"
                    className="sr-only"
                  />
                </label>
              </div>

              {/* Outline Width */}
              <div className="flex items-center gap-2.5 rounded-xl border border-white/[0.07] bg-black/30 px-3 py-2.5">
                <span className="w-12 shrink-0 text-xs text-zinc-300">Outline</span>
                <input
                  type="range"
                  min={0}
                  max={10}
                  step={0.5}
                  value={style.outlineWidth}
                  onChange={(e) =>
                    updateStyle((s) => ({ ...s, outlineWidth: parseFloat(e.target.value) }))
                  }
                  className="mono-slider flex-1"
                />
                <span className="w-8 text-right font-mono text-xs text-white tabular-nums">
                  {style.outlineWidth}
                </span>
              </div>

              {/* Shadow */}
              <div className="flex items-center gap-2.5 rounded-xl border border-white/[0.07] bg-black/30 px-3 py-2.5">
                <span className="w-12 shrink-0 text-xs text-zinc-300">Shadow</span>
                <input
                  type="range"
                  min={0}
                  max={8}
                  step={0.5}
                  value={style.shadow}
                  onChange={(e) =>
                    updateStyle((s) => ({ ...s, shadow: parseFloat(e.target.value) }))
                  }
                  className="mono-slider flex-1"
                />
                <span className="w-8 text-right font-mono text-xs text-white tabular-nums">
                  {style.shadow}
                </span>
              </div>

              {/* Background Box */}
              <div className="space-y-2 rounded-xl border border-white/[0.07] bg-black/30 px-3 py-2.5">
                <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
                  <input
                    type="checkbox"
                    checked={style.backgroundBox}
                    onChange={(e) =>
                      updateStyle((s) => ({ ...s, backgroundBox: e.target.checked }))
                    }
                  />
                  <span>Box</span>
                </label>
                {style.backgroundBox && (
                  <div className="flex items-center gap-2.5">
                    <input
                      type="color"
                      value={style.backgroundColor}
                      onChange={(e) =>
                        updateStyle((s) => ({
                          ...s,
                          backgroundColor: e.target.value.toUpperCase(),
                        }))
                      }
                      aria-label="Background box color"
                      className="h-6 w-7 shrink-0 cursor-pointer rounded border border-white/20 bg-transparent p-0"
                    />
                    <input
                      type="range"
                      min={0.15}
                      max={0.95}
                      step={0.05}
                      value={style.backgroundOpacity}
                      onChange={(e) =>
                        updateStyle((s) => ({
                          ...s,
                          backgroundOpacity: parseFloat(e.target.value),
                        }))
                      }
                      className="mono-slider flex-1"
                    />
                    <span className="w-9 text-right font-mono text-xs text-zinc-200 tabular-nums">
                      {Math.round(style.backgroundOpacity * 100)}%
                    </span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {exportBlocked && (
          <p role="status" className="px-6 py-2 text-center text-xs studio-accent-text">
            Export unlocks when processing finishes. You can close Studio and reopen this draft in the same session.
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-white/[0.08] px-6 py-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onCancel}
              className="rounded-full border border-white/[0.12] bg-white/[0.05] px-4 py-2 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[0.1]"
            >
              Close
            </button>
            <button
              type="button"
              onClick={handleResetToAuto}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.05] px-4 py-2 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[0.12]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset to Auto</span>
            </button>
            <button
              type="button"
              disabled={exportBlocked}
              onClick={() => onExportWithoutCaptions(pending)}
              className="disabled:opacity-40 disabled:cursor-not-allowed rounded-full border border-white/[0.14] bg-white/[0.08] px-4 py-2 text-xs font-semibold text-[#F5F5FA] transition-colors hover:bg-white/[0.16]"
            >
              Export Without Captions
            </button>
            <button
              type="button"
              disabled={exportBlocked}
              onClick={() =>
                onExportWithCaptions(
                  pending,
                  cues
                    .filter((c) => c.text.trim().length > 0)
                    .map((c) => clampCueTiming(c, clipDuration)),
                  style
                )
              }
              className="disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1.5 rounded-full studio-accent-pill px-5 py-2 text-xs font-semibold transition-transform hover:scale-[1.02]"
            >
              <Clapperboard className="h-3.5 w-3.5" />
              <span>Export Clip with Captions</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
