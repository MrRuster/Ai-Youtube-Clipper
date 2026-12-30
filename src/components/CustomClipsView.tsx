import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AnimatePresence, motion } from "framer-motion";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileAudio,
  FileText,
  FolderOpen,
  HardDrive,
  Home,
  Link2,
  Loader2,
  Plus,
  Scissors,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  combineAspectWithCam,
  formatSeconds,
  getBaseAspectRatio,
  isYouTubeUrl,
  type BaseClipAspectRatio,
  type ClipAspectRatio,
  type ClipCandidate,
  type NavLayout,
  type Segment,
  type WebcamCropRect,
  type WebcamPosition,
} from "../types";
import { parseCustomTimestamps } from "../utils/timestampParser";
import {
  ClipCard,
  type ClipTrimEdit,
} from "./ClipCard";

interface CustomClipsViewProps {
  activeSessionId: string | null;
  navLayout?: NavLayout;
  customClips: ClipCandidate[];
  segments: Segment[];
  totalDuration: number;
  mediaTitle: string;
  isProcessing: boolean;
  hasAudioLoaded: boolean;
  hasExportSource: boolean;
  sourceUrl: string | null;
  thumbnailUrl?: string | null;
  thumbnailLoading?: boolean;
  showThumbnail?: boolean;
  activePlayingClipId: string | null;
  audioPlaying: boolean;
  audioPositionSecs: number;
  exportingClipIds: Set<string>;
  reviewedClipIds: Set<string>;
  customEdits: Record<string, ClipTrimEdit>;
  defaultAspectRatio?: BaseClipAspectRatio;
  defaultIncludeCam?: boolean;
  defaultBurnCaptions?: boolean;
  onAddCustomClips: (newClips: ClipCandidate[]) => void;
  onRemoveCustomClip: (clipId: string) => void;
  onClearCustomClips: () => void;
  onToggleReviewedClip: (clipId: string) => void;
  onUpdateCustomEdit: (clipId: string, patch: Partial<ClipTrimEdit>) => void;
  onAttachSource: (urlOrPath: string) => Promise<void>;
  onBrowseLocalSource: () => Promise<void>;
  onGoToStorage: () => void;
  onGoToStart: () => void;
  onPlayClip: (clipId: string, startSec: number, endSec: number) => void;
  onPauseAudio: () => void;
  onScrubAudio: (clipId: string, targetSec: number) => void;
  onResetPlayhead?: (clipId: string, targetSec: number) => void;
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
  onToast: (
    title: string,
    variant?: "info" | "success" | "warning" | "error",
    description?: string
  ) => void;
}

export function CustomClipsView({
  activeSessionId,
  navLayout = "top",
  customClips,
  segments,
  totalDuration,
  mediaTitle,
  isProcessing,
  hasAudioLoaded,
  hasExportSource,
  sourceUrl,
  thumbnailUrl = null,
  thumbnailLoading = false,
  showThumbnail = false,
  activePlayingClipId,
  audioPlaying,
  audioPositionSecs,
  exportingClipIds,
  reviewedClipIds,
  customEdits,
  defaultAspectRatio = "9:16",
  defaultIncludeCam = false,
  defaultBurnCaptions = false,
  onAddCustomClips,
  onRemoveCustomClip,
  onClearCustomClips,
  onToggleReviewedClip,
  onUpdateCustomEdit,
  onAttachSource,
  onBrowseLocalSource,
  onGoToStorage,
  onGoToStart,
  onPlayClip,
  onPauseAudio,
  onScrubAudio,
  onResetPlayhead,
  onStepAudio,
  onOpenYouTube,
  onExportClip,
  onToast,
}: CustomClipsViewProps) {
  const [timestampInput, setTimestampInput] = useState("");
  const [sourceInput, setSourceInput] = useState("");
  const [attachingSource, setAttachingSource] = useState(false);
  const [importingTxt, setImportingTxt] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [slideDirection, setSlideDirection] = useState<1 | -1>(1);

  const showYouTubeButton = isYouTubeUrl(sourceUrl);
  const safeIndex = customClips.length > 0 ? Math.min(activeIndex, customClips.length - 1) : 0;

  useEffect(() => {
    if (customClips.length === 0 && activeIndex !== 0) {
      setActiveIndex(0);
    } else if (customClips.length > 0 && activeIndex >= customClips.length) {
      setActiveIndex(customClips.length - 1);
    }
  }, [customClips.length, activeIndex]);

  const goToIndex = useCallback(
    (nextIdx: number, dir: 1 | -1) => {
      if (customClips.length <= 1) return;
      const clamped = (nextIdx + customClips.length) % customClips.length;
      if (clamped === safeIndex) return;
      onPauseAudio();
      setSlideDirection(dir);
      setActiveIndex(clamped);
    },
    [customClips.length, safeIndex, onPauseAudio]
  );

  useEffect(() => {
    if (customClips.length <= 1) return;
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
  }, [customClips.length, safeIndex, goToIndex]);

  const handleImportTxt = async () => {
    if (importingTxt) return;
    setImportingTxt(true);
    try {
      const content = await invoke<string | null>("pick_and_read_txt_file");
      if (content === null) return;
      const { clips } = parseCustomTimestamps(content, segments, totalDuration);
      if (clips.length === 0) {
        onToast(
          "No Valid Timestamps Found",
          "warning",
          "The selected .txt file did not contain recognizable timestamps."
        );
        return;
      }
      onAddCustomClips(clips);
      onToast(
        `Imported ${clips.length} Custom Clip${clips.length === 1 ? "" : "s"}`,
        "success",
        "Added timestamps from .txt file into Custom Clips."
      );
    } catch (err) {
      onToast("Import .txt Failed", "error", String(err));
    } finally {
      setImportingTxt(false);
    }
  };

  const getEdit = (clip: ClipCandidate): ClipTrimEdit =>
    customEdits[clip.id] ?? {
      startDelta: 0,
      endDelta: 0,
      aspectRatio: combineAspectWithCam(
        getBaseAspectRatio(defaultAspectRatio),
        defaultIncludeCam
      ),
      burnCaptions: defaultBurnCaptions,
    };

  const handleParseAndAdd = () => {
    if (!timestampInput.trim()) {
      onToast("No Timestamps Entered", "warning", "Paste one or more timestamps first.");
      return;
    }

    const { clips, skippedLines } = parseCustomTimestamps(
      timestampInput,
      segments,
      totalDuration
    );

    if (clips.length === 0) {
      onToast(
        "Could Not Parse Timestamps",
        "warning",
        "Use formats like 01:23 - 02:10, 01:23-02:10 Title, or 04:15."
      );
      return;
    }

    onAddCustomClips(clips);
    setTimestampInput("");

    if (skippedLines.length > 0) {
      onToast(
        `Added ${clips.length} Custom Clip${clips.length === 1 ? "" : "s"}`,
        "info",
        `${skippedLines.length} line(s) didn't contain a valid timestamp and were skipped.`
      );
    } else {
      onToast(
        `Added ${clips.length} Custom Clip${clips.length === 1 ? "" : "s"}`,
        "success",
        hasAudioLoaded
          ? "Ready to preview audio, trim, and export."
          : "Attach or load media to hear audio and export."
      );
    }
  };

  const handleAttachUrl = async () => {
    const trimmed = sourceInput.trim();
    if (!trimmed) return;
    setAttachingSource(true);
    try {
      await onAttachSource(trimmed);
      setSourceInput("");
    } finally {
      setAttachingSource(false);
    }
  };

  const mediaCeiling =
    totalDuration > 0
      ? totalDuration
      : customClips.reduce((m, c) => Math.max(m, c.end_sec), 0) + 60;

  if (!activeSessionId) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        className={`flex flex-1 min-h-[calc(100vh-6rem)] w-full items-center justify-center ${
          navLayout === "left" ? "pl-[256px] pr-8 min-[1280px]:px-6" : "px-6"
        }`}
      >
        <div className="mx-auto flex w-full max-w-xl flex-col items-center rounded-3xl glass-panel px-8 py-14 text-center shadow-glass">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-cyan-400/25 bg-cyan-400/10">
            <Scissors className="h-6 w-6 text-cyan-300" />
          </div>
          <h3 className="mt-4 text-xl font-semibold text-[#F5F5FA]">
            No Session Loaded
          </h3>
          <p className="mt-2 max-w-md text-sm leading-relaxed text-zinc-300">
            Custom clips are saved per session. Load a saved session from Storage or process a video in Start first.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={onGoToStorage}
              className="inline-flex h-11 items-center gap-2 rounded-full studio-accent-pill px-5 text-sm font-semibold text-white shadow-[0_0_24px_-6px_rgba(236,72,153,0.65)] transition-transform hover:scale-[1.02]"
            >
              <HardDrive className="h-4 w-4" />
              <span>Go to Storage</span>
            </button>
            <button
              type="button"
              onClick={onGoToStart}
              className="inline-flex h-11 items-center gap-2 rounded-full border border-white/[0.14] bg-white/[0.06] px-5 text-sm font-medium text-[#F5F5FA] transition-colors hover:border-white/30 hover:bg-white/[0.12]"
            >
              <Home className="h-4 w-4 text-cyan-300" />
              <span>Go to Start</span>
            </button>
          </div>
        </div>
      </motion.div>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      className={`mx-auto flex w-full flex-1 flex-col space-y-5 pb-8 ${
        navLayout === "left" ? "pl-[256px] pr-8" : "px-8"
      }`}
    >
      {/* Centered Top Row: Compact Audio Status + Smaller Custom Timestamps Box */}
      <div className="clip-width mx-auto grid grid-cols-1 items-stretch gap-4 lg:grid-cols-[360px_1fr]">
        {/* Audio Status Card */}
        {hasAudioLoaded ? (
          <div className="flex flex-col justify-between rounded-3xl glass-panel p-4 shadow-glass">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--studio-accent)]" />
                <span className="rounded-full studio-accent-pill px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide">
                  Audio Ready
                </span>
                {totalDuration > 0 && (
                  <span className="ml-auto shrink-0 rounded-full border border-white/[0.12] bg-black/35 px-2.5 py-0.5 font-mono text-[11px] font-semibold studio-accent-text">
                    {formatSeconds(totalDuration)}
                  </span>
                )}
              </div>
              <div className="truncate text-sm font-bold text-[#F5F5FA]" title={mediaTitle}>
                {mediaTitle || "Loaded Audio Track"}
              </div>
              <p className="text-xs text-zinc-300">
                Ready for instant preview &amp; clipping
              </p>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isProcessing || attachingSource}
                onClick={() => void onBrowseLocalSource()}
                className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-white/[0.12] bg-white/[0.05] px-3 text-xs font-medium text-[#F5F5FA] transition-colors hover:border-white/25 hover:bg-white/[0.1] disabled:opacity-45"
              >
                <FileAudio className="h-3.5 w-3.5 studio-accent-text" />
                <span>Switch File</span>
              </button>
              <button
                type="button"
                onClick={onGoToStorage}
                className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-white/[0.12] bg-white/[0.05] px-3 text-xs font-medium text-[#F5F5FA] transition-colors hover:border-white/25 hover:bg-white/[0.1]"
              >
                <FolderOpen className="h-3.5 w-3.5 studio-accent-text" />
                <span>Load from Storage</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col justify-between space-y-3 rounded-3xl glass-panel p-4 shadow-glass">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 studio-accent-text" />
                <span className="rounded-full border border-white/[0.14] bg-white/[0.08] px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide text-[#F5F5FA]">
                  No Audio Selected
                </span>
                {hasExportSource && (
                  <span className="rounded-full border border-white/[0.1] bg-white/[0.05] px-2.5 py-0.5 font-mono text-[10px] text-zinc-200">
                    URL Linked
                  </span>
                )}
              </div>
              <p className="text-xs leading-relaxed text-zinc-300">
                Pick a local audio/video file or load a session from Storage before clipping.
              </p>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isProcessing || attachingSource}
                  onClick={() => void onBrowseLocalSource()}
                  className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full studio-accent-pill px-3 text-xs font-semibold transition-transform hover:scale-[1.02] disabled:opacity-45"
                >
                  <FileAudio className="h-3.5 w-3.5" />
                  <span>Pick File</span>
                </button>
                <button
                  type="button"
                  onClick={onGoToStorage}
                  className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.05] px-3 text-xs font-medium text-[#F5F5FA] transition-colors hover:border-white/25 hover:bg-white/[0.1]"
                >
                  <FolderOpen className="h-3.5 w-3.5 studio-accent-text" />
                  <span>Storage</span>
                </button>
              </div>

              <div className="flex items-center gap-2 border-t border-white/[0.08] pt-2">
                <div className="relative flex min-w-0 flex-1 items-center">
                  <Link2 className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-zinc-400" />
                  <input
                    type="text"
                    value={sourceInput}
                    disabled={isProcessing || attachingSource}
                    onChange={(e) => setSourceInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleAttachUrl();
                    }}
                    placeholder="Paste YouTube link or path..."
                    className="h-8 w-full rounded-full border border-white/[0.09] bg-black/35 pl-8 pr-3 text-xs text-[#F5F5FA] placeholder:text-zinc-400 focus:border-white/25 focus:outline-none"
                  />
                </div>
                <button
                  type="button"
                  disabled={isProcessing || attachingSource || !sourceInput.trim()}
                  onClick={() => void handleAttachUrl()}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full studio-accent-pill px-3.5 text-xs font-semibold transition-transform hover:scale-[1.02] disabled:opacity-45 disabled:pointer-events-none"
                >
                  {attachingSource ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                  <span>Attach</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Custom Timestamps Box (Compact, On Top) */}
        <div className="flex flex-col space-y-2.5 rounded-3xl glass-panel p-4 shadow-glass">
          <div className="flex items-center justify-between gap-2">
            <h3 className="inline-flex items-center gap-2 text-sm font-semibold text-[#F5F5FA]">
              <Scissors className="h-4 w-4 studio-accent-text" />
              <span>Custom Timestamps</span>
            </h3>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={importingTxt}
                onClick={() => void handleImportTxt()}
                className="inline-flex h-8 items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.05] px-3.5 text-xs font-medium text-[#F5F5FA] transition-colors hover:border-white/25 hover:bg-white/[0.1] disabled:opacity-45"
              >
                {importingTxt ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <FileText className="h-3.5 w-3.5 studio-accent-text" />
                )}
                <span>Import .txt</span>
              </button>

              <button
                type="button"
                disabled={!timestampInput.trim()}
                onClick={handleParseAndAdd}
                className="inline-flex h-8 items-center gap-1.5 rounded-full studio-accent-pill px-4 text-xs font-semibold transition-transform hover:scale-[1.02] disabled:opacity-45 disabled:pointer-events-none"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add Timestamps</span>
              </button>
            </div>
          </div>

          <textarea
            value={timestampInput}
            onChange={(e) => setTimestampInput(e.target.value)}
            placeholder={`01:15 - 01:58 Insane opening hook\n05:42 - 06:25 Funny reaction\n12:10 Story twist`}
            className="h-[92px] min-h-[84px] w-full resize-y rounded-2xl border border-white/[0.09] bg-black/35 p-3 font-mono text-xs leading-relaxed text-[#F5F5FA] placeholder:text-zinc-400 focus:border-white/25 focus:outline-none"
          />
        </div>
      </div>

      {/* Centered Custom Clips Area */}
      <div className="flex min-w-0 flex-1 flex-col space-y-4">
        {customClips.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center pb-28 pt-2">
            <div className="clip-width mx-auto flex min-h-[420px] flex-col items-center justify-center rounded-3xl glass-panel px-8 py-12 text-center shadow-glass">
              <Sparkles className="h-9 w-9 studio-accent-text" />
              <h3 className="mt-4 text-lg font-semibold text-[#F5F5FA]">
                No Custom Clips Added Yet
              </h3>
              <p className="mt-2 max-w-md text-sm leading-relaxed text-zinc-300">
                Paste timestamps or import a .txt file above to preview audio, adjust start/end trims, and export clips.
              </p>
            </div>
          </div>
        ) : (
          <div className="flex flex-1 flex-col space-y-4">
            {/* Compact Batch Bar */}
            <div className="clip-width mx-auto flex flex-wrap items-center justify-between gap-3 rounded-3xl glass-panel px-5 py-3 shadow-glass">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="inline-flex items-center gap-1.5 rounded-full studio-accent-pill px-3.5 py-1 font-mono text-[11px] font-semibold">
                  <Clock className="h-3.5 w-3.5" />
                  <span>
                    {customClips.length} Custom Clip{customClips.length === 1 ? "" : "s"}
                  </span>
                </span>
                {exportingClipIds.size > 0 && (
                  <span className="rounded-full border border-white/[0.12] bg-white/[0.06] px-3 py-1 font-mono text-[11px] text-[#F5F5FA]">
                    {exportingClipIds.size} Exporting
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={exportingClipIds.size > 0}
                  onClick={onClearCustomClips}
                  className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.05] px-3.5 py-1.5 text-xs font-medium text-zinc-300 transition-colors hover:border-rose-400/45 hover:text-rose-300 disabled:opacity-45"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Clear All</span>
                </button>
              </div>
            </div>

            {/* Centered Studio Custom Clip Carousel */}
            {(() => {
              const clip = customClips[safeIndex];
              if (!clip) return null;
              const isReviewed = reviewedClipIds.has(clip.id);
              return (
                <div className="flex flex-1 flex-col items-center justify-center py-2">
                  <div className="flex w-full items-center justify-center gap-6">
                    <button
                      type="button"
                      disabled={customClips.length <= 1}
                      onClick={() => goToIndex(safeIndex - 1, -1)}
                      aria-label="Previous custom clip"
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
                            isProcessing={isProcessing || !hasExportSource}
                            hasAudioLoaded={hasAudioLoaded}
                            showYouTubeButton={showYouTubeButton}
                            thumbnailUrl={thumbnailUrl}
                            thumbnailLoading={thumbnailLoading}
                            showThumbnail={showThumbnail}
                            activePlayingClipId={activePlayingClipId}
                            audioPlaying={audioPlaying}
                            audioPositionSecs={audioPositionSecs}
                            exportingClipIds={exportingClipIds}
                            defaultIncludeCam={defaultIncludeCam}
                            onDeleteClip={onRemoveCustomClip}
                            cardClassName="hover:border-white/20"
                            clipStatusLabel={`Clip ${safeIndex + 1} of ${customClips.length}`}
                            headerAction={
                              <button
                                type="button"
                                onClick={() => onToggleReviewedClip(clip.id)}
                                title={
                                  isReviewed
                                    ? "Marked as reviewed (click to unmark)"
                                    : "Mark clip as reviewed"
                                }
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
                            onUpdateEdit={onUpdateCustomEdit}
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
                      disabled={customClips.length <= 1}
                      onClick={() => goToIndex(safeIndex + 1, 1)}
                      aria-label="Next custom clip"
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
        )}
      </div>
    </motion.div>
  );
}
