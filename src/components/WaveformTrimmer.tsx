import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { ZoomIn, ZoomOut } from "lucide-react";
import { formatSeconds } from "../types";

const BAR_COUNT = 148;
const MIN_CLIP_DURATION = 1.0;
const MAX_CACHE_ENTRIES = 80;
const waveformCache = new Map<string, number[]>();

function cacheGet(key: string): number[] | undefined {
  const val = waveformCache.get(key);
  if (!val) return undefined;
  // Refresh insertion order for lightweight LRU behavior.
  waveformCache.delete(key);
  waveformCache.set(key, val);
  return val;
}

function cacheSet(key: string, bars: number[]) {
  if (waveformCache.has(key)) {
    waveformCache.delete(key);
  } else if (waveformCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = waveformCache.keys().next().value;
    if (oldest !== undefined) {
      waveformCache.delete(oldest);
    }
  }
  waveformCache.set(key, bars);
}

function roundTenth(val: number): number {
  return Math.round(val * 10) / 10;
}

function computeDefaultView(
  clipStart: number,
  clipEnd: number,
  curStart: number,
  curEnd: number,
  ceiling: number
): { start: number; end: number } {
  const baseDur = Math.max(1, clipEnd - clipStart);
  const pad = Math.min(45, Math.max(10, baseDur * 0.45));
  const lo = Math.min(clipStart, curStart);
  const hi = Math.max(clipEnd, curEnd);
  let start = Math.max(0, lo - pad);
  let end = Math.min(ceiling, hi + pad);
  if (end - start < 8) {
    const mid = (start + end) / 2;
    start = Math.max(0, mid - 4);
    end = Math.min(ceiling, start + 8);
    start = Math.max(0, end - 8);
  }
  return { start, end };
}

function formatSpanLabel(spanSec: number): string {
  const rounded = Math.max(1, Math.round(spanSec));
  if (rounded < 60) return `${rounded}s`;
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

interface WaveformTrimmerProps {
  clipId: string;
  clipStartSec: number;
  clipEndSec: number;
  startSec: number;
  endSec: number;
  mediaCeiling: number;
  hasAudioLoaded: boolean;
  isActiveCard: boolean;
  playheadSec: number;
  onTrimChange: (nextStartDelta: number, nextEndDelta: number) => void;
  onScrubAudio: (clipId: string, targetSec: number) => void;
  onResetPlayhead?: (clipId: string, targetSec: number) => void;
}

type DragMode = "left" | "right" | "scrub" | "pan" | null;

const PAN_CLICK_THRESHOLD_PX = 4;

export function WaveformTrimmer({
  clipId,
  clipStartSec,
  clipEndSec,
  startSec,
  endSec,
  mediaCeiling,
  hasAudioLoaded,
  isActiveCard,
  playheadSec,
  onTrimChange,
  onScrubAudio,
  onResetPlayhead,
}: WaveformTrimmerProps) {
  const safeCeiling = Math.max(
    endSec + 1,
    clipEndSec + 1,
    mediaCeiling > 0 ? mediaCeiling : clipEndSec + 60
  );

  const [view, setView] = useState<{ start: number; end: number }>(() =>
    computeDefaultView(clipStartSec, clipEndSec, startSec, endSec, safeCeiling)
  );
  const [bars, setBars] = useState<number[]>(() => new Array(BAR_COUNT).fill(0));
  const [loading, setLoading] = useState(false);
  const [dragMode, setDragMode] = useState<DragMode>(null);
  const [hoverZone, setHoverZone] = useState<"dark" | "selection" | null>(null);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const prevClipKeyRef = useRef<string>(`${clipId}|${clipStartSec}|${clipEndSec}`);
  const prevTrimBoundsRef = useRef<{ startSec: number; endSec: number; safeCeiling: number }>({
    startSec,
    endSec,
    safeCeiling,
  });
  const panStateRef = useRef<{
    startClientX: number;
    initialViewStart: number;
    initialViewEnd: number;
    moved: boolean;
  } | null>(null);
  const lastScrubSecRef = useRef<number | null>(null);

  // Reset zoomed window when switching clips.
  useEffect(() => {
    const key = `${clipId}|${clipStartSec}|${clipEndSec}`;
    if (prevClipKeyRef.current !== key) {
      prevClipKeyRef.current = key;
      prevTrimBoundsRef.current = { startSec, endSec, safeCeiling };
      setView(computeDefaultView(clipStartSec, clipEndSec, startSec, endSec, safeCeiling));
    }
  }, [clipId, clipStartSec, clipEndSec, startSec, endSec, safeCeiling]);

  // If handles were reset or moved outside the visible range while not dragging, gently fit them back in view.
  // Never snap back when releasing a pan gesture (only react to actual trim/ceiling changes).
  useEffect(() => {
    if (dragMode !== null) {
      prevTrimBoundsRef.current = { startSec, endSec, safeCeiling };
      return;
    }
    const prevBounds = prevTrimBoundsRef.current;
    const boundsChanged =
      prevBounds.startSec !== startSec ||
      prevBounds.endSec !== endSec ||
      prevBounds.safeCeiling !== safeCeiling;
    prevTrimBoundsRef.current = { startSec, endSec, safeCeiling };
    if (!boundsChanged) return;

    setView((prev) => {
      if (startSec >= prev.start && endSec <= prev.end) {
        return prev;
      }
      const span = Math.max(12, prev.end - prev.start);
      const pad = Math.min(30, Math.max(6, span * 0.15));
      const nextStart = Math.max(0, Math.min(prev.start, startSec - pad));
      const nextEnd = Math.min(safeCeiling, Math.max(prev.end, endSec + pad));
      return { start: nextStart, end: Math.max(nextStart + 4, nextEnd) };
    });
  }, [startSec, endSec, safeCeiling, dragMode]);

  const viewSpan = Math.max(1, view.end - view.start);
  const minZoomSpan = Math.max(4, Math.min(Math.max(1, endSec - startSec) + 2, 12));
  const maxZoomSpan = Math.min(safeCeiling, Math.max((clipEndSec - clipStartSec) * 8, 360));

  const applyZoom = useCallback(
    (factor: number, anchorSec?: number) => {
      setView((prev) => {
        const curSpan = Math.max(1, prev.end - prev.start);
        const targetSpan = Math.max(
          minZoomSpan,
          Math.min(maxZoomSpan, curSpan * factor)
        );
        const selCenter = (startSec + endSec) / 2;
        const center = anchorSec !== undefined ? anchorSec : selCenter;
        let nextStart = center - targetSpan / 2;
        let nextEnd = nextStart + targetSpan;
        if (nextStart < 0) {
          nextStart = 0;
          nextEnd = Math.min(safeCeiling, targetSpan);
        }
        if (nextEnd > safeCeiling) {
          nextEnd = safeCeiling;
          nextStart = Math.max(0, safeCeiling - targetSpan);
        }
        return { start: nextStart, end: Math.max(nextStart + 2, nextEnd) };
      });
    },
    [endSec, maxZoomSpan, minZoomSpan, safeCeiling, startSec]
  );

  // Fetch real waveform bars from FFmpeg whenever view window or clip changes (never on handle drag).
  useEffect(() => {
    if (!hasAudioLoaded) {
      setBars(new Array(BAR_COUNT).fill(0));
      setLoading(false);
      return;
    }

    const qStart = Math.round(view.start * 10) / 10;
    const qEnd = Math.round(view.end * 10) / 10;
    const cacheKey = `${clipId}|${Math.round(safeCeiling)}|${qStart}|${qEnd}|${BAR_COUNT}`;
    const cached = cacheGet(cacheKey);
    if (cached) {
      setBars(cached);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      invoke<number[]>("get_audio_waveform_window", {
        startSec: qStart,
        endSec: qEnd,
        bars: BAR_COUNT,
      })
        .then((res) => {
          if (cancelled) return;
          const normalized =
            Array.isArray(res) && res.length > 0 ? res : new Array(BAR_COUNT).fill(0);
          cacheSet(cacheKey, normalized);
          setBars(normalized);
          setLoading(false);
        })
        .catch(() => {
          if (cancelled) return;
          setBars(new Array(BAR_COUNT).fill(0));
          setLoading(false);
        });
    }, 80);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hasAudioLoaded, clipId, safeCeiling, view.start, view.end]);

  const timeToPct = useCallback(
    (sec: number) => {
      const pct = ((sec - view.start) / viewSpan) * 100;
      return Math.max(0, Math.min(100, pct));
    },
    [view.start, viewSpan]
  );

  const clientXToTime = useCallback(
    (clientX: number) => {
      const el = trackRef.current;
      if (!el) return startSec;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return startSec;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return view.start + ratio * viewSpan;
    },
    [startSec, view.start, viewSpan]
  );

  const applyPointerUpdate = useCallback(
    (mode: DragMode, clientX: number) => {
      if (!mode) return;
      const targetSec = clientXToTime(clientX);
      if (mode === "left") {
        const clamped = Math.max(0, Math.min(endSec - MIN_CLIP_DURATION, targetSec));
        const nextStart = roundTenth(clamped);
        onTrimChange(
          roundTenth(nextStart - clipStartSec),
          roundTenth(endSec - clipEndSec)
        );
      } else if (mode === "right") {
        const clamped = Math.max(
          startSec + MIN_CLIP_DURATION,
          Math.min(safeCeiling, targetSec)
        );
        const nextEnd = roundTenth(clamped);
        onTrimChange(
          roundTenth(startSec - clipStartSec),
          roundTenth(nextEnd - clipEndSec)
        );
      } else if (mode === "scrub" && hasAudioLoaded) {
        const clamped = Math.max(startSec, Math.min(endSec, roundTenth(targetSec)));
        if (lastScrubSecRef.current !== clamped) {
          lastScrubSecRef.current = clamped;
          onScrubAudio(clipId, clamped);
        }
      }
    },
    [
      clientXToTime,
      clipEndSec,
      clipId,
      clipStartSec,
      endSec,
      hasAudioLoaded,
      onScrubAudio,
      onTrimChange,
      safeCeiling,
      startSec,
    ]
  );

  const startHandleDrag =
    (mode: "left" | "right") => (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      e.preventDefault();
      e.stopPropagation();
      setDragMode(mode);
      e.currentTarget.setPointerCapture(e.pointerId);
      applyPointerUpdate(mode, e.clientX);
    };

  const handleTrackPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    e.stopPropagation();
    const targetSec = clientXToTime(e.clientX);
    const isDarkArea = targetSec < startSec || targetSec > endSec;

    if (isDarkArea) {
      panStateRef.current = {
        startClientX: e.clientX,
        initialViewStart: view.start,
        initialViewEnd: view.end,
        moved: false,
      };
      setDragMode("pan");
      setHoverZone("dark");
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    lastScrubSecRef.current = null;
    setDragMode("scrub");
    setHoverZone("selection");
    e.currentTarget.setPointerCapture(e.pointerId);
    applyPointerUpdate("scrub", e.clientX);
  };

  const moveDrag = (e: ReactPointerEvent<HTMLElement>) => {
    if (!dragMode) {
      const targetSec = clientXToTime(e.clientX);
      setHoverZone(targetSec < startSec || targetSec > endSec ? "dark" : "selection");
      return;
    }
    e.preventDefault();
    if (dragMode === "pan") {
      const pan = panStateRef.current;
      const el = trackRef.current;
      if (!pan || !el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const dx = e.clientX - pan.startClientX;
      if (!pan.moved && Math.abs(dx) > PAN_CLICK_THRESHOLD_PX) {
        pan.moved = true;
      }
      if (pan.moved) {
        const span = Math.max(1, pan.initialViewEnd - pan.initialViewStart);
        const maxStart = Math.max(0, safeCeiling - span);
        const deltaSec = -(dx / rect.width) * span;
        const nextStart = Math.max(0, Math.min(maxStart, pan.initialViewStart + deltaSec));
        const nextEnd = Math.min(safeCeiling, nextStart + span);
        setView({ start: nextStart, end: nextEnd });
      }
      return;
    }
    applyPointerUpdate(dragMode, e.clientX);
  };

  const finishDrag = (e: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    if (!dragMode) return;
    e.preventDefault();
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const finishedMode = dragMode;
    const pan = panStateRef.current;
    panStateRef.current = null;
    lastScrubSecRef.current = null;
    setDragMode(null);

    if (finishedMode === "pan" && !cancelled && pan && !pan.moved && hasAudioLoaded) {
      if (onResetPlayhead) {
        onResetPlayhead(clipId, startSec);
      } else {
        onScrubAudio(clipId, startSec);
      }
    }
  };

  const endDrag = (e: ReactPointerEvent<HTMLElement>) => finishDrag(e, false);
  const cancelDrag = (e: ReactPointerEvent<HTMLElement>) => finishDrag(e, true);

  const handleTrackWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    if (Math.abs(e.deltaY) < 4) return;
    e.preventDefault();
    const anchor = clientXToTime(e.clientX);
    applyZoom(e.deltaY > 0 ? 1.25 : 0.8, anchor);
  };

  const handleHandleKeyDown =
    (side: "left" | "right") => (e: ReactKeyboardEvent<HTMLButtonElement>) => {
      const step = e.shiftKey ? 2.0 : 0.5;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const delta = e.key === "ArrowRight" ? step : -step;
      if (side === "left") {
        const nextStart = roundTenth(
          Math.max(0, Math.min(endSec - MIN_CLIP_DURATION, startSec + delta))
        );
        onTrimChange(
          roundTenth(nextStart - clipStartSec),
          roundTenth(endSec - clipEndSec)
        );
      } else {
        const nextEnd = roundTenth(
          Math.max(startSec + MIN_CLIP_DURATION, Math.min(safeCeiling, endSec + delta))
        );
        onTrimChange(
          roundTenth(startSec - clipStartSec),
          roundTenth(nextEnd - clipEndSec)
        );
      }
    };

  const rawLeftPct = ((startSec - view.start) / viewSpan) * 100;
  const rawRightPct = ((endSec - view.start) / viewSpan) * 100;
  const leftPct = timeToPct(startSec);
  const rightPct = timeToPct(endSec);
  const selectionVisible = rawRightPct > 0 && rawLeftPct < 100;
  const leftHandleVisible = dragMode === "left" || (rawLeftPct >= -0.5 && rawLeftPct <= 100.5);
  const rightHandleVisible = dragMode === "right" || (rawRightPct >= -0.5 && rawRightPct <= 100.5);
  const selectionWidthPct = Math.max(0.2, rightPct - leftPct);
  const showPlayhead =
    isActiveCard && playheadSec >= view.start && playheadSec <= view.end;
  const playheadPct = timeToPct(playheadSec);

  const trackCursorClass =
    dragMode === "pan"
      ? "cursor-grabbing"
      : dragMode === "left" || dragMode === "right"
        ? "cursor-ew-resize"
        : dragMode === "scrub"
          ? "cursor-crosshair"
          : hoverZone === "dark"
            ? "cursor-grab"
            : "cursor-crosshair";

  const ticks = useMemo(() => {
    const count = 5;
    return Array.from({ length: count }, (_, idx) => {
      const frac = idx / (count - 1);
      return {
        frac,
        sec: view.start + frac * viewSpan,
      };
    });
  }, [view.start, viewSpan]);

  const canZoomIn = viewSpan > minZoomSpan + 0.5;
  const canZoomOut = viewSpan < maxZoomSpan - 0.5;

  return (
    <div className="space-y-2 select-none">
      {/* Compact monochrome zoom bar */}
      <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
        <span className="text-white/55">
          Drag edges to trim · Drag sides to pan · Click sides to reset
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!canZoomOut}
            onClick={() => applyZoom(1.45)}
            title="Zoom out waveform"
            aria-label="Zoom out waveform"
            className="flex h-6 w-6 items-center justify-center rounded border border-white/20 bg-black text-white transition-colors hover:bg-white hover:text-black disabled:opacity-30 disabled:pointer-events-none"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <span className="min-w-[46px] text-center text-[11px] tabular-nums text-white/75">
            {formatSpanLabel(viewSpan)}
          </span>
          <button
            type="button"
            disabled={!canZoomIn}
            onClick={() => applyZoom(0.68)}
            title="Zoom in waveform"
            aria-label="Zoom in waveform"
            className="flex h-6 w-6 items-center justify-center rounded border border-white/20 bg-black text-white transition-colors hover:bg-white hover:text-black disabled:opacity-30 disabled:pointer-events-none"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Strictly Black & White Audio Waveform Editor Track */}
      <div
        ref={trackRef}
        onPointerDown={handleTrackPointerDown}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={cancelDrag}
        onPointerLeave={() => {
          if (!dragMode) setHoverZone(null);
        }}
        onWheel={handleTrackWheel}
        role="group"
        aria-label="Audio trim waveform timeline"
        title={
          hoverZone === "dark"
            ? "Drag to pan timeline · Click to reset playhead to trim start"
            : undefined
        }
        className={`relative h-24 w-full rounded-lg border border-white/25 bg-[#000000] ${trackCursorClass} touch-none`}
      >
        {/* Clipped inner layer for bars, masks, and selection frame */}
        <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-[7px]">
          {/* Subtle horizontal centerline */}
          <div
            aria-hidden
            className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-white/15"
          />

          {/* Real audio waveform bars (mirrored vertically like a video editor) */}
          <div
            aria-hidden
            className={`absolute inset-0 flex items-center justify-between gap-[1px] px-[2px] py-2 transition-opacity ${
              loading ? "opacity-45 animate-pulse" : "opacity-100"
            }`}
          >
            {bars.map((amp, i) => {
              const barCenterPct = ((i + 0.5) / bars.length) * 100;
              const inside = barCenterPct >= rawLeftPct && barCenterPct <= rawRightPct;
              const heightPct = hasAudioLoaded ? Math.max(4, Math.min(96, amp * 94)) : 4;
              return (
                <div
                  key={i}
                  style={{ height: `${heightPct}%` }}
                  className={`flex-1 rounded-[1px] ${
                    inside ? "bg-white" : "bg-white/25"
                  }`}
                />
              );
            })}
          </div>

          {/* Dimmed black mask left of selection */}
          <div
            aria-hidden
            style={{ width: `${leftPct}%` }}
            className="absolute inset-y-0 left-0 bg-black/55"
          />

          {/* Dimmed black mask right of selection */}
          <div
            aria-hidden
            style={{ width: `${Math.max(0, 100 - rightPct)}%` }}
            className="absolute inset-y-0 right-0 bg-black/55"
          />

          {/* Crisp white top & bottom selection frame */}
          {selectionVisible && (
            <div
              aria-hidden
              style={{ left: `${leftPct}%`, width: `${selectionWidthPct}%` }}
              className="absolute inset-y-0 border-y-2 border-white"
            />
          )}
        </div>

        {/* Playhead line */}
        {showPlayhead && (
          <div
            aria-hidden
            style={{ left: `${playheadPct}%` }}
            className="studio-playhead pointer-events-none absolute inset-y-0 z-20 w-[2px] -translate-x-1/2 bg-white shadow-[0_0_0_1px_rgba(0,0,0,0.85)]"
          >
            <div className="absolute -top-[5px] left-1/2 h-0 w-0 -translate-x-1/2 border-x-[5px] border-t-[6px] border-x-transparent border-t-white" />
          </div>
        )}

        {/* Left trim slider handle */}
        {leftHandleVisible && (
          <button
            type="button"
            onPointerDown={startHandleDrag("left")}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={cancelDrag}
            onKeyDown={handleHandleKeyDown("left")}
            style={{ left: `${leftPct}%` }}
            aria-label="Trim start handle"
            title={`Start: ${formatSeconds(startSec)} (drag or use arrow keys)`}
            className="group absolute -inset-y-px z-30 flex w-4 -translate-x-1/2 items-center justify-center bg-transparent cursor-ew-resize focus:outline-none"
          >
            <span
              className={`flex h-full w-[7px] items-center justify-center rounded-l-[3px] border border-black bg-white transition-transform group-focus-visible:ring-2 group-focus-visible:ring-white ${
                dragMode === "left" ? "scale-x-[1.15]" : "group-hover:scale-x-[1.15]"
              }`}
            >
              <span className="h-5 w-[1px] rounded-full bg-black/80" />
            </span>
          </button>
        )}

        {/* Right trim slider handle */}
        {rightHandleVisible && (
          <button
            type="button"
            onPointerDown={startHandleDrag("right")}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={cancelDrag}
            onKeyDown={handleHandleKeyDown("right")}
            style={{ left: `${rightPct}%` }}
            aria-label="Trim end handle"
            title={`End: ${formatSeconds(endSec)} (drag or use arrow keys)`}
            className="group absolute -inset-y-px z-30 flex w-4 -translate-x-1/2 items-center justify-center bg-transparent cursor-ew-resize focus:outline-none"
          >
            <span
              className={`flex h-full w-[7px] items-center justify-center rounded-r-[3px] border border-black bg-white transition-transform group-focus-visible:ring-2 group-focus-visible:ring-white ${
                dragMode === "right" ? "scale-x-[1.15]" : "group-hover:scale-x-[1.15]"
              }`}
            >
              <span className="h-5 w-[1px] rounded-full bg-black/80" />
            </span>
          </button>
        )}
      </div>

      {/* Monochrome timestamp ruler */}
      <div className="flex items-center justify-between font-mono text-[10px] tabular-nums text-white/55">
        {ticks.map((t, idx) => (
          <div
            key={idx}
            className={`flex flex-col ${
              idx === 0
                ? "items-start"
                : idx === ticks.length - 1
                  ? "items-end"
                  : "items-center"
            }`}
          >
            <span className="mb-0.5 h-1.5 w-px bg-white/30" />
            <span>{formatSeconds(t.sec)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
