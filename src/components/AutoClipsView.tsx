import { useCallback, useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  Globe,
  Loader2,
  PlusCircle,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
} from "lucide-react";
import {
  LANGUAGE_MODES,
  combineAspectWithCam,
  getBaseAspectRatio,
  isYouTubeUrl,
  type BaseClipAspectRatio,
  type ClipAspectRatio,
  type ClipCandidate,
  type LanguageMode,
  type NavLayout,
  type WebcamCropRect,
  type WebcamPosition,
} from "../types";
import {
  ClipCard,
  type ClipTrimEdit,
} from "./ClipCard";

export type { ClipTrimEdit };

interface AutoClipsViewProps {
  clips: ClipCandidate[];
  totalDuration: number;
  isProcessing: boolean;
  phaseLabel: string;
  progressPct: number;
  statusText: string;
  hasTranscript: boolean;
  hasAudioLoaded: boolean;
  sourceUrl: string | null;
  navLayout?: NavLayout;
  thumbnailUrl?: string | null;
  thumbnailLoading?: boolean;
  showThumbnail?: boolean;
  selectedLanguage: LanguageMode;
  onSelectLanguage: (lang: LanguageMode) => void;
  activePlayingClipId: string | null;
  audioPlaying: boolean;
  audioPositionSecs: number;
  exportingClipIds: Set<string>;
  findingMoreClips: boolean;
  relookingClips: boolean;
  relookProgress: number;
  relookStatus: string;
  clipsExhausted: boolean;
  reviewedClipIds: Set<string>;
  newlyAddedClipIds: Set<string>;
  clipEdits: Record<string, ClipTrimEdit>;
  defaultAspectRatio?: BaseClipAspectRatio;
  defaultIncludeCam?: boolean;
  defaultBurnCaptions?: boolean;
  onUpdateClipEdit: (clipId: string, patch: Partial<ClipTrimEdit>) => void;
  onToggleReviewedClip: (clipId: string) => void;
  onFindMoreClips: () => void;
  onAiRelook: () => void;
  onReprocessAudio: () => void;
  onStopProcessing: () => void;
  onDeleteClips: (clipIds: string[]) => void;
  onGoToCustomClips: () => void;
  onPlayClip: (clipId: string, startSec: number, endSec: number) => void;
  onPauseAudio: () => void;
  onScrubAudio: (clipId: string, targetSec: number) => void;
  onResetPlayhead?: (clipId: string, targetSec: number) => void;
  onStepAudio: (clipId: string, deltaSec: number, fallbackAnchorSec: number) => void;
  onOpenYouTube: (startSec: number) => void;
  clipSelectionError?: string | null;
  clipSelectionNote?: string | null;
  onInspectLogs?: () => void;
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

export function AutoClipsView({
  clips,
  totalDuration,
  isProcessing,
  phaseLabel,
  progressPct,
  statusText,
  hasTranscript,
  hasAudioLoaded,
  sourceUrl,
  navLayout = "top",
  thumbnailUrl = null,
  thumbnailLoading = false,
  showThumbnail = false,
  selectedLanguage,
  onSelectLanguage,
  activePlayingClipId,
  audioPlaying,
  audioPositionSecs,
  exportingClipIds,
  findingMoreClips,
  relookingClips,
  relookProgress,
  relookStatus,
  clipsExhausted,
  reviewedClipIds,
  newlyAddedClipIds,
  clipEdits,
  defaultAspectRatio = "9:16",
  defaultIncludeCam = false,
  defaultBurnCaptions = false,
  onUpdateClipEdit,
  onToggleReviewedClip,
  onFindMoreClips,
  onAiRelook,
  onReprocessAudio,
  onStopProcessing,
  onDeleteClips,
  onGoToCustomClips,
  onPlayClip,
  onPauseAudio,
  onScrubAudio,
  onResetPlayhead,
  onStepAudio,
  onOpenYouTube,
  clipSelectionError = null,
  clipSelectionNote = null,
  onInspectLogs,
  onExportClip,
}: AutoClipsViewProps) {
  const [selectedClipIds, setSelectedClipIds] = useState<Set<string>>(() => new Set());
  const [clipListTab, setClipListTab] = useState<"unreviewed" | "reviewed">("unreviewed");
  const [activeIndex, setActiveIndex] = useState(0);
  const [slideDirection, setSlideDirection] = useState<1 | -1>(1);
  const showYouTubeButton = isYouTubeUrl(sourceUrl);

  const unreviewedClips = useMemo(
    () => clips.filter((c) => !reviewedClipIds.has(c.id)),
    [clips, reviewedClipIds]
  );
  const reviewedClips = useMemo(
    () => clips.filter((c) => reviewedClipIds.has(c.id)),
    [clips, reviewedClipIds]
  );
  const visibleClips = clipListTab === "unreviewed" ? unreviewedClips : reviewedClips;

  const safeIndex = visibleClips.length > 0 ? Math.min(activeIndex, visibleClips.length - 1) : 0;

  useEffect(() => {
    if (visibleClips.length === 0 && activeIndex !== 0) {
      setActiveIndex(0);
    } else if (visibleClips.length > 0 && activeIndex >= visibleClips.length) {
      setActiveIndex(visibleClips.length - 1);
    }
  }, [visibleClips.length, activeIndex]);

  const handleSwitchListTab = useCallback(
    (nextTab: "unreviewed" | "reviewed") => {
      if (nextTab === clipListTab) return;
      onPauseAudio();
      setSelectedClipIds(new Set());
      setClipListTab(nextTab);
      setActiveIndex(0);
    },
    [clipListTab, onPauseAudio]
  );

  const handleToggleReviewedWithCleanup = useCallback(
    (clipId: string) => {
      if (activePlayingClipId === clipId) {
        onPauseAudio();
      }
      setSelectedClipIds((prev) => {
        if (!prev.has(clipId)) return prev;
        const next = new Set(prev);
        next.delete(clipId);
        return next;
      });
      onToggleReviewedClip(clipId);
    },
    [activePlayingClipId, onPauseAudio, onToggleReviewedClip]
  );

  const goToIndex = useCallback(
    (nextIdx: number, dir: 1 | -1) => {
      if (visibleClips.length <= 1) return;
      const clamped = (nextIdx + visibleClips.length) % visibleClips.length;
      if (clamped === safeIndex) return;
      onPauseAudio();
      setSlideDirection(dir);
      setActiveIndex(clamped);
    },
    [visibleClips.length, safeIndex, onPauseAudio]
  );

  useEffect(() => {
    if (visibleClips.length <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        target?.isContentEditable;
      if (isTyping || document.querySelector('[aria-current="page"][title="Studio"]')) return;

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        goToIndex(safeIndex - 1, -1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        goToIndex(safeIndex + 1, 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visibleClips.length, safeIndex, goToIndex]);

  const validSelectedIds = useMemo(() => {
    const existing = new Set(visibleClips.map((c) => c.id));
    const filtered = new Set<string>();
    for (const id of selectedClipIds) {
      if (existing.has(id)) filtered.add(id);
    }
    return filtered;
  }, [visibleClips, selectedClipIds]);

  const allSelected = visibleClips.length > 0 && validSelectedIds.size === visibleClips.length;

  const handleToggleSelectClip = (clipId: string) => {
    setSelectedClipIds((prev) => {
      const next = new Set(prev);
      if (next.has(clipId)) {
        next.delete(clipId);
      } else {
        next.add(clipId);
      }
      return next;
    });
  };

  const handleToggleSelectAll = () => {
    if (allSelected) {
      setSelectedClipIds(new Set());
    } else {
      setSelectedClipIds(new Set(visibleClips.map((c) => c.id)));
    }
  };

  const handleMassDelete = () => {
    if (validSelectedIds.size === 0) return;
    const ids = Array.from(validSelectedIds);
    setSelectedClipIds(new Set());
    onDeleteClips(ids);
  };

  const handleDeleteSingle = (clipId: string) => {
    setSelectedClipIds((prev) => {
      if (!prev.has(clipId)) return prev;
      const next = new Set(prev);
      next.delete(clipId);
      return next;
    });
    onDeleteClips([clipId]);
  };

  const getEdit = (clip: ClipCandidate): ClipTrimEdit =>
    clipEdits[clip.id] ?? {
      startDelta: 0,
      endDelta: 0,
      aspectRatio: combineAspectWithCam(
        getBaseAspectRatio(defaultAspectRatio),
        defaultIncludeCam
      ),
      burnCaptions: defaultBurnCaptions,
    };

  const isCompactNav = navLayout === "left";
  const pillHeight = isCompactNav ? "h-10" : "h-11";
  const pillPad = isCompactNav ? "px-3 text-[13px]" : "px-4 text-sm";

  const renderReprocessControls = () => (
    <div className="inline-flex shrink-0 flex-nowrap items-center gap-1 rounded-full border border-white/[0.1] bg-black/35 p-1">
      <div
        className={`inline-flex shrink-0 items-center gap-1.5 ${
          isCompactNav ? "h-8 pl-2.5 pr-1" : "h-9 pl-3 pr-1.5"
        }`}
      >
        <Globe className="h-4 w-4 shrink-0 text-zinc-300" />
        <select
          aria-label="Language for reprocess"
          disabled={isProcessing}
          value={selectedLanguage}
          onChange={(e) => onSelectLanguage(e.target.value as LanguageMode)}
          className={`cursor-pointer whitespace-nowrap bg-transparent font-medium text-[#F5F5FA] focus:outline-none disabled:opacity-50 ${
            isCompactNav ? "text-[13px]" : "text-sm"
          }`}
        >
          {LANGUAGE_MODES.map((lang) => (
            <option key={lang.id} value={lang.id} className="bg-[#0F0F16] text-[#F5F5FA]">
              {lang.label}
            </option>
          ))}
        </select>
      </div>

      <button
        type="button"
        disabled={isProcessing || !hasAudioLoaded}
        onClick={onReprocessAudio}
        title={
          hasAudioLoaded
            ? "Re-run Whisper transcription & clip detection on the loaded audio"
            : "No cached audio loaded in this session"
        }
        className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-white/[0.14] bg-white/[0.08] font-medium text-[#F5F5FA] transition-colors hover:bg-white/[0.16] disabled:opacity-45 disabled:pointer-events-none ${
          isCompactNav ? "h-8 px-3 text-[13px]" : "h-9 px-4 text-sm"
        }`}
      >
        <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${isProcessing ? "animate-spin" : ""}`} />
        <span>Reprocess Audio</span>
      </button>
    </div>
  );

  const renderProcessingBanner = () =>
    isProcessing || relookingClips || findingMoreClips ? (
      <div className="mx-auto w-full max-w-2xl rounded-3xl glass-panel p-4 shadow-glass">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-white" />
            <span className="truncate text-xs font-semibold text-[#F5F5FA]">
              {relookingClips
                ? "AI Relook (LLM Clip Selection)"
                : findingMoreClips
                  ? "Finding More Clips (LLM)"
                  : phaseLabel || "Reprocessing Audio"}
            </span>
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            <span className="font-mono text-xs font-semibold text-white">
              {Math.min(100, Math.max(0, relookingClips || findingMoreClips ? relookProgress : progressPct)).toFixed(1)}%
            </span>
            <button
              type="button"
              onClick={onStopProcessing}
              className="inline-flex items-center gap-1 rounded-full bg-rose-500/90 px-3 py-1 text-[11px] font-semibold text-white hover:bg-rose-500"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
              <span>Stop</span>
            </button>
          </div>
        </div>
        {(relookingClips || findingMoreClips ? relookStatus : statusText) && (
          <p className="mt-1.5 truncate text-[11px] text-zinc-300">
            {relookingClips || findingMoreClips ? relookStatus : statusText}
          </p>
        )}
        <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
          <div
            className="studio-progress h-full rounded-full bg-white transition-[width] duration-200"
            style={{ width: `${Math.max(2, Math.min(100, relookingClips || findingMoreClips ? relookProgress : progressPct))}%` }}
          />
        </div>
      </div>
    ) : null;

  const wideClearance = navLayout === "left" ? "pl-[256px] pr-8" : "px-6";
  const centeredCarouselClearance =
    navLayout === "left" ? "pl-[256px] pr-8" : "px-8";
  const centeredEmptyClearance =
    navLayout === "left" ? "pl-[256px] pr-8 min-[1280px]:px-6" : "px-6";

  if (clips.length === 0) {
    const renderSelectionNotice = () => {
      if (clipSelectionError) {
        return (
          <div className="mt-4 w-full max-w-md rounded-2xl border border-rose-400/30 bg-rose-500/10 px-4 py-3 text-left">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-rose-100">Clip Selection Issue</p>
                <p className="mt-1 break-words text-[11px] leading-relaxed text-rose-100/85">
                  {clipSelectionError}
                </p>
                {onInspectLogs && (
                  <button
                    type="button"
                    onClick={onInspectLogs}
                    className="mt-2.5 inline-flex items-center gap-1.5 rounded-full border border-rose-300/30 bg-rose-500/15 px-3 py-1 text-[11px] font-semibold text-rose-100 transition-colors hover:bg-rose-500/25"
                  >
                    <span>Inspect Logs</span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      }
      if (clipSelectionNote || clipsExhausted) {
        return (
          <div className="mt-4 w-full max-w-md rounded-2xl border border-white/[0.12] bg-white/[0.04] px-4 py-3 text-left">
            <p className="break-words text-[11px] leading-relaxed text-zinc-200">
              {clipSelectionNote ||
                "The AI reviewed the transcript and found no qualifying clips worth sharing."}
            </p>
          </div>
        );
      }
      return null;
    };

    return (
      <div className="flex flex-1 min-h-[calc(100vh-6rem)] w-full flex-col">
        {(isProcessing || relookingClips || findingMoreClips) && (
          <div className={`mb-4 w-full ${centeredEmptyClearance}`}>{renderProcessingBanner()}</div>
        )}
        <div
          className={`flex flex-1 w-full items-center justify-center ${centeredEmptyClearance}`}
        >
          <div className="mx-auto flex w-full max-w-xl flex-col items-center justify-center rounded-3xl glass-panel px-8 py-14 text-center shadow-glass">
          {isProcessing || relookingClips || findingMoreClips ? (
            <>
              <Loader2 className="h-8 w-8 animate-spin text-cyan-300" />
              <h3 className="mt-4 text-base font-semibold text-[#F5F5FA]">
                {relookingClips
                  ? "Selecting Auto Clips with Local LLM..."
                  : findingMoreClips
                    ? "Scanning Script for Clips..."
                    : "Analyzing Script & Key Moments..."}
              </h3>
              <p className="mt-1.5 max-w-md text-xs text-zinc-300">
                {relookingClips || findingMoreClips
                  ? "Scanning the loaded transcript window by window (text only, no audio) with Gemma 4 on GPU."
                  : "Transcript flow, hooks, story arcs, and audio energy combine automatically once transcription completes."}
              </p>
            </>
          ) : hasTranscript ? (
            <>
              <Clapperboard className="h-8 w-8 text-indigo-300" />
              <h3 className="mt-3 text-base font-semibold text-[#F5F5FA]">No Clips Generated Yet</h3>
              <p className="mt-1.5 max-w-md text-xs text-zinc-300">
                Run AI Relook so the local GPU LLM selects clips directly from the transcript, or pick your own in Custom Clips.
              </p>
              {renderSelectionNotice()}
              <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  disabled={relookingClips}
                  onClick={onAiRelook}
                  className="inline-flex items-center gap-2 rounded-full border border-white/[0.12] bg-white/[0.05] px-5 py-2 text-xs font-semibold text-[#F5F5FA] transition-colors hover:bg-white/[0.1] disabled:opacity-50"
                >
                  {relookingClips ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin studio-accent-text" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5 studio-accent-text" />
                  )}
                  <span>{relookingClips ? "AI Relooking..." : "AI Relook"}</span>
                </button>
                <button
                  type="button"
                  disabled={findingMoreClips || relookingClips || clipsExhausted}
                  onClick={onFindMoreClips}
                  title={
                    clipsExhausted
                      ? "No more strong clip moments found in this video"
                      : undefined
                  }
                  className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.05] px-4 py-2 text-xs font-semibold text-[#F5F5FA] transition-colors hover:bg-white/[0.1] disabled:opacity-50"
                >
                  {findingMoreClips ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin studio-accent-text" />
                  ) : (
                    <PlusCircle className="h-3.5 w-3.5 studio-accent-text" />
                  )}
                  <span>
                    {findingMoreClips
                      ? "Scanning Script..."
                      : clipsExhausted
                        ? "No More Clips"
                        : "Find Clips from Script"}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={onGoToCustomClips}
                  className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.14] bg-white/[0.06] px-4 py-2 text-xs font-semibold text-[#F5F5FA] transition-colors hover:bg-white/[0.12]"
                >
                  <span>Go to Custom Clips</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
                {hasAudioLoaded && renderReprocessControls()}
              </div>
            </>
          ) : (
            <>
              <Clapperboard className="h-8 w-8 text-indigo-300" />
              <h3 className="mt-3 text-base font-semibold text-[#F5F5FA]">No Auto-Clips Generated Yet</h3>
              <p className="mt-1.5 max-w-md text-xs text-zinc-300">
                Transcribe a video or audio file to automatically detect script-driven clip candidates.
              </p>
              {clipSelectionError && renderSelectionNotice()}
              {hasAudioLoaded && (
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                  {renderReprocessControls()}
                </div>
              )}
            </>
          )}
          </div>
        </div>
      </div>
    );
  }

  const mediaCeiling =
    totalDuration > 0
      ? totalDuration
      : clips.reduce((m, c) => Math.max(m, c.end_sec), 0) + 60;
  const reviewedCount = reviewedClips.length;

  return (
    <div className="flex flex-1 flex-col space-y-4">
      <div className={`mx-auto w-full max-w-[1720px] space-y-4 ${wideClearance}`}>
        {renderProcessingBanner()}

        {/* Single-Row Top Toolbar: Left Stats/Select | Right Reprocess/AI */}
        <div
          className={`flex w-full flex-nowrap items-center justify-between rounded-3xl glass-panel shadow-glass ${
            isCompactNav ? "gap-2 px-4 py-3" : "gap-3 px-6 py-4"
          }`}
        >
        {/* Left Zone */}
        <div
          className={`flex shrink-0 flex-nowrap items-center ${
            isCompactNav ? "gap-1.5" : "gap-2.5"
          }`}
        >
          <button
            type="button"
            onClick={() => handleSwitchListTab("unreviewed")}
            title="Show unreviewed clips"
            className={`inline-flex ${pillHeight} shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full ${pillPad} font-semibold tabular-nums transition-all ${
              clipListTab === "unreviewed"
                ? "studio-accent-pill hover:brightness-110"
                : "border border-white/[0.12] bg-white/[0.05] text-[#F5F5FA] hover:bg-white/[0.1]"
            }`}
          >
            <Sparkles className="h-4 w-4 shrink-0" />
            <span>{unreviewedClips.length} Clips Found</span>
          </button>
          <button
            type="button"
            onClick={() => handleSwitchListTab("reviewed")}
            title="Show reviewed clips"
            className={`inline-flex ${pillHeight} shrink-0 items-center whitespace-nowrap rounded-full ${pillPad} font-semibold tabular-nums transition-all ${
              clipListTab === "reviewed"
                ? "studio-accent-pill hover:brightness-110"
                : "border border-white/[0.12] bg-white/[0.05] text-[#F5F5FA] hover:bg-white/[0.1]"
            }`}
          >
            {reviewedCount}/{clips.length} Reviewed
          </button>

          <button
            type="button"
            disabled={isProcessing || visibleClips.length === 0}
            onClick={handleToggleSelectAll}
            className={`inline-flex ${pillHeight} shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full ${pillPad} font-semibold transition-all disabled:opacity-45 disabled:pointer-events-none ${
              allSelected
                ? "studio-accent-pill hover:brightness-110"
                : "border border-white/[0.12] bg-white/[0.05] text-[#F5F5FA] hover:bg-white/[0.1]"
            }`}
          >
            <CheckSquare className="h-4 w-4 shrink-0" />
            <span>{allSelected ? "Deselect All" : "Select All"}</span>
          </button>

          {validSelectedIds.size > 0 && (
            <button
              type="button"
              disabled={isProcessing}
              onClick={handleMassDelete}
              className={`inline-flex ${pillHeight} shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-rose-400/45 bg-rose-500/20 ${pillPad} font-semibold tabular-nums text-rose-200 transition-colors hover:bg-rose-500/30 disabled:opacity-45 disabled:pointer-events-none`}
            >
              <Trash2 className="h-4 w-4 shrink-0" />
              <span>Delete ({validSelectedIds.size})</span>
            </button>
          )}

          {exportingClipIds.size > 0 && (
            <span
              className={`inline-flex ${pillHeight} shrink-0 items-center whitespace-nowrap rounded-full border border-cyan-400/30 bg-cyan-400/10 ${pillPad} font-medium tabular-nums text-cyan-200`}
            >
              {exportingClipIds.size} Exporting
            </span>
          )}
        </div>

        {/* Right Zone: Language + Reprocess Audio -> AI Relook -> Find More Clips */}
        <div
          className={`flex shrink-0 flex-nowrap items-center ${
            isCompactNav ? "gap-1.5" : "gap-2.5"
          }`}
        >
          {renderReprocessControls()}

          <button
            type="button"
            disabled={isProcessing || relookingClips || !hasTranscript}
            onClick={onAiRelook}
            title="Re-run the local GPU LLM (Gemma 4 E4B Q4_K_M via CUDA llama.cpp) on the transcript only to re-pick all auto clips"
            className={`inline-flex ${pillHeight} shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-white/[0.12] bg-white/[0.05] font-semibold text-[#F5F5FA] transition-colors hover:bg-white/[0.1] disabled:opacity-45 disabled:pointer-events-none ${
              isCompactNav ? "px-3 text-[13px]" : "px-4 text-sm"
            }`}
          >
            {relookingClips ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin studio-accent-text" />
            ) : (
              <Sparkles className="h-4 w-4 shrink-0 studio-accent-text" />
            )}
            <span>{relookingClips ? "AI Relooking..." : "AI Relook"}</span>
          </button>

          <button
            type="button"
            disabled={isProcessing || relookingClips || findingMoreClips || clipsExhausted || !hasTranscript}
            onClick={onFindMoreClips}
            title={
              clipsExhausted
                ? "No more strong clip moments found in this video"
                : "Run the local GPU LLM (Gemma 4 E4B) to find additional distinct moments not already selected"
            }
            className={`inline-flex ${pillHeight} shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-white/[0.12] bg-white/[0.05] font-semibold text-[#F5F5FA] transition-colors hover:bg-white/[0.1] disabled:opacity-45 disabled:pointer-events-none ${
              isCompactNav ? "px-3 text-[13px]" : "px-4 text-sm"
            }`}
          >
            {findingMoreClips ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin studio-accent-text" />
            ) : (
              <PlusCircle className="h-4 w-4 shrink-0 studio-accent-text" />
            )}
            <span>
              {findingMoreClips
                ? "Scanning Script..."
                : clipsExhausted
                  ? "No More Clips"
                  : "Find More Clips"}
            </span>
          </button>
        </div>
      </div>

        {/* Helpful End-of-Clips Guidance when Exhausted */}
        {clipsExhausted && (
          <div className="mx-auto flex max-w-2xl flex-wrap items-center justify-between gap-3 rounded-3xl glass-panel border border-white/[0.12] px-5 py-3.5 shadow-glass">
            <p className="text-xs text-zinc-200">
              No more strong clip moments could be found in this video. Want to pick your own moments?
            </p>
            <button
              type="button"
              onClick={onGoToCustomClips}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full studio-accent-pill px-4 py-1.5 text-xs font-semibold text-white transition-transform hover:scale-[1.02]"
            >
              <span>Go to Custom Clips</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Single Centered Studio Clip Carousel */}
      {(() => {
        if (visibleClips.length === 0) {
          return (
            <div
              className={`flex flex-1 flex-col items-center justify-center py-6 ${centeredCarouselClearance}`}
            >
              <div className="mx-auto flex w-full max-w-xl flex-col items-center justify-center rounded-3xl glass-panel px-8 py-14 text-center shadow-glass">
                {clipListTab === "unreviewed" ? (
                  <>
                    <CheckCircle2 className="h-8 w-8 studio-accent-text" />
                    <h3 className="mt-3 text-base font-semibold text-[#F5F5FA]">
                      All Clips Reviewed
                    </h3>
                    <p className="mt-1.5 max-w-md text-xs text-zinc-300">
                      Every clip in Clips Found has been reviewed. Open Reviewed to revisit them, or run Find More Clips.
                    </p>
                    <button
                      type="button"
                      onClick={() => handleSwitchListTab("reviewed")}
                      className="mt-5 inline-flex items-center gap-1.5 rounded-full studio-accent-pill px-5 py-2 text-xs font-semibold transition-transform hover:scale-[1.02]"
                    >
                      <span>View Reviewed ({reviewedClips.length})</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </>
                ) : (
                  <>
                    <Clapperboard className="h-8 w-8 text-zinc-400" />
                    <h3 className="mt-3 text-base font-semibold text-[#F5F5FA]">
                      No Reviewed Clips Yet
                    </h3>
                    <p className="mt-1.5 max-w-md text-xs text-zinc-300">
                      Click Review on any clip in Clips Found and it will move here.
                    </p>
                    <button
                      type="button"
                      onClick={() => handleSwitchListTab("unreviewed")}
                      className="mt-5 inline-flex items-center gap-1.5 rounded-full studio-accent-pill px-5 py-2 text-xs font-semibold transition-transform hover:scale-[1.02]"
                    >
                      <span>Back to Clips Found ({unreviewedClips.length})</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        }

        const clip = visibleClips[safeIndex];
        if (!clip) return null;
        const isReviewed = reviewedClipIds.has(clip.id);
        return (
          <div
            className={`flex flex-1 flex-col items-center justify-center py-4 ${centeredCarouselClearance}`}
          >
            <div className="flex w-full items-center justify-center gap-6">
              <button
                type="button"
                disabled={visibleClips.length <= 1}
                onClick={() => goToIndex(safeIndex - 1, -1)}
                aria-label="Previous clip"
                title="Previous clip (Left Arrow)"
                className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full glass-panel text-zinc-200 transition-all hover:scale-105 hover:border-white/30 hover:text-white disabled:opacity-30 disabled:pointer-events-none"
              >
                <ChevronLeft className="h-6 w-6" />
              </button>

              <div className="clip-width min-w-0 overflow-hidden">
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={clip.id}
                    initial={{ opacity: 0, x: slideDirection * 42 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: -slideDirection * 42 }}
                    transition={{ duration: 0.18, ease: "easeOut" }}
                    className="w-full"
                  >
                    <ClipCard
                      clip={clip}
                      index={safeIndex}
                      edit={getEdit(clip)}
                      totalDuration={totalDuration}
                      mediaCeiling={mediaCeiling}
                      isProcessing={isProcessing}
                      hasAudioLoaded={hasAudioLoaded}
                      showYouTubeButton={showYouTubeButton}
                      thumbnailUrl={thumbnailUrl}
                      thumbnailLoading={thumbnailLoading}
                      showThumbnail={showThumbnail}
                      activePlayingClipId={activePlayingClipId}
                      audioPlaying={audioPlaying}
                      audioPositionSecs={audioPositionSecs}
                      exportingClipIds={exportingClipIds}
                      isNew={newlyAddedClipIds.has(clip.id)}
                      defaultIncludeCam={defaultIncludeCam}
                      selectable={!isProcessing}
                      selected={validSelectedIds.has(clip.id)}
                      onToggleSelect={handleToggleSelectClip}
                      onDeleteClip={handleDeleteSingle}
                      cardClassName="hover:border-white/20"
                      clipStatusLabel={`Clip ${safeIndex + 1} of ${visibleClips.length}`}
                      headerAction={
                        <button
                          type="button"
                          onClick={() => handleToggleReviewedWithCleanup(clip.id)}
                          title={isReviewed ? "Marked as reviewed (click to move back to Clips Found)" : "Mark clip as reviewed and move to Reviewed"}
                          className={`inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1 font-mono text-[10px] font-semibold transition-all ${
                            isReviewed
                              ? "studio-accent-pill hover:brightness-110"
                              : "border border-white/[0.1] bg-white/[0.04] text-zinc-300 hover:border-white/25 hover:text-[#F5F5FA]"
                          }`}
                        >
                          {isReviewed ? (
                            <>
                              <CheckCircle2 className="h-3 w-3" />
                              <span>Reviewed</span>
                            </>
                          ) : (
                            <>
                              <Check className="h-3 w-3" />
                              <span>Review</span>
                            </>
                          )}
                        </button>
                      }
                      onUpdateEdit={onUpdateClipEdit}
                      onPlayClip={onPlayClip}
                      onPauseAudio={onPauseAudio}
                      onScrubAudio={onScrubAudio}
                      onResetPlayhead={onResetPlayhead}
                      onStepAudio={onStepAudio}
                      onOpenYouTube={onOpenYouTube}
                      onExportClip={onExportClip}
                    />
                  </motion.div>
                </AnimatePresence>
              </div>

              <button
                type="button"
                disabled={visibleClips.length <= 1}
                onClick={() => goToIndex(safeIndex + 1, 1)}
                aria-label="Next clip"
                title="Next clip (Right Arrow)"
                className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full glass-panel text-zinc-200 transition-all hover:scale-105 hover:border-white/30 hover:text-white disabled:opacity-30 disabled:pointer-events-none"
              >
                <ChevronRight className="h-6 w-6" />
              </button>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
