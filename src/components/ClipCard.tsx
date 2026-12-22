import { useState, type ReactNode } from "react";
import {
  Check,
  Clapperboard,
  ExternalLink,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Scissors,
  Subtitles,
  Trash2,
} from "lucide-react";
import {
  formatSeconds,
  type ClipAspectRatio,
  type ClipCandidate,
  type WebcamCropRect,
  type WebcamPosition,
} from "../types";

export interface ClipTrimEdit {
  startDelta: number; // -60.0 to +60.0
  endDelta: number; // -60.0 up to dynamic maxEndOffset
  aspectRatio: ClipAspectRatio;
  webcamPosition?: WebcamPosition;
  webcamCrop?: WebcamCropRect;
  burnCaptions?: boolean;
}

const ASPECT_OPTIONS: { value: ClipAspectRatio; label: string; title?: string }[] = [
  { value: "16:9", label: "16:9" },
  { value: "9:16", label: "9:16" },
  {
    value: "9:16+cam",
    label: "9:16 with Cam",
    title: "9:16 Short: place your webcam crop on top + gameplay below",
  },
  { value: "1:1", label: "1:1" },
];

export function computeTrimmedBounds(
  clip: ClipCandidate,
  edit: ClipTrimEdit,
  totalDuration: number
) {
  const maxEnd =
    totalDuration > 0
      ? totalDuration
      : Math.max(clip.end_sec + edit.endDelta + 60, clip.end_sec + 600);
  let startSec = Math.max(0, clip.start_sec + edit.startDelta);
  let endSec = Math.min(maxEnd, clip.end_sec + edit.endDelta);
  if (endSec - startSec < 1) {
    endSec = Math.min(maxEnd, startSec + 1);
    startSec = Math.max(0, endSec - 1);
  }
  return {
    startSec,
    endSec,
    durationSec: Math.max(1, endSec - startSec),
  };
}

function formatTrimOffset(delta: number): string {
  const rounded = Math.round(delta);
  return rounded >= 0 ? `+${rounded}s` : `${rounded}s`;
}

function parseCustomTrimSeconds(raw: string): number | null {
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  if (clean.includes(":")) {
    const parts = clean.split(":").map((p) => p.trim());
    if (parts.length === 2) {
      const m = Number(parts[0]);
      const s = Number(parts[1]);
      if (Number.isFinite(m) && Number.isFinite(s) && m >= 0 && s >= 0) {
        const total = m * 60 + s;
        return total > 0 ? total : null;
      }
    } else if (parts.length === 3) {
      const h = Number(parts[0]);
      const m = Number(parts[1]);
      const s = Number(parts[2]);
      if (
        Number.isFinite(h) &&
        Number.isFinite(m) &&
        Number.isFinite(s) &&
        h >= 0 &&
        m >= 0 &&
        s >= 0
      ) {
        const total = h * 3600 + m * 60 + s;
        return total > 0 ? total : null;
      }
    }
    return null;
  }
  const suffixMatch = clean.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins)?$/);
  if (!suffixMatch) return null;
  const val = Number(suffixMatch[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = suffixMatch[2];
  const mult = unit === "m" || unit === "min" || unit === "mins" ? 60 : 1;
  return Math.round(val * mult);
}

const TRIM_PRESET_STEPS = [-30, -10, -5, 5, 10, 30];

interface ClipCardProps {
  clip: ClipCandidate;
  index: number;
  edit: ClipTrimEdit;
  totalDuration: number;
  mediaCeiling: number;
  isProcessing: boolean;
  hasAudioLoaded: boolean;
  showYouTubeButton: boolean;
  thumbnailUrl?: string | null;
  thumbnailLoading?: boolean;
  showThumbnail?: boolean;
  activePlayingClipId: string | null;
  audioPlaying: boolean;
  audioPositionSecs: number;
  exportingClipIds: Set<string>;
  isNew?: boolean;
  selectable?: boolean;
  selected?: boolean;
  cardClassName?: string;
  headerAction?: ReactNode;
  onToggleSelect?: (clipId: string) => void;
  onDeleteClip?: (clipId: string) => void;
  onUpdateEdit: (clipId: string, patch: Partial<ClipTrimEdit>) => void;
  onPlayClip: (clipId: string, startSec: number, endSec: number) => void;
  onPauseAudio: () => void;
  onScrubAudio: (clipId: string, targetSec: number) => void;
  onStepAudio: (clipId: string, deltaSec: number, fallbackAnchorSec: number) => void;
  onOpenYouTube: (startSec: number) => void;
  onExportClip: (
    clip: ClipCandidate,
    startSec: number,
    endSec: number,
    aspectRatio: ClipAspectRatio,
    webcamPosition: WebcamPosition,
    webcamCrop: WebcamCropRect | undefined,
    burnCaptions: boolean
  ) => void;
}

export function ClipCard({
  clip,
  index,
  edit,
  totalDuration,
  mediaCeiling,
  isProcessing,
  hasAudioLoaded,
  showYouTubeButton,
  thumbnailUrl = null,
  thumbnailLoading = false,
  showThumbnail = false,
  activePlayingClipId,
  audioPlaying,
  audioPositionSecs,
  exportingClipIds,
  selectable = false,
  selected = false,
  cardClassName = "hover:border-white/20",
  headerAction,
  onToggleSelect,
  onDeleteClip,
  onUpdateEdit,
  onPlayClip,
  onPauseAudio,
  onScrubAudio,
  onStepAudio,
  onOpenYouTube,
  onExportClip,
}: ClipCardProps) {
  const { startSec, endSec, durationSec } = computeTrimmedBounds(clip, edit, totalDuration);
  const isExportingThis = exportingClipIds.has(clip.id);
  const isActiveCard = activePlayingClipId === clip.id;
  const isThisPlaying = isActiveCard && audioPlaying;
  const cardCurrentSec = isActiveCard ? audioPositionSecs : startSec;
  const isTrimmed = edit.startDelta !== 0 || edit.endDelta !== 0;
  const burnCaptions = edit.burnCaptions ?? false;

  const [customStartInput, setCustomStartInput] = useState("");
  const [customEndInput, setCustomEndInput] = useState("");

  const minStartDelta = Math.round(-clip.start_sec);
  const maxStartDelta = Math.max(
    minStartDelta,
    Math.floor(clip.end_sec + edit.endDelta - 1 - clip.start_sec)
  );
  const clampStartOffset = (nextRaw: number): number =>
    Math.max(minStartDelta, Math.min(maxStartDelta, Math.round(nextRaw)));

  const minEndDelta = Math.min(
    0,
    Math.ceil(clip.start_sec + edit.startDelta + 1 - clip.end_sec)
  );
  const maxEndDelta =
    totalDuration > 0
      ? Math.max(0, Math.floor(totalDuration - clip.end_sec))
      : Math.max(600, Math.ceil((edit.endDelta + 300) / 60) * 60);
  const clampEndOffset = (nextRaw: number): number =>
    Math.max(minEndDelta, Math.min(maxEndDelta, Math.round(nextRaw)));

  const applyCustomTrim = (target: "start" | "end", sign: 1 | -1) => {
    const raw = target === "start" ? customStartInput : customEndInput;
    const secs = parseCustomTrimSeconds(raw);
    if (secs === null) return;
    if (target === "start") {
      onUpdateEdit(clip.id, { startDelta: clampStartOffset(edit.startDelta + sign * secs) });
    } else {
      onUpdateEdit(clip.id, { endDelta: clampEndOffset(edit.endDelta + sign * secs) });
    }
  };

  return (
    <div
      className={`mx-auto flex min-h-[580px] w-full max-w-[820px] flex-col justify-between gap-6 rounded-3xl glass-panel p-8 shadow-glass transition-colors ${
        selected ? "border-white/40 bg-white/[0.05]" : cardClassName
      }`}
    >
      <div className="space-y-5">
        {/* Minimal Top Header: Checkbox + #Index on left, Review + Delete on right */}
        <div>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              {selectable && onToggleSelect && (
                <button
                  type="button"
                  onClick={() => onToggleSelect(clip.id)}
                  aria-label={selected ? `Deselect clip #${index + 1}` : `Select clip #${index + 1}`}
                  title={selected ? "Deselect clip" : "Select clip for bulk action"}
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border transition-colors ${
                    selected
                      ? "border-white bg-white text-[#0A0A0F]"
                      : "border-white/30 bg-white/[0.04] text-transparent hover:border-white/60"
                  }`}
                >
                  <Check className="h-3.5 w-3.5 stroke-[3]" />
                </button>
              )}
              <span className="font-mono text-sm font-semibold uppercase tracking-wider text-zinc-400">
                #{index + 1}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {headerAction}
              {onDeleteClip && (
                <button
                  type="button"
                  disabled={isProcessing}
                  onClick={() => onDeleteClip(clip.id)}
                  title="Delete this clip"
                  aria-label={`Delete clip #${index + 1}`}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/[0.1] bg-white/[0.04] text-zinc-400 transition-colors hover:border-rose-400/50 hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-40 disabled:pointer-events-none"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>

          {showThumbnail && (thumbnailUrl || thumbnailLoading) ? (
            <div className="mt-3 flex items-center gap-4">
              {thumbnailUrl ? (
                <img
                  src={thumbnailUrl}
                  alt={clip.title}
                  loading="lazy"
                  className="h-14 w-24 shrink-0 rounded-xl border border-white/10 object-cover shadow-sm"
                />
              ) : (
                <div
                  aria-hidden
                  className="h-14 w-24 shrink-0 animate-pulse rounded-xl border border-white/10 bg-white/[0.06]"
                />
              )}
              <h3 className="min-w-0 flex-1 line-clamp-2 text-2xl font-semibold leading-snug text-[#F5F5FA]">
                {clip.title}
              </h3>
            </div>
          ) : (
            <h3 className="mt-3 line-clamp-2 text-2xl font-semibold leading-snug text-[#F5F5FA]">
              {clip.title}
            </h3>
          )}

          {(clip.ai_score !== undefined && clip.ai_score !== null) || clip.ai_reason ? (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {clip.ai_score !== undefined && clip.ai_score !== null && (
                <span className="rounded-full border border-cyan-400/35 bg-cyan-400/12 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-cyan-200">
                  Score {clip.ai_score}/10
                </span>
              )}
              {clip.ai_reason && (
                <span className="truncate text-xs text-zinc-400" title={clip.ai_reason}>
                  {clip.ai_reason}
                </span>
              )}
            </div>
          ) : null}
        </div>

        {/* Audio Transport Block */}
        {hasAudioLoaded && (
          <div className="space-y-3.5 rounded-2xl border border-white/[0.08] bg-black/35 px-5 py-4">
            <div className="flex items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => onStepAudio(clip.id, -5, startSec)}
                title="Rewind 5 seconds"
                className="inline-flex h-11 items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.05] px-4 font-mono text-xs font-medium text-zinc-200 transition-colors hover:border-white/25 hover:bg-white/[0.1] hover:text-white"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>-5s</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  isThisPlaying ? onPauseAudio() : onPlayClip(clip.id, startSec, endSec)
                }
                title={isThisPlaying ? "Pause" : "Play clip preview"}
                className="inline-flex h-11 items-center gap-2 rounded-full bg-white px-7 text-sm font-semibold text-[#0A0A0F] shadow-sm transition-colors hover:bg-zinc-200"
              >
                {isThisPlaying ? (
                  <>
                    <Pause className="h-4 w-4 fill-current" />
                    <span>Pause</span>
                  </>
                ) : (
                  <>
                    <Play className="h-4 w-4 fill-current" />
                    <span>Play</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => onStepAudio(clip.id, 5, startSec)}
                title="Forward 5 seconds"
                className="inline-flex h-11 items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.05] px-4 font-mono text-xs font-medium text-zinc-200 transition-colors hover:border-white/25 hover:bg-white/[0.1] hover:text-white"
              >
                <span>+5s</span>
                <RotateCw className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between font-mono text-xs">
                <span className="text-zinc-400">Preview</span>
                <span className="font-semibold text-white">
                  {formatSeconds(cardCurrentSec)} / {formatSeconds(endSec)}
                </span>
              </div>

              {(() => {
                const ceil = Math.max(1, mediaCeiling);
                const val = Math.min(ceil, Math.max(0, cardCurrentSec));
                const pct = Math.min(100, Math.max(0, (val / ceil) * 100));
                return (
                  <input
                    type="range"
                    min={0}
                    max={ceil}
                    step={0.5}
                    value={val}
                    onChange={(e) => onScrubAudio(clip.id, parseFloat(e.target.value))}
                    aria-label="Clip audio scrub bar"
                    style={{
                      background: `linear-gradient(to right, #ffffff ${pct}%, rgba(255,255,255,0.2) ${pct}%)`,
                    }}
                    className="mono-slider-lg h-2.5 w-full rounded-full"
                  />
                );
              })()}
            </div>
          </div>
        )}

        {/* Stacked Start & End Trim Controls (Presets + Custom Add/Remove) */}
        <div className="space-y-4 rounded-2xl border border-white/[0.08] bg-black/30 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs">
            <span className="inline-flex items-center gap-2 text-sm font-medium text-zinc-200">
              <Scissors className="h-4 w-4 text-white/80" />
              <span>
                {formatSeconds(startSec)} → {formatSeconds(endSec)}
              </span>
            </span>

            <div className="flex items-center gap-2">
              {isTrimmed && (
                <button
                  type="button"
                  onClick={() => onUpdateEdit(clip.id, { startDelta: 0, endDelta: 0 })}
                  className="h-6 rounded-full border border-white/[0.12] bg-black/30 px-2.5 text-[11px] font-medium text-zinc-300 transition-colors hover:border-white/25 hover:text-white"
                >
                  Reset
                </button>
              )}
              <span className="rounded-full bg-white/[0.1] px-3.5 py-1 text-xs font-semibold text-white">
                {formatSeconds(durationSec)} ({durationSec.toFixed(1)}s)
              </span>
            </div>
          </div>

          <div className="space-y-3.5">
            {/* Start Trim Row (Preset Buttons + Custom Add/Remove) */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs tabular-nums">
                <span className="font-medium text-zinc-300">Start Trim</span>
                <span className="rounded-full border border-white/[0.1] bg-white/[0.05] px-2.5 py-0.5 text-[11px] font-semibold text-white">
                  {formatTrimOffset(edit.startDelta)}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {TRIM_PRESET_STEPS.map((step) => (
                    <button
                      key={`start-${step}`}
                      type="button"
                      onClick={() =>
                        onUpdateEdit(clip.id, { startDelta: clampStartOffset(edit.startDelta + step) })
                      }
                      className="h-7 shrink-0 rounded-full border border-white/[0.12] bg-white/[0.05] px-2.5 font-mono text-[11px] font-medium tabular-nums text-zinc-200 transition-colors hover:border-white/25 hover:bg-white/[0.12] hover:text-white"
                    >
                      {step > 0 ? `+${step}s` : `${step}s`}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={customStartInput}
                    onChange={(e) => setCustomStartInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        applyCustomTrim("start", 1);
                      }
                    }}
                    placeholder="e.g. 15 or 1:30"
                    aria-label="Custom start trim seconds"
                    className="h-7 w-28 rounded-full border border-white/[0.12] bg-black/40 px-2.5 font-mono text-[11px] text-[#F5F5FA] placeholder:text-zinc-500 focus:border-white/30 focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={parseCustomTrimSeconds(customStartInput) === null}
                    onClick={() => applyCustomTrim("start", -1)}
                    title="Subtract custom time from Start"
                    className="h-7 rounded-full border border-white/[0.12] bg-white/[0.06] px-2.5 font-mono text-[11px] font-semibold text-zinc-200 transition-colors hover:border-white/30 hover:bg-white/[0.14] hover:text-white disabled:opacity-40 disabled:pointer-events-none"
                  >
                    -
                  </button>
                  <button
                    type="button"
                    disabled={parseCustomTrimSeconds(customStartInput) === null}
                    onClick={() => applyCustomTrim("start", 1)}
                    title="Add custom time to Start"
                    className="h-7 rounded-full border border-white/[0.12] bg-white/[0.06] px-2.5 font-mono text-[11px] font-semibold text-zinc-200 transition-colors hover:border-white/30 hover:bg-white/[0.14] hover:text-white disabled:opacity-40 disabled:pointer-events-none"
                  >
                    +
                  </button>
                </div>
              </div>
            </div>

            {/* End Trim Row (Preset Buttons + Custom Add/Remove) */}
            <div className="space-y-2 border-t border-white/[0.05] pt-3">
              <div className="flex items-center justify-between text-xs tabular-nums">
                <span className="font-medium text-zinc-300">End Trim</span>
                <span className="rounded-full border border-white/[0.1] bg-white/[0.05] px-2.5 py-0.5 text-[11px] font-semibold text-white">
                  {formatTrimOffset(edit.endDelta)}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {TRIM_PRESET_STEPS.map((step) => (
                    <button
                      key={`end-${step}`}
                      type="button"
                      onClick={() =>
                        onUpdateEdit(clip.id, { endDelta: clampEndOffset(edit.endDelta + step) })
                      }
                      className="h-7 shrink-0 rounded-full border border-white/[0.12] bg-white/[0.05] px-2.5 font-mono text-[11px] font-medium tabular-nums text-zinc-200 transition-colors hover:border-white/25 hover:bg-white/[0.12] hover:text-white"
                    >
                      {step > 0 ? `+${step}s` : `${step}s`}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={customEndInput}
                    onChange={(e) => setCustomEndInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        applyCustomTrim("end", 1);
                      }
                    }}
                    placeholder="e.g. 15 or 1:30"
                    aria-label="Custom end trim seconds"
                    className="h-7 w-28 rounded-full border border-white/[0.12] bg-black/40 px-2.5 font-mono text-[11px] text-[#F5F5FA] placeholder:text-zinc-500 focus:border-white/30 focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={parseCustomTrimSeconds(customEndInput) === null}
                    onClick={() => applyCustomTrim("end", -1)}
                    title="Subtract custom time from End"
                    className="h-7 rounded-full border border-white/[0.12] bg-white/[0.06] px-2.5 font-mono text-[11px] font-semibold text-zinc-200 transition-colors hover:border-white/30 hover:bg-white/[0.14] hover:text-white disabled:opacity-40 disabled:pointer-events-none"
                  >
                    -
                  </button>
                  <button
                    type="button"
                    disabled={parseCustomTrimSeconds(customEndInput) === null}
                    onClick={() => applyCustomTrim("end", 1)}
                    title="Add custom time to End"
                    className="h-7 rounded-full border border-white/[0.12] bg-white/[0.06] px-2.5 font-mono text-[11px] font-semibold text-zinc-200 transition-colors hover:border-white/30 hover:bg-white/[0.14] hover:text-white disabled:opacity-40 disabled:pointer-events-none"
                  >
                    +
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Footer Controls: Aspect Ratio Toggle + Watch on YouTube + Clip It */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <div className="flex flex-wrap items-center rounded-full border border-white/[0.09] bg-black/35 p-1">
          {ASPECT_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              title={opt.title}
              onClick={() => onUpdateEdit(clip.id, { aspectRatio: opt.value })}
              className={`rounded-full px-3 py-1.5 font-mono text-xs font-medium transition-colors ${
                edit.aspectRatio === opt.value
                  ? "bg-white/[0.15] text-[#F5F5FA]"
                  : "text-zinc-300 hover:text-[#F5F5FA]"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            role="switch"
            aria-checked={burnCaptions}
            onClick={() => onUpdateEdit(clip.id, { burnCaptions: !burnCaptions })}
            title={
              burnCaptions
                ? "Burn centered captions into exported clip (ON)"
                : "Burn centered captions into exported clip (OFF)"
            }
            className={`inline-flex h-9 items-center gap-2 rounded-full border px-3 text-xs font-medium transition-colors ${
              burnCaptions
                ? "border-cyan-400/45 bg-cyan-400/15 text-cyan-100"
                : "border-white/[0.1] bg-black/35 text-zinc-300 hover:border-white/25 hover:text-[#F5F5FA]"
            }`}
          >
            <Subtitles
              className={`h-3.5 w-3.5 ${burnCaptions ? "text-cyan-300" : "text-zinc-400"}`}
            />
            <span>Caption</span>
            <span
              className={`relative inline-flex h-4 w-7 items-center rounded-full transition-colors ${
                burnCaptions ? "bg-cyan-400" : "bg-white/20"
              }`}
            >
              <span
                className={`inline-block h-3 w-3 transform rounded-full bg-[#07070B] transition-transform ${
                  burnCaptions ? "translate-x-3.5" : "translate-x-0.5"
                }`}
              />
            </span>
          </button>

          {showYouTubeButton && (
            <button
              type="button"
              onClick={() => onOpenYouTube(startSec)}
              title={`Watch on YouTube at ${formatSeconds(startSec)}`}
              className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.05] px-3.5 text-xs font-medium text-zinc-200 transition-colors hover:border-white/25 hover:text-[#F5F5FA]"
            >
              <ExternalLink className="h-3.5 w-3.5 text-rose-300" />
              <span>Watch on YouTube</span>
            </button>
          )}

          <button
            type="button"
            disabled={isProcessing || isExportingThis}
            onClick={() =>
              onExportClip(
                clip,
                startSec,
                endSec,
                edit.aspectRatio,
                edit.webcamPosition ?? "bottom_left",
                edit.webcamCrop,
                burnCaptions
              )
            }
            className="inline-flex h-9 items-center gap-2 rounded-full studio-accent-pill px-5 text-xs font-semibold text-white shadow-[0_0_20px_-6px_rgba(236,72,153,0.7)] transition-transform hover:scale-[1.02] disabled:opacity-45 disabled:pointer-events-none"
          >
            {isExportingThis ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Exporting...</span>
              </>
            ) : (
              <>
                <Clapperboard className="h-4 w-4" />
                <span>Clip It</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
