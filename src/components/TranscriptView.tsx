import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  ArrowLeft,
  Clock,
  Copy,
  Loader2,
  Play,
  Save,
  Search,
  Subtitles,
  X,
} from "lucide-react";
import {
  buildFullTranscriptText,
  formatSeconds,
  type AudioPeak,
  type NavLayout,
  type Segment,
} from "../types";
import { matchTranscriptSegments } from "../utils/timestampSearch";

interface TranscriptViewProps {
  segments: Segment[];
  totalDuration: number;
  visiblePeaks: AudioPeak[];
  detectedLanguage: string | null;
  navLayout?: NavLayout;
  isProcessing: boolean;
  hasAudioLoaded: boolean;
  includeTimestamps: boolean;
  onToggleTimestamps: (val: boolean) => void;
  includePeaks: boolean;
  onTogglePeaks: (val: boolean) => void;
  ignoreOtherLanguage: boolean;
  onToggleIgnoreOtherLanguage: (val: boolean) => void;
  onCopyFull: () => void;
  onCopyLine: (text: string) => void;
  onSaveTxt: () => void;
  onSaveSrt: () => void;
  onSeekAudio: (seconds: number) => void;
  onGoToStart: () => void;
}

export function TranscriptView({
  segments,
  totalDuration,
  visiblePeaks,
  detectedLanguage,
  navLayout = "top",
  isProcessing,
  hasAudioLoaded,
  includeTimestamps,
  onToggleTimestamps,
  includePeaks,
  onTogglePeaks,
  ignoreOtherLanguage,
  onToggleIgnoreOtherLanguage,
  onCopyFull,
  onCopyLine,
  onSaveTxt,
  onSaveSrt,
  onSeekAudio,
  onGoToStart,
}: TranscriptViewProps) {
  const [search, setSearch] = useState("");
  const [mode, setMode] = useState<"interactive" | "plain">("interactive");
  const segmentRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const lastScrolledRef = useRef<string>("");

  const query = search.trim().toLowerCase();

  const searchResult = useMemo(
    () => matchTranscriptSegments(segments, search, totalDuration),
    [segments, search, totalDuration]
  );

  const hasActiveTimestampMatch =
    Boolean(query) &&
    searchResult.parsed.isTimestampQuery &&
    searchResult.bestMatchKey !== null;

  useEffect(() => {
    if (mode !== "interactive" || !query || !searchResult.bestMatchKey) {
      if (!query) lastScrolledRef.current = "";
      return;
    }
    if (!searchResult.parsed.isTimestampQuery) return;
    const scrollToken = `${query}::${searchResult.bestMatchKey}`;
    if (lastScrolledRef.current === scrollToken) return;
    const el = segmentRefs.current.get(searchResult.bestMatchKey);
    if (el) {
      lastScrolledRef.current = scrollToken;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [mode, query, searchResult.bestMatchKey, searchResult.parsed.isTimestampQuery]);

  const plainText = useMemo(() => {
    if (!query) {
      return buildFullTranscriptText(segments, visiblePeaks, includeTimestamps, includePeaks);
    }
    const matchedSegments = searchResult.matches.map((m) => m.segment);
    const segText = buildFullTranscriptText(
      matchedSegments,
      includePeaks ? visiblePeaks.filter((p) => p.timestamp_formatted.toLowerCase().includes(query) || p.peak_type.toLowerCase().includes(query)) : [],
      includeTimestamps,
      includePeaks
    );
    return segText;
  }, [segments, visiblePeaks, includeTimestamps, includePeaks, query, searchResult.matches]);

  if (segments.length === 0 && visiblePeaks.length === 0) {
    return (
      <div
        className={`flex flex-1 min-h-[calc(100vh-6rem)] w-full items-center justify-center ${
          navLayout === "left" ? "pl-[256px] pr-8 min-[1280px]:px-6" : "px-6"
        }`}
      >
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="mx-auto flex w-full max-w-xl flex-col items-center rounded-3xl glass-panel px-8 py-14 text-center shadow-glass"
        >
          {isProcessing ? (
            <>
              <Loader2 className="h-8 w-8 animate-spin text-cyan-300" />
              <h3 className="mt-4 text-lg font-semibold text-[#F5F5FA]">
                Streaming Live Transcript...
              </h3>
              <p className="mt-1.5 text-xs text-zinc-300">
                Segments appear here in real time as Whisper decodes your audio.
              </p>
            </>
          ) : (
            <>
              <h3 className="text-lg font-semibold text-[#F5F5FA]">No Transcript Yet</h3>
              <p className="mt-1.5 text-xs text-zinc-300">
                Paste a link or attach an audio/video file in Start to start transcribing.
              </p>
              <button
                type="button"
                onClick={onGoToStart}
                className="mt-6 inline-flex items-center gap-2 rounded-full studio-accent-pill px-5 py-2 text-xs font-semibold text-white shadow-[0_0_24px_-4px_rgba(236,72,153,0.6)] transition-transform hover:scale-[1.02]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Back to Start</span>
              </button>
            </>
          )}
        </motion.div>
      </div>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      className={`mx-auto w-full max-w-[1720px] space-y-4 pb-8 ${
        navLayout === "left" ? "pl-[256px] pr-8" : "px-6"
      }`}
    >
      {/* Floating Glass Toolbar (Single Bigger Row: smaller Search on left of Copy Transcript) */}
      <div className="rounded-3xl glass-panel p-5 shadow-glass">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative flex w-56 xl:w-64 shrink-0 items-center">
              <Search className="pointer-events-none absolute left-3.5 h-4 w-4 text-zinc-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search or 204 (02:04)"
                aria-label="Search transcript or timestamp"
                title="204 = 02:04, 204s = 204 seconds. Numbers also match transcript text."
                className="h-10 w-full rounded-full border border-white/[0.1] bg-black/35 pl-10 pr-8 text-sm text-[#F5F5FA] placeholder:text-zinc-400 focus:border-white/25 focus:outline-none"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  className="absolute right-2.5 rounded-full p-0.5 text-zinc-400 hover:text-[#F5F5FA]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={onCopyFull}
              className="inline-flex h-10 items-center gap-1.5 rounded-full studio-accent-pill px-4 text-sm font-semibold transition-transform hover:scale-[1.02]"
            >
              <Copy className="h-4 w-4" />
              <span>Copy Transcript</span>
            </button>

            <button
              type="button"
              onClick={onSaveTxt}
              className="inline-flex h-10 items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.05] px-4 text-sm font-medium text-[#F5F5FA] transition-colors hover:border-white/25 hover:bg-white/[0.1]"
            >
              <Save className="h-4 w-4 studio-accent-text" />
              <span>Export .txt</span>
            </button>

            {segments.length > 0 && (
              <button
                type="button"
                onClick={onSaveSrt}
                className="inline-flex h-10 items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.05] px-4 text-sm font-medium text-[#F5F5FA] transition-colors hover:border-white/25 hover:bg-white/[0.1]"
              >
                <Subtitles className="h-4 w-4 studio-accent-text" />
                <span>Save .SRT</span>
              </button>
            )}

            <label className="flex h-10 cursor-pointer items-center gap-2 rounded-full border border-white/[0.08] bg-white/[0.04] px-3.5 text-xs font-medium text-zinc-300 hover:text-[#F5F5FA]">
              <input
                type="checkbox"
                checked={includeTimestamps}
                onChange={(e) => onToggleTimestamps(e.target.checked)}
              />
              <span>Timestamps</span>
            </label>

            {visiblePeaks.length > 0 && (
              <label className="flex h-10 cursor-pointer items-center gap-2 rounded-full border border-white/[0.08] bg-white/[0.04] px-3.5 text-xs font-medium text-zinc-300 hover:text-[#F5F5FA]">
                <input
                  type="checkbox"
                  checked={includePeaks}
                  onChange={(e) => onTogglePeaks(e.target.checked)}
                />
                <span>Audio Peaks</span>
              </label>
            )}

            <label
              title="Split mixed-language lines by timestamp and hide speech in other languages from transcript & auto clips"
              className="flex h-10 cursor-pointer items-center gap-2 rounded-full border border-white/[0.08] bg-white/[0.04] px-3.5 text-xs font-medium text-zinc-300 hover:text-[#F5F5FA]"
            >
              <input
                type="checkbox"
                checked={ignoreOtherLanguage}
                onChange={(e) => onToggleIgnoreOtherLanguage(e.target.checked)}
              />
              <span>Ignore Other Language</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {hasActiveTimestampMatch && searchResult.parsed.targetSeconds !== null && (
              <span className="inline-flex h-8 items-center gap-1 rounded-full studio-selected-soft border px-2.5 font-mono text-[11px] font-semibold">
                <Clock className="h-3 w-3" />
                <span>@ {formatSeconds(searchResult.parsed.targetSeconds)}</span>
              </span>
            )}
            {detectedLanguage && (
              <span className="inline-flex h-8 items-center rounded-full border border-white/[0.12] bg-white/[0.05] px-2.5 font-mono text-[11px] font-semibold uppercase studio-accent-text">
                LANG {detectedLanguage}
              </span>
            )}
            <span className="inline-flex h-8 items-center rounded-full bg-white/[0.05] px-3 font-mono text-xs text-zinc-300">
              {query
                ? `${searchResult.matches.length} / ${segments.length} segments`
                : `${segments.length} segments`}
            </span>

            {/* Mode Pill Switcher */}
            <div className="flex items-center rounded-full border border-white/[0.09] bg-black/30 p-1">
              <button
                type="button"
                onClick={() => setMode("interactive")}
                className={`h-8 rounded-full px-3.5 text-xs font-medium transition-colors ${
                  mode === "interactive"
                    ? "studio-selected font-semibold"
                    : "text-zinc-300 hover:text-[#F5F5FA]"
                }`}
              >
                Interactive
              </button>
              <button
                type="button"
                onClick={() => setMode("plain")}
                className={`h-8 rounded-full px-3.5 text-xs font-medium transition-colors ${
                  mode === "plain"
                    ? "studio-selected font-semibold"
                    : "text-zinc-300 hover:text-[#F5F5FA]"
                }`}
              >
                Plain Text
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Transcript Body */}
      {mode === "plain" ? (
        <div className="w-full">
          <div className="rounded-3xl glass-panel p-6 shadow-glass">
            <textarea
              readOnly
              value={plainText}
              rows={24}
              className="w-full resize-y rounded-2xl border border-white/[0.07] bg-black/35 p-5 text-[16px] leading-[1.7] text-[#F5F5FA] focus:border-white/20 focus:outline-none"
            />
          </div>
        </div>
      ) : (
        <div className="w-full space-y-4">
          {searchResult.matches.length === 0 ? (
            <div className="rounded-3xl glass-panel px-6 py-10 text-center text-xs text-zinc-400">
              No transcript segments matched &ldquo;{search.trim()}&rdquo;.
            </div>
          ) : (
            searchResult.matches.map((match) => {
              const seg = match.segment;
              const segText = seg.text.trim();
              if (!segText) return null;
              const copyLineText = includeTimestamps ? `[${seg.start_formatted}] ${segText}` : segText;
              const showTimeHighlight = Boolean(query) && match.isTimestampMatch;
              const target = searchResult.parsed.targetSeconds;
              const playFrom = match.spanTimeMatch && target !== null ? target : seg.start;

              return (
                <div
                  key={match.key}
                  ref={(node) => {
                    if (node) {
                      segmentRefs.current.set(match.key, node);
                    } else {
                      segmentRefs.current.delete(match.key);
                    }
                  }}
                  className={`group flex min-h-[104px] flex-col justify-center rounded-3xl glass-panel px-7 py-7 transition-colors ${
                    match.isBestMatch && showTimeHighlight
                      ? "studio-selected-soft"
                      : showTimeHighlight
                        ? "border-indigo-400/40 bg-indigo-500/[0.07]"
                        : "hover:border-white/20 hover:bg-white/[0.04]"
                  }`}
                >
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex min-w-0 flex-1 items-start gap-4">
                      {includeTimestamps && (
                        <div className="w-[88px] shrink-0 pt-0.5">
                          <button
                            type="button"
                            onClick={() => hasAudioLoaded && onSeekAudio(playFrom)}
                            disabled={!hasAudioLoaded}
                            title={
                              hasAudioLoaded
                                ? `Play audio from ${formatSeconds(playFrom)}`
                                : "Audio playback ready once media is loaded"
                            }
                            className={`inline-flex w-full items-center justify-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] font-medium tabular-nums transition-colors disabled:opacity-60 ${
                              showTimeHighlight
                                ? "studio-selected"
                                : "border-indigo-400/30 bg-indigo-500/10 text-indigo-200 hover:border-indigo-300/60 hover:bg-indigo-500/20"
                            }`}
                          >
                            <Play className="h-2.5 w-2.5 shrink-0 fill-current" />
                            <span>{seg.start_formatted}</span>
                          </button>
                        </div>
                      )}

                      <div className="min-w-0 flex-1 space-y-1.5">
                        {showTimeHighlight && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="inline-flex items-center gap-1 rounded-full studio-selected-soft border px-2 py-0.5 font-mono text-[10px] font-semibold">
                              <Clock className="h-2.5 w-2.5" />
                              <span>
                                {match.isBestMatch
                                  ? match.spanTimeMatch && searchResult.parsed.targetSeconds !== null
                                    ? `Best Match (${formatSeconds(seg.start)}–${formatSeconds(seg.end)})`
                                    : target !== null ? "Nearest transcript line" : "Best Timestamp Match"
                                  : "Timestamp Match"}
                              </span>
                            </span>
                          </div>
                        )}
                        <p className="text-[16px] leading-[1.7] text-[#F5F5FA]">
                          {segText}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onCopyLine(copyLineText)}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.04] text-zinc-300 opacity-75 transition-all hover:bg-white/[0.12] hover:text-white group-hover:opacity-100"
                      title="Copy line"
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
    </motion.div>
  );
}
