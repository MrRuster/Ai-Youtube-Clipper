import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AnimatePresence, motion } from "framer-motion";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Copy,
  Loader2,
  Save,
  Subtitles,
} from "lucide-react";

import { LeftCornerNav, TopNav } from "./components/TopNav";
import { CommandOmnibar } from "./components/CommandOmnibar";
import { TranscriptView } from "./components/TranscriptView";
import { AutoClipsView, type ClipTrimEdit } from "./components/AutoClipsView";
import { computeTrimmedBounds } from "./components/ClipCard";
import { StorageView } from "./components/StorageView";
import { CustomClipsView } from "./components/CustomClipsView";
import { LogsView } from "./components/LogsView";
import { DownloadProgressTray } from "./components/DownloadProgressTray";
import { ToastContainer } from "./components/ToastContainer";
import { WebcamCropModal } from "./components/WebcamCropModal";
import {
  CaptionPreviewModal,
  type CaptionModalPending,
} from "./components/CaptionPreviewModal";
import {
  buildFullTranscriptText,
  buildMergedTranscript,
  buildYouTubeTimestampUrl,
  combineAspectWithCam,
  convertSegmentsToHinglish,
  formatHumanDuration,
  formatSeconds,
  formatTranscriptLineText,
  getBaseAspectRatio,
  normalizeLanguageMode,
  type AppSettings,
  type AppTheme,
  type AppUpdateReport,
  type AttachCustomMediaResponse,
  type AudioPeak,
  type BaseClipAspectRatio,
  type CaptionStyleConfig,
  type ClipAspectRatio,
  type ClipCandidate,
  type ClipFramePreview,
  type CmdLogLine,
  type CustomCaptionCue,
  type DownloadProgressPayload,
  type EnvironmentProbe,
  type FindMoreClipsResponse,
  type LanguageMode,
  type LibraryOverview,
  type LoadedSessionPayload,
  type LocalMediaMeta,
  type LogEntry,
  type LogsResponse,
  type NavLayout,
  type NavView,
  type PipelineEventPayload,
  type SavedCustomClip,
  type Segment,
  type StartTranscriptionResult,
  type ThumbnailReadyPayload,
  type ToastItem,
  type ToolsSetupProgressPayload,
  type WebcamCropRect,
  type WebcamPosition,
  type WhisperModelId,
} from "./types";

const THEME_STORAGE_KEY = "clipdive_theme_v1";
const NAV_LAYOUT_STORAGE_KEY = "clipdive_nav_layout_v1";
const LOAD_THUMBNAILS_STORAGE_KEY = "clipdive_load_thumbnails_v1";
const DEFAULT_ASPECT_RATIO_STORAGE_KEY = "clipdive.defaultAspectRatio.v1";
const DEFAULT_INCLUDE_CAM_STORAGE_KEY = "clipdive.defaultIncludeCam.v1";
const DEFAULT_BURN_CAPTIONS_STORAGE_KEY = "clipdive.defaultBurnCaptions.v1";
const VALID_ASPECT_RATIOS: ClipAspectRatio[] = [
  "16:9",
  "9:16",
  "9:16+cam",
  "1:1",
  "1:1+cam",
];

function loadSavedDefaultAspectRatio(): BaseClipAspectRatio {
  try {
    const raw = window.localStorage.getItem(DEFAULT_ASPECT_RATIO_STORAGE_KEY);
    return VALID_ASPECT_RATIOS.includes(raw as ClipAspectRatio)
      ? getBaseAspectRatio(raw as ClipAspectRatio)
      : "9:16";
  } catch {
    return "9:16";
  }
}

function loadSavedDefaultIncludeCam(): boolean {
  try {
    const raw = window.localStorage.getItem(DEFAULT_INCLUDE_CAM_STORAGE_KEY);
    if (raw === "true" || raw === "false") {
      return raw === "true";
    }
    const legacyRatio = window.localStorage.getItem(DEFAULT_ASPECT_RATIO_STORAGE_KEY);
    return legacyRatio === "9:16+cam";
  } catch {
    return false;
  }
}

function loadSavedDefaultBurnCaptions(): boolean {
  try {
    const raw = window.localStorage.getItem(DEFAULT_BURN_CAPTIONS_STORAGE_KEY);
    return raw === "true";
  } catch {
    return false;
  }
}

function loadSavedTheme(): AppTheme {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return raw === "dark" ? "dark" : "lime";
  } catch {
    return "lime";
  }
}

function loadSavedNavLayout(): NavLayout {
  try {
    const raw = window.localStorage.getItem(NAV_LAYOUT_STORAGE_KEY);
    return raw === "left" ? "left" : "top";
  } catch {
    return "top";
  }
}

function loadSavedThumbnailsPref(): boolean {
  try {
    const raw = window.localStorage.getItem(LOAD_THUMBNAILS_STORAGE_KEY);
    return raw === "false" ? false : true;
  } catch {
    return true;
  }
}

export function App() {
  const [activeView, setActiveView] = useState<NavView>("input");
  const [theme, setTheme] = useState<AppTheme>(() => loadSavedTheme());
  const [navLayout, setNavLayout] = useState<NavLayout>(() => loadSavedNavLayout());
  const [loadThumbnails, setLoadThumbnails] = useState<boolean>(() => loadSavedThumbnailsPref());
  const loadThumbnailsRef = useRef(loadThumbnails);
  useEffect(() => {
    loadThumbnailsRef.current = loadThumbnails;
  }, [loadThumbnails]);
  const [defaultAspectRatio, setDefaultAspectRatio] = useState<BaseClipAspectRatio>(() =>
    loadSavedDefaultAspectRatio()
  );
  const defaultAspectRatioRef = useRef<BaseClipAspectRatio>(defaultAspectRatio);
  useEffect(() => {
    defaultAspectRatioRef.current = defaultAspectRatio;
  }, [defaultAspectRatio]);
  const [defaultIncludeCam, setDefaultIncludeCam] = useState<boolean>(() =>
    loadSavedDefaultIncludeCam()
  );
  const defaultIncludeCamRef = useRef<boolean>(defaultIncludeCam);
  useEffect(() => {
    defaultIncludeCamRef.current = defaultIncludeCam;
  }, [defaultIncludeCam]);
  const [defaultBurnCaptions, setDefaultBurnCaptions] = useState<boolean>(() =>
    loadSavedDefaultBurnCaptions()
  );
  const defaultBurnCaptionsRef = useRef<boolean>(defaultBurnCaptions);
  useEffect(() => {
    defaultBurnCaptionsRef.current = defaultBurnCaptions;
  }, [defaultBurnCaptions]);

  // Media source & engine
  const [urlInput, setUrlInput] = useState("");
  const [activeSourceUrl, setActiveSourceUrl] = useState<string | null>(null);
  const [localMedia, setLocalMedia] = useState<LocalMediaMeta | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [selectedModel, setSelectedModel] = useState<WhisperModelId>("large-v3-turbo");
  const [selectedLanguage, setSelectedLanguage] = useState<LanguageMode>("en");

  // Pipeline state
  const [isProcessing, setIsProcessing] = useState(false);
  const activeRunIdRef = useRef<number>(0);
  const runCounterRef = useRef<number>(0);
  const cancelledRunIdsRef = useRef<Set<number>>(new Set());
  const [phaseLabel, setPhaseLabel] = useState("Initializing");
  const [progressPct, setProgressPct] = useState(0);
  const [statusText, setStatusText] = useState("");
  const [processingSpeed, setProcessingSpeed] = useState<number | null>(null);
  const [currentAudioSec, setCurrentAudioSec] = useState(0);
  const [totalAudioSec, setTotalAudioSec] = useState(0);
  const [completedElapsedSecs, setCompletedElapsedSecs] = useState<number | null>(null);
  const [retryBrowser, setRetryBrowser] = useState("");
  const [pipelineError, setPipelineError] = useState<string | null>(null);

  // Throttled batch buffers (<= 4 React state commits/sec)
  const pendingSegmentsRef = useRef<Segment[]>([]);
  const seenSegmentKeysRef = useRef<Set<string>>(new Set());
  const pendingProgressRef = useRef<{
    phaseLabel?: string;
    progressPct?: number;
    statusText?: string;
    currentAudioSec?: number;
    totalAudioSec?: number;
    processingSpeed?: number | null;
  } | null>(null);
  const pipelineFlushTimerRef = useRef<number | null>(null);
  const lastAudioTimeUpdateRef = useRef<number>(0);

  // Results
  const [videoTitle, setVideoTitle] = useState("");
  const [detectedLanguage, setDetectedLanguage] = useState<string | null>(null);
  const [transcriptLanguage, setTranscriptLanguage] = useState<string | null>(null);
  const [audioStreamUrl, setAudioStreamUrl] = useState<string | null>(null);
  const [peaks, setPeaks] = useState<AudioPeak[]>([]);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [clips, setClips] = useState<ClipCandidate[]>([]);
  const [exportingClipIds, setExportingClipIds] = useState<Set<string>>(() => new Set());

  // Interactive 9:16 / 1:1 with Cam modal state
  const [camModalPending, setCamModalPending] = useState<{
    clip: ClipCandidate;
    startSec: number;
    endSec: number;
    aspectRatio: "9:16+cam" | "1:1+cam";
    webcamPosition: WebcamPosition;
    initialCrop?: WebcamCropRect;
    burnCaptions: boolean;
  } | null>(null);
  const [camModalLoading, setCamModalLoading] = useState(false);
  const [camModalError, setCamModalError] = useState<string | null>(null);
  const [camModalFrame, setCamModalFrame] = useState<ClipFramePreview | null>(null);
  // Pin the transcript for an open editor while the library and language filter update.
  const [captionModalPending, setCaptionModalPending] = useState<
    (CaptionModalPending & { sourceSegments: Segment[]; language: LanguageMode }) | null
  >(null);
  const [studioOrigin, setStudioOrigin] = useState<"clips" | "custom" | "studio">("studio");
  const [findingMoreClips, setFindingMoreClips] = useState(false);
  const [relookingClips, setRelookingClips] = useState(false);
  const scanBusy = isProcessing || relookingClips || findingMoreClips;
  const [discovering, setDiscovering] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const redirectedRun = useRef<number | null>(null);
  const scanning = (isProcessing && discovering) || relookingClips || findingMoreClips;
  useEffect(() => {
    if (!scanBusy) {
      setDiscovering(false);
      setFinishing(false);
    }
  }, [scanBusy]);
  const [relookProgress, setRelookProgress] = useState(0);
  const [relookStatus, setRelookStatus] = useState("");
  const [clipsExhausted, setClipsExhausted] = useState(false);
  const [clipSelectionError, setClipSelectionError] = useState<string | null>(null);
  const [clipSelectionNote, setClipSelectionNote] = useState<string | null>(null);
  const [reviewedClipIds, setReviewedClipIds] = useState<Set<string>>(() => new Set());
  const [reviewedCustomClipIds, setReviewedCustomClipIds] = useState<Set<string>>(() => new Set());
  const [newlyAddedClipIds, setNewlyAddedClipIds] = useState<Set<string>>(() => new Set());
  const [clipEdits, setClipEdits] = useState<Record<string, ClipTrimEdit>>({});
  const clipsRef = useRef<ClipCandidate[]>([]);
  const clipEditsRef = useRef<Record<string, ClipTrimEdit>>({});
  useEffect(() => {
    clipsRef.current = clips;
  }, [clips]);
  useEffect(() => {
    clipEditsRef.current = clipEdits;
  }, [clipEdits]);
  const [customClips, setCustomClips] = useState<ClipCandidate[]>([]);
  const [customEdits, setCustomEdits] = useState<Record<string, ClipTrimEdit>>({});
  const customClipsRef = useRef<ClipCandidate[]>([]);
  const customEditsRef = useRef<Record<string, ClipTrimEdit>>({});
  const totalAudioSecRef = useRef<number>(totalAudioSec);
  useEffect(() => {
    totalAudioSecRef.current = totalAudioSec;
  }, [totalAudioSec]);

  // Persistent Library & Thumbnails
  const [libraryOverview, setLibraryOverview] = useState<LibraryOverview | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const captionDrafts = useRef(new Map<string, { cues: CustomCaptionCue[]; style: CaptionStyleConfig }>());
  const resetStudio = useCallback(() => {
    captionDrafts.current = new Map();
    setCaptionModalPending(null);
    setCamModalPending(null);
  }, []);
  const activeSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);
  const [sessionThumbnailUrl, setSessionThumbnailUrl] = useState<string | null>(null);
  const [thumbnailLoading, setThumbnailLoading] = useState(false);

  // Transcript preferences
  const [includeTimestamps, setIncludeTimestamps] = useState(true);
  const [includePeaks, setIncludePeaks] = useState(true);
  const liveHinglish = useRef(false);
  const [transcriptionOnly, setTranscriptionOnly] = useState(false);
  const transcriptOnlyRun = useRef<number | null>(null);
  const [ignoreOtherLanguage, setIgnoreOtherLanguage] = useState(true);
  const [filteredSegments, setFilteredSegments] = useState<Segment[] | null>(null);

  // Singleton HTML5 <audio> playback state (served over local Rust HTTP byte-range server)
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const pendingPlayAfterMetadataRef = useRef<boolean>(false);
  const clipStopAtSecRef = useRef<number | null>(null);
  const activeClipBoundsRef = useRef<{ clipId: string; startSec: number; endSec: number } | null>(null);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [audioPositionSecs, setAudioPositionSecs] = useState(0);
  const [activePlayingClipId, setActivePlayingClipId] = useState<string | null>(null);

  // Logs, Toasts & Downloads
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [cmdLogs, setCmdLogs] = useState<CmdLogLine[]>([]);
  const pendingCmdLogsRef = useRef<CmdLogLine[]>([]);
  const cmdFlushTimerRef = useRef<number | null>(null);
  const [updatingApp, setUpdatingApp] = useState(false);
  const [appUpdateReport, setAppUpdateReport] = useState<AppUpdateReport | null>(null);
  const [appUpdateError, setAppUpdateError] = useState<string | null>(null);
  const [errorCount, setErrorCount] = useState(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [downloads, setDownloads] = useState<DownloadProgressPayload[]>([]);
  const [toolsSetup, setToolsSetup] = useState<ToolsSetupProgressPayload | null>(null);
  const toolsSetupActiveRef = useRef(false);
  const pendingDownloadsRef = useRef<Record<string, DownloadProgressPayload>>({});
  const downloadFlushTimerRef = useRef<number | null>(null);
  const downloadTimersRef = useRef<Record<string, number>>({});

  const liveScrollRef = useRef<HTMLDivElement | null>(null);

  const pushToast = useCallback(
    (
      title: string,
      variant: ToastItem["variant"] = "info",
      description?: string,
      durationMs = 3600
    ) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-3), { id, title, description, variant, durationMs }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, durationMs);
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const dismissDownload = useCallback((id: string) => {
    const existing = downloadTimersRef.current[id];
    if (existing !== undefined) {
      window.clearTimeout(existing);
      delete downloadTimersRef.current[id];
    }
    setDownloads((prev) => prev.filter((d) => d.id !== id));
  }, []);

  const refreshLogs = useCallback(async () => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    try {
      const [res, cmdRes] = await Promise.all([
        invoke<LogsResponse>("get_logs"),
        invoke<CmdLogLine[]>("get_cmd_logs"),
      ]);
      setLogs(res.entries);
      setErrorCount(res.error_count);
      setCmdLogs(cmdRes.slice(-1500));
    } catch {
      // Ignore outside Tauri
    }
  }, []);

  const refreshLibrary = useCallback(async () => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    try {
      const res = await invoke<LibraryOverview>("list_library_sessions");
      setLibraryOverview(res);
    } catch {
      // Ignore outside Tauri
    }
  }, []);

  const reportErrorToBackend = useCallback(
    (source: string, message: string, stack?: string) => {
      if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
        void invoke("report_frontend_error", {
          source,
          message,
          stack: stack ?? null,
        })
          .then(() => refreshLogs())
          .catch(() => {});
      }
    },
    [refreshLogs]
  );

  const runEnvProbe = useCallback(async () => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
      return;
    }
    try {
      await invoke<EnvironmentProbe>("probe_environment");
    } catch (err) {
      pushToast("Environment Probe Failed", "warning", String(err));
    } finally {
      void refreshLogs();
    }
  }, [pushToast, refreshLogs]);

  const persistAppSettings = useCallback((next: AppSettings) => {
    if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
      void invoke<AppSettings>("save_app_settings", {
        settings: next,
      }).catch(() => {});
    }
  }, []);

  const handleChangeTheme = useCallback(
    (nextTheme: AppTheme) => {
      setTheme(nextTheme);
      document.documentElement.dataset.theme = nextTheme;
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
      } catch {
        // ignore storage quota errors
      }
      persistAppSettings({
        theme: nextTheme,
        nav_layout: navLayout,
        load_thumbnails: loadThumbnails,
      });
    },
    [navLayout, loadThumbnails, persistAppSettings]
  );

  const handleChangeNavLayout = useCallback(
    (nextLayout: NavLayout) => {
      setNavLayout(nextLayout);
      try {
        window.localStorage.setItem(NAV_LAYOUT_STORAGE_KEY, nextLayout);
      } catch {
        // ignore storage quota errors
      }
      persistAppSettings({
        theme,
        nav_layout: nextLayout,
        load_thumbnails: loadThumbnails,
      });
    },
    [theme, loadThumbnails, persistAppSettings]
  );

  const ensureSessionThumbnail = useCallback(
    async (sessionId: string, isCurrentActive = false) => {
      if (!loadThumbnailsRef.current) return;
      if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
      if (isCurrentActive) setThumbnailLoading(true);
      try {
        const url = await invoke<string | null>("ensure_session_thumbnail", { sessionId });
        if (url) {
          if (isCurrentActive || activeSessionIdRef.current === sessionId) {
            setSessionThumbnailUrl(url);
          }
          setLibraryOverview((prev) =>
            prev
              ? {
                  ...prev,
                  entries: prev.entries.map((entry) =>
                    entry.id === sessionId ? { ...entry, thumbnail_url: url } : entry
                  ),
                }
              : prev
          );
        }
      } catch {
        // Non-fatal background thumbnail fetch error
      } finally {
        if (isCurrentActive || activeSessionIdRef.current === sessionId) {
          setThumbnailLoading(false);
        }
      }
    },
    []
  );

  const handleChangeLoadThumbnails = useCallback(
    (enabled: boolean) => {
      setLoadThumbnails(enabled);
      loadThumbnailsRef.current = enabled;
      try {
        window.localStorage.setItem(LOAD_THUMBNAILS_STORAGE_KEY, String(enabled));
      } catch {
        // ignore storage quota errors
      }
      persistAppSettings({
        theme,
        nav_layout: navLayout,
        load_thumbnails: enabled,
      });
      if (enabled && activeSessionIdRef.current && !sessionThumbnailUrl) {
        void ensureSessionThumbnail(activeSessionIdRef.current, true);
      }
    },
    [theme, navLayout, sessionThumbnailUrl, persistAppSettings, ensureSessionThumbnail]
  );

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage quota errors
    }
  }, [theme]);

  useEffect(() => {
    if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
      void invoke<AppSettings>("get_app_settings")
        .then((saved) => {
          const nextTheme: AppTheme = saved.theme === "dark" ? "dark" : "lime";
          const nextLayout: NavLayout = saved.nav_layout === "left" ? "left" : "top";
          const nextThumbs =
            typeof saved.load_thumbnails === "boolean" ? saved.load_thumbnails : true;
          setTheme(nextTheme);
          setNavLayout(nextLayout);
          setLoadThumbnails(nextThumbs);
          loadThumbnailsRef.current = nextThumbs;
          document.documentElement.dataset.theme = nextTheme;
          try {
            window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
            window.localStorage.setItem(NAV_LAYOUT_STORAGE_KEY, nextLayout);
            window.localStorage.setItem(LOAD_THUMBNAILS_STORAGE_KEY, String(nextThumbs));
          } catch {
            // ignore
          }
        })
        .catch(() => {});
    }
  }, []);

  useEffect(() => {
    void runEnvProbe();
    void refreshLogs();
    void refreshLibrary();
  }, [runEnvProbe, refreshLogs, refreshLibrary]);

  const hydrateCustomClipsFromSession = useCallback((savedList?: SavedCustomClip[]) => {
    const list = Array.isArray(savedList) ? savedList : [];
    const nextClips: ClipCandidate[] = [];
    const nextEdits: Record<string, ClipTrimEdit> = {};
    for (const item of list) {
      const {
        start_delta,
        end_delta,
        aspect_ratio,
        webcam_position,
        webcam_crop,
        burn_captions,
        ...candidate
      } = item;
      nextClips.push(candidate);
      if (
        start_delta != null ||
        end_delta != null ||
        aspect_ratio != null ||
        webcam_position != null ||
        webcam_crop != null ||
        burn_captions != null
      ) {
        nextEdits[candidate.id] = {
          startDelta: start_delta ?? 0,
          endDelta: end_delta ?? 0,
          aspectRatio: aspect_ratio ?? "9:16",
          webcamPosition: webcam_position ?? "bottom_left",
          webcamCrop: webcam_crop ?? undefined,
          burnCaptions: burn_captions ?? false,
        };
      }
    }
    customClipsRef.current = nextClips;
    customEditsRef.current = nextEdits;
    setCustomClips(nextClips);
    setCustomEdits(nextEdits);
    setReviewedCustomClipIds(new Set());
  }, []);

  const persistSessionCustomClips = useCallback(
    (
      sessionId: string | null,
      clipsList: ClipCandidate[],
      editsMap: Record<string, ClipTrimEdit>
    ) => {
      if (!sessionId) return;
      if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
      const payload: SavedCustomClip[] = clipsList.map((clip) => {
        const e = editsMap[clip.id];
        return {
          ...clip,
          start_delta: e?.startDelta ?? null,
          end_delta: e?.endDelta ?? null,
          aspect_ratio: e?.aspectRatio ?? null,
          webcam_position: e?.webcamPosition ?? null,
          webcam_crop: e?.webcamCrop ?? null,
          burn_captions: e?.burnCaptions ?? null,
        };
      });
      void invoke("save_session_custom_clips", {
        sessionId,
        clips: payload,
      }).catch((err) => {
        reportErrorToBackend("SaveSessionCustomClips", String(err));
      });
    },
    [reportErrorToBackend]
  );

  useEffect(() => {
    if (activeView === "logs") {
      void refreshLogs();
      void refreshLibrary();
    } else if (activeView === "storage") {
      void refreshLibrary();
    }
  }, [activeView, refreshLogs, refreshLibrary]);

  const flushPipelineBuffer = useCallback(() => {
    if (pipelineFlushTimerRef.current !== null) {
      window.clearTimeout(pipelineFlushTimerRef.current);
      pipelineFlushTimerRef.current = null;
    }

    const segBatch = pendingSegmentsRef.current;
    if (segBatch.length > 0) {
      pendingSegmentsRef.current = [];
      setSegments((prev) => {
        const next = [...prev];
        const existingIds = new Set(prev.map((s) => s.id));
        for (const seg of segBatch) {
          if (!existingIds.has(seg.id)) {
            existingIds.add(seg.id);
            next.push(seg);
          }
        }
        return next;
      });
    }

    const prog = pendingProgressRef.current;
    if (prog) {
      pendingProgressRef.current = null;
      if (prog.phaseLabel !== undefined) setPhaseLabel(prog.phaseLabel);
      if (prog.progressPct !== undefined) setProgressPct(prog.progressPct);
      if (prog.statusText !== undefined) setStatusText(prog.statusText);
      if (prog.currentAudioSec !== undefined) setCurrentAudioSec(prog.currentAudioSec);
      if (prog.totalAudioSec !== undefined) setTotalAudioSec(prog.totalAudioSec);
      if (prog.processingSpeed !== undefined) setProcessingSpeed(prog.processingSpeed);
    }
  }, []);

  const schedulePipelineFlush = useCallback(() => {
    if (pipelineFlushTimerRef.current === null) {
      pipelineFlushTimerRef.current = window.setTimeout(() => {
        pipelineFlushTimerRef.current = null;
        flushPipelineBuffer();
      }, 280);
    }
  }, [flushPipelineBuffer]);

  useEffect(() => {
    if (isProcessing && liveScrollRef.current) {
      liveScrollRef.current.scrollTop = liveScrollRef.current.scrollHeight;
    }
  }, [isProcessing, segments.length]);

  // Subscribe to Rust pipeline events (StrictMode-safe + throttled to ~3.5 updates/sec)
  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void listen<PipelineEventPayload>("clipdive://pipeline", (event) => {
      const p = event.payload;
      if (p.run_id !== activeRunIdRef.current) return;

      switch (p.kind) {
        case "stage_update": {
          if (p.stage === "highlights" || p.stage === "review") setDiscovering(true);
          const nextPhase = ({
            downloading: "Downloading Audio",
            preparing: "Preparing tools",
            speakers: "Identifying Speakers",
            highlights: "Finding Audio Peaks",
            review: "Reviewing Clips",
          } as Record<string, string>)[p.stage] ?? "Processing";
          const cur = pendingProgressRef.current ?? {};
          const prevPhaseChanged = cur.phaseLabel !== undefined && cur.phaseLabel !== nextPhase;
          const clampedPct = Math.min(100, Math.max(0, p.progress));
          pendingProgressRef.current = {
            ...cur,
            phaseLabel: nextPhase,
            progressPct: prevPhaseChanged
              ? clampedPct
              : Math.max(cur.progressPct ?? 0, clampedPct),
            statusText: p.message,
          };
          schedulePipelineFlush();
          break;
        }
        case "media_info": {
          setVideoTitle(p.title);
          if (p.duration > 0) setTotalAudioSec(p.duration);
          setAudioStreamUrl(p.stream_url);
          if (p.thumbnail_url) {
            setSessionThumbnailUrl(p.thumbnail_url);
            setThumbnailLoading(false);
          }
          break;
        }
        case "acoustic_peaks": {
          setPeaks(p.peaks);
          break;
        }
        case "whisper_status": {
          const cur = pendingProgressRef.current ?? {};
          const previousPct = cur.phaseLabel === "Transcribing" ? cur.progressPct ?? 0 : 0;
          pendingProgressRef.current = {
            ...cur,
            phaseLabel: "Transcribing",
            progressPct: Math.max(previousPct, Math.min(100, Math.max(0, p.progress))),
            statusText: p.message,
          };
          schedulePipelineFlush();
          break;
        }
        case "whisper_info": {
          setDetectedLanguage(p.detected_language);
          setTranscriptLanguage((cur) => p.detected_language ?? cur);
          if (p.total_duration > 0) setTotalAudioSec(p.total_duration);
          break;
        }
        case "whisper_segment": {
          const seg = p.segment;
          const dedupeKey = `${seg.id}::${seg.start.toFixed(2)}::${seg.end.toFixed(2)}::${seg.text}`;
          if (!seenSegmentKeysRef.current.has(dedupeKey)) {
            seenSegmentKeysRef.current.add(dedupeKey);
            pendingSegmentsRef.current.push(liveHinglish.current ? convertSegmentsToHinglish([seg])[0] : seg);
          }

          const computedPct =
            p.total_dur > 0
              ? Math.min(100, Math.max(0, (seg.end / p.total_dur) * 100))
              : Math.min(100, Math.max(0, p.progress));

          const cur = pendingProgressRef.current ?? {};
          pendingProgressRef.current = {
            ...cur,
            phaseLabel: "Transcribing",
            currentAudioSec: p.current_sec,
            totalAudioSec: p.total_dur > 0 ? p.total_dur : cur.totalAudioSec,
            progressPct: Math.max(cur.progressPct ?? 0, computedPct),
            processingSpeed: p.speed > 0.1 ? p.speed : cur.processingSpeed,
            statusText: `${p.count} segments${
              p.speed > 0.1 ? ` • ${p.speed.toFixed(1)}x` : ""
            }: ${seg.text}`,
          };
          schedulePipelineFlush();
          break;
        }
        case "transcription_done": {
          pendingSegmentsRef.current = [];
          seenSegmentKeysRef.current.clear();
          const deduped: Segment[] = [];
          const seenIds = new Set<number>();
          for (const s of p.segments) {
            if (!seenIds.has(s.id)) {
              seenIds.add(s.id);
              deduped.push(s);
            }
          }
          flushPipelineBuffer();
          setFilteredSegments(null);
          setDetectedLanguage(p.detected_language);
          setTranscriptLanguage((cur) => p.detected_language ?? cur);
          setSegments(deduped);
          break;
        }
        case "clip_found": {
          flushPipelineBuffer();
          setDiscovering(true);
          setClips(prev => prev.some(c => c.id === p.clip.id)
            ? prev.map(c => c.id === p.clip.id ? p.clip : c) : [...prev, p.clip]);
          if (redirectedRun.current !== p.run_id) {
            redirectedRun.current = p.run_id;
            setActiveView(cur => cur === "studio" ? cur : "clips");
          }
          break;
        }
        case "clips_ready": {
          if (transcriptOnlyRun.current === p.run_id) {
            setClipSelectionError(null);
            setClipSelectionNote("Transcription only. Select Scan Audio Peaks to find loud moments.");
          } else if (p.selection_error) {
            setClipSelectionError(p.selection_error);
            setClipSelectionNote(null);
            pushToast(
              "Peak scan incomplete",
              "warning",
              p.selection_error + " Use Scan Audio Peaks to retry.",
              5500
            );
          } else if (p.clips.length === 0) {
            setClipSelectionError(null);
            setClipSelectionNote(
              "No distinct bursts found. You can pick timestamps in Custom Clips."
            );
          } else {
            setClipSelectionError(null);
            setClipSelectionNote(null);
          }
          setClips(p.clips);
          break;
        }
        case "success": {
          flushPipelineBuffer();
          setIsProcessing(false);
          setPhaseLabel("Complete");
          setProgressPct(100);
          setCompletedElapsedSecs(p.elapsed_secs);
          setStatusText(p.message);
          if (p.session_id) {
            setActiveSessionId(p.session_id);
            if (loadThumbnailsRef.current) {
              void ensureSessionThumbnail(p.session_id, true);
            }
          }
          if (redirectedRun.current !== p.run_id) setActiveView((cur) => (cur === "input" ? (p.from_library ? "clips" : "transcript") : cur));
          if (p.from_library) {
            pushToast("Loaded from local library", "info", "Instant load — skipped re-download & transcription.");
          } else {
            pushToast("Transcription Complete", "success", p.message);
          }
          void refreshLogs();
          void refreshLibrary();
          break;
        }
        case "cancelled": {
          if (cancelledRunIdsRef.current.has(p.run_id)) break;
          cancelledRunIdsRef.current.add(p.run_id);
          flushPipelineBuffer();
          setIsProcessing(false);
          setPhaseLabel("Stopped");
          setProcessingSpeed(null);
          setStatusText("Stopped by user.");
          pushToast("Process Stopped", "warning", "Active worker terminated and VRAM released.");
          void refreshLogs();
          break;
        }
        case "error": {
          flushPipelineBuffer();
          setIsProcessing(false);
          setPhaseLabel("Error");
          setPipelineError(p.error);
          setStatusText(`Failed: ${p.error}`);
          setRetryBrowser("");
          if (p.error.startsWith("YouTube ")) {
            setActiveView("input");
            pushToast("YouTube download paused", "warning", "See Start for recovery options.");
          } else {
            pushToast("Processing interrupted", "error", "See Logs for details.");
          }
          void refreshLogs();
          break;
        }
      }
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlisten?.();
      if (pipelineFlushTimerRef.current !== null) {
        window.clearTimeout(pipelineFlushTimerRef.current);
        pipelineFlushTimerRef.current = null;
      }
    };
  }, [pushToast, refreshLogs, refreshLibrary, flushPipelineBuffer, schedulePipelineFlush, ensureSessionThumbnail]);

  // Listen for background YouTube thumbnail download completions
  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void listen<ThumbnailReadyPayload>("clipdive://thumbnail", (event) => {
      const payload = event.payload;
      if (!payload?.thumbnail_url) return;
      if (activeSessionIdRef.current === payload.session_id) {
        setSessionThumbnailUrl(payload.thumbnail_url);
        setThumbnailLoading(false);
      }
      setLibraryOverview((prev) =>
        prev
          ? {
              ...prev,
              entries: prev.entries.map((entry) =>
                entry.id === payload.session_id
                  ? { ...entry, thumbnail_url: payload.thumbnail_url }
                  : entry
              ),
            }
          : prev
      );
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // Subscribe to real-time CMD log lines (batched at ~4 Hz into 1,500-line ring buffer)
  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    const flushCmd = () => {
      cmdFlushTimerRef.current = null;
      const batch = pendingCmdLogsRef.current;
      if (batch.length === 0) return;
      pendingCmdLogsRef.current = [];
      setCmdLogs((prev) => [...prev, ...batch].slice(-1500));
    };

    void listen<CmdLogLine>("cmd-log-line", (event) => {
      pendingCmdLogsRef.current.push(event.payload);
      if (cmdFlushTimerRef.current === null) {
        cmdFlushTimerRef.current = window.setTimeout(flushCmd, 250);
      }
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlisten?.();
      if (cmdFlushTimerRef.current !== null) {
        window.clearTimeout(cmdFlushTimerRef.current);
        cmdFlushTimerRef.current = null;
      }
    };
  }, []);

  // Subscribe to silent background external tool setup progress ("tools-setup-progress")
  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void invoke<ToolsSetupProgressPayload>("get_tools_setup_status")
      .then((initial) => {
        if (cancelled) return;
        if (initial.active) {
          toolsSetupActiveRef.current = true;
          setToolsSetup(initial);
        }
      })
      .catch(() => {});

    void listen<ToolsSetupProgressPayload>("tools-setup-progress", (event) => {
      const payload = event.payload;
      if (payload.active) {
        toolsSetupActiveRef.current = true;
        setToolsSetup(payload);
      } else {
        const wasActive = toolsSetupActiveRef.current;
        toolsSetupActiveRef.current = false;
        setToolsSetup(null);
        if (wasActive) {
          void runEnvProbe();
          void refreshLogs();
        }
      }
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [runEnvProbe, refreshLogs]);

  // Subscribe to real-time download progress events (throttled ~4 Hz, StrictMode-safe)
  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const timers = downloadTimersRef.current;

    const flushDownloads = () => {
      downloadFlushTimerRef.current = null;
      const batch = pendingDownloadsRef.current;
      const items = Object.values(batch);
      if (items.length === 0) return;
      pendingDownloadsRef.current = {};

      setDownloads((prev) => {
        const next = [...prev];
        for (const payload of items) {
          const idx = next.findIndex((d) => d.id === payload.id);
          if (idx >= 0) {
            next[idx] = payload;
          } else {
            next.push(payload);
          }
        }
        return next.slice(-3);
      });
    };

    void listen<DownloadProgressPayload>("clipdive://download", (event) => {
      const payload = event.payload;

      const existingTimer = timers[payload.id];
      if (existingTimer !== undefined) {
        window.clearTimeout(existingTimer);
        delete timers[payload.id];
      }

      pendingDownloadsRef.current[payload.id] = payload;
      const isTerminal =
        payload.status === "completed" ||
        payload.status === "cancelled" ||
        payload.status === "error";

      if (isTerminal) {
        if (downloadFlushTimerRef.current !== null) {
          window.clearTimeout(downloadFlushTimerRef.current);
          downloadFlushTimerRef.current = null;
        }
        flushDownloads();
      } else if (downloadFlushTimerRef.current === null) {
        downloadFlushTimerRef.current = window.setTimeout(flushDownloads, 260);
      }

      if (payload.status === "completed" || payload.status === "cancelled") {
        const delayMs = payload.status === "completed" ? 5000 : 3500;
        timers[payload.id] = window.setTimeout(() => {
          delete timers[payload.id];
          setDownloads((prev) => prev.filter((d) => d.id !== payload.id));
        }, delayMs);
      }
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlisten?.();
      if (downloadFlushTimerRef.current !== null) {
        window.clearTimeout(downloadFlushTimerRef.current);
        downloadFlushTimerRef.current = null;
      }
      for (const timerId of Object.values(timers)) {
        window.clearTimeout(timerId);
      }
    };
  }, []);

  // Native OS drag-and-drop listener (StrictMode-safe)
  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    try {
      void getCurrentWebview()
        .onDragDropEvent((event) => {
          if (event.payload.type === "enter" || event.payload.type === "over") {
            setIsDraggingFile(true);
          } else if (event.payload.type === "leave") {
            setIsDraggingFile(false);
          } else if (event.payload.type === "drop") {
            setIsDraggingFile(false);
            const firstPath = event.payload.paths[0];
            if (!firstPath) return;
            void invoke<LocalMediaMeta>("inspect_local_file", { path: firstPath })
              .then((meta) => {
                setLocalMedia(meta);
                setUrlInput(meta.path);
                setActiveView("input");
                pushToast(
                  meta.is_video ? "Video Attached" : "Audio Attached",
                  "success",
                  `${meta.file_name} (${meta.size_formatted})`
                );
                void refreshLogs();
              })
              .catch((err) => {
                pushToast("Unsupported File", "warning", String(err));
              });
          }
        })
        .then((fn) => {
          if (cancelled) {
            fn();
          } else {
            unlisten = fn;
          }
        })
        .catch(() => {});
    } catch {
      // Ignore outside Tauri
    }

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [pushToast, refreshLogs]);

  // Singleton <audio> safe playback helpers
  const resolveClipBounds = useCallback(
    (clipId: string): { startSec: number; endSec: number } | null => {
      const autoClip = clipsRef.current.find((c) => c.id === clipId);
      if (autoClip) {
        const edit = clipEditsRef.current[clipId] ?? {
          startDelta: 0,
          endDelta: 0,
          aspectRatio: "9:16" as ClipAspectRatio,
        };
        const b = computeTrimmedBounds(autoClip, edit, totalAudioSecRef.current);
        return { startSec: b.startSec, endSec: b.endSec };
      }
      const customClip = customClipsRef.current.find((c) => c.id === clipId);
      if (customClip) {
        const edit = customEditsRef.current[clipId] ?? {
          startDelta: 0,
          endDelta: 0,
          aspectRatio: "9:16" as ClipAspectRatio,
        };
        const b = computeTrimmedBounds(customClip, edit, totalAudioSecRef.current);
        return { startSec: b.startSec, endSec: b.endSec };
      }
      if (activeClipBoundsRef.current?.clipId === clipId) {
        return {
          startSec: activeClipBoundsRef.current.startSec,
          endSec: activeClipBoundsRef.current.endSec,
        };
      }
      return null;
    },
    []
  );

  const syncActiveClipTrimBounds = useCallback(
    (clipId: string, nextStart: number, nextEnd: number) => {
      if (activeClipBoundsRef.current?.clipId !== clipId) return;
      activeClipBoundsRef.current = { clipId, startSec: nextStart, endSec: nextEnd };
      clipStopAtSecRef.current = nextEnd;
      const el = audioRef.current;
      if (el && el.readyState >= 1) {
        const cur = el.currentTime;
        if (cur < nextStart || cur > nextEnd) {
          const clamped = Math.min(nextEnd, Math.max(nextStart, cur));
          try {
            el.currentTime = clamped;
          } catch {
            // ignore
          }
          setAudioPositionSecs(clamped);
        }
      } else {
        setAudioPositionSecs((prev) =>
          prev < nextStart || prev > nextEnd
            ? Math.min(nextEnd, Math.max(nextStart, prev))
            : prev
        );
      }
    },
    []
  );

  const safePauseAudio = useCallback(() => {
    try {
      const el = audioRef.current;
      if (el && !el.paused) {
        el.pause();
      }
    } catch {
      // ignore
    }
    clipStopAtSecRef.current = null;
    activeClipBoundsRef.current = null;
    setAudioPlaying(false);
    setActivePlayingClipId(null);
  }, []);

  const safeStopAudio = useCallback(() => {
    try {
      const el = audioRef.current;
      if (el) {
        el.pause();
        if (el.readyState >= 1) {
          el.currentTime = 0;
        }
      }
    } catch {
      // ignore
    }
    pendingSeekRef.current = null;
    pendingPlayAfterMetadataRef.current = false;
    clipStopAtSecRef.current = null;
    activeClipBoundsRef.current = null;
    setAudioPlaying(false);
    setAudioPositionSecs(0);
    setActivePlayingClipId(null);
  }, []);

  const safeSeekAndPlay = useCallback(
    async (startSec: number, stopAtSec: number | null, clipId: string | null) => {
      const el = audioRef.current;
      if (!el || !audioStreamUrl) {
        pushToast("Audio Not Ready", "warning", "Audio stream is not loaded for this session.");
        return;
      }

      const maxBound = totalAudioSec > 0 ? totalAudioSec : Number.MAX_SAFE_INTEGER;
      const targetSec = Math.min(maxBound, Math.max(0, startSec));
      if (!clipId || stopAtSec === null) {
        activeClipBoundsRef.current = null;
      }
      clipStopAtSecRef.current = stopAtSec;
      setActivePlayingClipId(clipId);

      try {
        if (el.readyState >= 1) {
          el.currentTime = targetSec;
          setAudioPositionSecs(targetSec);
          await el.play();
          setAudioPlaying(true);
        } else {
          pendingSeekRef.current = targetSec;
          pendingPlayAfterMetadataRef.current = true;
          el.load();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        reportErrorToBackend("SingletonAudioPlay", msg);
        activeClipBoundsRef.current = null;
        clipStopAtSecRef.current = null;
        setAudioPlaying(false);
        setActivePlayingClipId(null);
        pushToast("Playback Error", "error", msg);
      }
    },
    [audioStreamUrl, totalAudioSec, pushToast, reportErrorToBackend]
  );

  const handlePlayClip = useCallback(
    (clipId: string, startSec: number, endSec: number) => {
      const safeStart = Math.max(0, startSec);
      const safeEnd = Math.max(safeStart + 0.1, endSec);
      const el = audioRef.current;
      const cur =
        el && el.readyState >= 1 && activeClipBoundsRef.current?.clipId === clipId
          ? el.currentTime
          : activePlayingClipId === clipId
            ? audioPositionSecs
            : -1;
      const seekTo = cur < safeStart || cur >= safeEnd - 0.05 ? safeStart : cur;
      activeClipBoundsRef.current = { clipId, startSec: safeStart, endSec: safeEnd };
      void safeSeekAndPlay(seekTo, safeEnd, clipId);
    },
    [activePlayingClipId, audioPositionSecs, safeSeekAndPlay]
  );

  const handleScrubAudio = useCallback(
    (clipId: string, targetSec: number) => {
      const bounds = resolveClipBounds(clipId);
      if (bounds) {
        const clamped = Math.min(bounds.endSec, Math.max(bounds.startSec, targetSec));
        activeClipBoundsRef.current = {
          clipId,
          startSec: bounds.startSec,
          endSec: bounds.endSec,
        };
        void safeSeekAndPlay(clamped, bounds.endSec, clipId);
        return;
      }
      void safeSeekAndPlay(targetSec, null, clipId);
    },
    [resolveClipBounds, safeSeekAndPlay]
  );

  const handleResetClipPlayhead = useCallback(
    (clipId: string, targetSec: number) => {
      const bounds = resolveClipBounds(clipId);
      if (!bounds) return;
      const { startSec, endSec } = bounds;
      const clamped = Math.min(endSec, Math.max(startSec, targetSec));
      activeClipBoundsRef.current = { clipId, startSec, endSec };
      clipStopAtSecRef.current = endSec;
      setActivePlayingClipId(clipId);
      setAudioPositionSecs(clamped);
      const el = audioRef.current;
      if (el && el.readyState >= 1) {
        try {
          el.currentTime = clamped;
        } catch {
          // ignore
        }
      }
    },
    [resolveClipBounds]
  );

  const handleStepAudio = useCallback(
    (clipId: string, deltaSec: number, fallbackAnchorSec: number) => {
      const bounds = resolveClipBounds(clipId);
      const base =
        activePlayingClipId === clipId
          ? audioPositionSecs
          : fallbackAnchorSec;
      if (bounds) {
        const nextSec = Math.min(bounds.endSec, Math.max(bounds.startSec, base + deltaSec));
        activeClipBoundsRef.current = {
          clipId,
          startSec: bounds.startSec,
          endSec: bounds.endSec,
        };
        void safeSeekAndPlay(nextSec, bounds.endSec, clipId);
        return;
      }
      const maxBound = totalAudioSec > 0 ? totalAudioSec : Number.MAX_SAFE_INTEGER;
      const nextSec = Math.min(maxBound, Math.max(0, base + deltaSec));
      void safeSeekAndPlay(nextSec, null, clipId);
    },
    [activePlayingClipId, audioPositionSecs, totalAudioSec, resolveClipBounds, safeSeekAndPlay]
  );

  const handleToggleSpacebarPlay = useCallback(async () => {
    const el = audioRef.current;
    if (!el || !audioStreamUrl) return;
    if (audioPlaying) {
      safePauseAudio();
      return;
    }
    try {
      clipStopAtSecRef.current = null;
      activeClipBoundsRef.current = null;
      if (el.readyState >= 1) {
        await el.play();
        setAudioPlaying(true);
      } else {
        pendingSeekRef.current = 0;
        pendingPlayAfterMetadataRef.current = true;
        el.load();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      reportErrorToBackend("SpacebarAudioPlay", msg);
      pushToast("Playback Error", "error", msg);
    }
  }, [audioStreamUrl, audioPlaying, safePauseAudio, pushToast, reportErrorToBackend]);

  const visiblePeaks = useMemo(() => {
    if (isProcessing) {
      return peaks.filter((p) => p.timestamp_sec <= currentAudioSec + 1.0);
    }
    return peaks;
  }, [isProcessing, peaks, currentAudioSec]);

  const displaySegments = useMemo(() => {
    if (ignoreOtherLanguage && !isProcessing && filteredSegments !== null) {
      return filteredSegments;
    }
    if (selectedLanguage === "hinglish") {
      return convertSegmentsToHinglish(segments);
    }
    return segments;
  }, [segments, selectedLanguage, ignoreOtherLanguage, isProcessing, filteredSegments]);

  const handleToggleIgnoreOtherLanguage = useCallback(
    async (enabled: boolean) => {
      setIgnoreOtherLanguage(enabled);
      if (segments.length === 0) {
        setFilteredSegments(null);
        return;
      }
      try {
        const res = await invoke<{ segments: Segment[]; clips: ClipCandidate[] }>(
          "filter_session_language",
          {
            language: selectedLanguage,
            ignoreOtherLanguage: enabled,
          }
        );
        if (!isProcessing) {
          setFilteredSegments(enabled ? res.segments : null);
          setClips(res.clips);
          setClipsExhausted(false);
        }
        if (enabled) {
          pushToast(
            "Other Language Ignored",
            "info",
            `Kept ${res.segments.length} target-language segment(s) & updated ${res.clips.length} auto clip(s).`
          );
        }
      } catch (err) {
        pushToast("Language Filter Failed", "error", String(err));
      }
    },
    [segments.length, selectedLanguage, isProcessing, pushToast]
  );

  // Re-apply active language filter whenever the language mode or base segments change (after processing completes).
  useEffect(() => {
    if (!ignoreOtherLanguage || isProcessing || segments.length === 0) {
      if (!ignoreOtherLanguage || segments.length === 0) {
        setFilteredSegments(null);
      }
      return;
    }
    let cancelled = false;
    void invoke<{ segments: Segment[]; clips: ClipCandidate[] }>(
      "filter_session_language",
      {
        language: selectedLanguage,
        ignoreOtherLanguage: true,
      }
    )
      .then((res) => {
        if (cancelled) return;
        setFilteredSegments(res.segments);
        setClips(res.clips);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [ignoreOtherLanguage, selectedLanguage, isProcessing, segments]);

  const liveLines = useMemo(
    () => buildMergedTranscript(displaySegments, visiblePeaks),
    [displaySegments, visiblePeaks]
  );

  const copyText = useCallback(
    async (text: string, toastTitle: string) => {
      if (!text.trim()) {
        pushToast("Nothing to copy yet", "warning");
        return;
      }
      try {
        await invoke("copy_to_clipboard", { text });
        pushToast(toastTitle, "success");
      } catch {
        try {
          await navigator.clipboard.writeText(text);
          pushToast(toastTitle, "success");
        } catch {
          pushToast("Clipboard access failed", "error");
        }
      }
    },
    [pushToast]
  );

  const handleBrowseFile = async (filter?: "audio" | "video") => {
    try {
      const meta = await invoke<LocalMediaMeta | null>("pick_media_file", {
        filter: filter ?? null,
      });
      if (meta) {
        setLocalMedia(meta);
        setUrlInput(meta.path);
        pushToast(
          meta.is_video ? "Video Attached" : "Audio Attached",
          "success",
          `${meta.file_name} (${meta.size_formatted})`
        );
        void refreshLogs();
      }
    } catch (err) {
      pushToast("File Selection Error", "error", String(err));
    }
  };

  const handleClearMedia = () => {
    setUrlInput("");
    setLocalMedia(null);
  };

  const handleStartTranscription = useCallback(async (youtubeBrowser?: string) => {
    if (scanBusy) return;
    const target = localMedia?.path ?? urlInput.trim();
    if (!target) {
      pushToast("Missing Source", "warning", "Paste a YouTube link or attach a file first.");
      return;
    }

    safeStopAudio();
    if (pipelineFlushTimerRef.current !== null) {
      window.clearTimeout(pipelineFlushTimerRef.current);
      pipelineFlushTimerRef.current = null;
    }
    pendingSegmentsRef.current = [];
    seenSegmentKeysRef.current.clear();
    pendingProgressRef.current = null;
    setActiveSessionId(null);
    setSessionThumbnailUrl(null);
    setThumbnailLoading(false);
    setVideoTitle("");
    setAudioStreamUrl(null);
    setPipelineError(null);
    setCompletedElapsedSecs(null);
    setPhaseLabel("Initializing");
    setProcessingSpeed(null);
    setCurrentAudioSec(0);
    setTotalAudioSec(localMedia?.duration ?? 0);
    setProgressPct(0);
    setDetectedLanguage(null);
    setTranscriptLanguage(selectedLanguage);
    setPeaks([]);
    setSegments([]);
    setFilteredSegments(null);
    setClips([]);
    setClipsExhausted(false);
    setClipSelectionError(null);
    setClipSelectionNote(null);
    setFindingMoreClips(false);
    setReviewedClipIds(new Set());
    setNewlyAddedClipIds(new Set());
    resetStudio(); setClipEdits({});
    hydrateCustomClipsFromSession([]);
    setActiveSourceUrl(
      target.startsWith("http://") || target.startsWith("https://") ? target : null
    );
    setStatusText(
      toolsSetupActiveRef.current
        ? "Finishing initial tool setup..."
        : "Checking library & initializing media source..."
    );

    runCounterRef.current += 1;
    const nextRunId = Date.now() * 100 + (runCounterRef.current % 100);
    liveHinglish.current = selectedLanguage === "hinglish";
    activeRunIdRef.current = nextRunId;
    setIsProcessing(true);

    try {
      transcriptOnlyRun.current = transcriptionOnly ? nextRunId : null;
      const res = await invoke<StartTranscriptionResult>("start_transcription", {
        transcriptionOnly,
        urlOrPath: target,
        youtubeBrowser: youtubeBrowser ?? null,
        model: selectedModel,
        language: selectedLanguage,
        ignoreOtherLanguage,
        runId: nextRunId,
      });
      activeRunIdRef.current = res.run_id;
      transcriptOnlyRun.current = transcriptionOnly ? res.run_id : null;

      if (res.cached_session) {
        const loaded = res.cached_session;
        setIsProcessing(false);
        setPhaseLabel("Complete");
        setProgressPct(100);
        setActiveSessionId(loaded.meta.id);
        setVideoTitle(loaded.meta.title);
        setTotalAudioSec(loaded.meta.total_duration);
        setDetectedLanguage(loaded.detected_language);
        const normLang =
          normalizeLanguageMode(loaded.meta.selected_language) ??
          normalizeLanguageMode(loaded.detected_language);
        if (normLang) {
          setSelectedLanguage(normLang);
        }
        setTranscriptLanguage(loaded.meta.selected_language ?? loaded.detected_language);
        setSegments(loaded.segments);
        setFilteredSegments(null);
        setPeaks(loaded.peaks);
        setClips(loaded.clips);
        setClipSelectionError(null);
        setClipSelectionNote(null);
        hydrateCustomClipsFromSession(loaded.custom_clips);
        setAudioStreamUrl(loaded.stream_url);
        setActiveSourceUrl(loaded.meta.source_url);
        setSessionThumbnailUrl(loaded.thumbnail_url ?? null);
        setThumbnailLoading(false);
        if (
          !loaded.thumbnail_url &&
          loadThumbnailsRef.current &&
          (loaded.meta.source_kind === "youtube" || Boolean(loaded.meta.video_id))
        ) {
          void ensureSessionThumbnail(loaded.meta.id, true);
        }
        setCompletedElapsedSecs(loaded.meta.timing.total_secs);
        setStatusText("Loaded from local library");
        setActiveView(cur => cur === "input" ? (transcriptionOnly ? "transcript" : "clips") : cur);
        pushToast(
          "Loaded from local library",
          "info",
          "Instant load — skipped re-download & transcription."
        );
        void refreshLibrary();
      }

      void refreshLogs();
    } catch (err) {
      setIsProcessing(false);
      const msg = String(err);
      setPipelineError(msg);
      pushToast("Failed to Start", "error", msg);
    }
  }, [transcriptionOnly, scanBusy, resetStudio, localMedia, urlInput, selectedModel, selectedLanguage, ignoreOtherLanguage, safeStopAudio, pushToast, refreshLogs, refreshLibrary, ensureSessionThumbnail, hydrateCustomClipsFromSession]);

  const handleStopTranscription = useCallback(async () => {
    try {
      if (scanning && clips.length > 0) {
        setFinishing(true);
        await invoke("finish_discovery");
      } else {
        await invoke("stop_transcription");
      }
    } catch (err) {
      setFinishing(false);
      pushToast("Stop Error", "error", String(err));
    }
  }, [pushToast, scanning, clips.length]);

  const handleDeleteAutoClips = useCallback(
    async (clipIds: string[]) => {
      if (clipIds.length === 0) return;
      if (activePlayingClipId && clipIds.includes(activePlayingClipId)) {
        safePauseAudio();
      }
      try {
        const remaining = await invoke<ClipCandidate[]>("delete_auto_clips", { clipIds });
        setClips(remaining);
        const delSet = new Set(clipIds);
        setReviewedClipIds((prev) => {
          const next = new Set(prev);
          for (const id of delSet) next.delete(id);
          return next;
        });
        setNewlyAddedClipIds((prev) => {
          const next = new Set(prev);
          for (const id of delSet) next.delete(id);
          return next;
        });
        setClipEdits((prev) => {
          const next = { ...prev };
          for (const id of delSet) delete next[id];
          return next;
        });
        pushToast(
          `Deleted ${clipIds.length} Clip${clipIds.length === 1 ? "" : "s"}`,
          "info",
          `${remaining.length} clip${remaining.length === 1 ? "" : "s"} remaining.`
        );
        void refreshLibrary();
        void refreshLogs();
      } catch (err) {
        pushToast("Delete Clips Failed", "error", String(err));
      }
    },
    [activePlayingClipId, safePauseAudio, pushToast, refreshLibrary, refreshLogs]
  );

  const handleReprocessClipsAudio = useCallback(async () => {
    if (isProcessing) return;
    safePauseAudio();
    if (pipelineFlushTimerRef.current !== null) {
      window.clearTimeout(pipelineFlushTimerRef.current);
      pipelineFlushTimerRef.current = null;
    }
    pendingSegmentsRef.current = [];
    seenSegmentKeysRef.current.clear();
    pendingProgressRef.current = null;
    setPipelineError(null);
    setCompletedElapsedSecs(null);
    setPhaseLabel("Reprocessing Audio");
    setProcessingSpeed(null);
    setCurrentAudioSec(0);
    setProgressPct(0);
    setDetectedLanguage(null);
    setTranscriptLanguage(selectedLanguage);
    setSegments([]);
    setFilteredSegments(null);
    setClips([]);
    setClipsExhausted(false);
    setClipSelectionError(null);
    setClipSelectionNote(null);
    setFindingMoreClips(false);
    setReviewedClipIds(new Set());
    setNewlyAddedClipIds(new Set());
    resetStudio(); setClipEdits({});
    setStatusText(`Reprocessing audio with language=${selectedLanguage}...`);

    runCounterRef.current += 1;
    const nextRunId = Date.now() * 100 + (runCounterRef.current % 100);
    liveHinglish.current = selectedLanguage === "hinglish";
    activeRunIdRef.current = nextRunId;
    setIsProcessing(true);

    try {
      const actualRunId = await invoke<number>("reprocess_clips_audio", {
        model: selectedModel,
        language: selectedLanguage,
        ignoreOtherLanguage,
        runId: nextRunId,
      });
      activeRunIdRef.current = actualRunId;
      void refreshLogs();
    } catch (err) {
      setIsProcessing(false);
      const msg = String(err);
      setPipelineError(msg);
      pushToast("Reprocess Failed", "error", msg);
    }
  }, [isProcessing, selectedModel, selectedLanguage, ignoreOtherLanguage, safePauseAudio, pushToast, refreshLogs]);

  const handleLoadLibrarySession = useCallback(
    async (id: string) => {
      try {
        safeStopAudio();
        const loaded = await invoke<LoadedSessionPayload>("load_library_session", { id });
        setActiveSessionId(loaded.meta.id);
        setVideoTitle(loaded.meta.title);
        setTotalAudioSec(loaded.meta.total_duration);
        setDetectedLanguage(loaded.detected_language);
        const normLang =
          normalizeLanguageMode(loaded.meta.selected_language) ??
          normalizeLanguageMode(loaded.detected_language);
        if (normLang) {
          setSelectedLanguage(normLang);
        }
        setTranscriptLanguage(loaded.meta.selected_language ?? loaded.detected_language);
        setSegments(loaded.segments);
        setFilteredSegments(null);
        setPeaks(loaded.peaks);
        setClips(loaded.clips);
        hydrateCustomClipsFromSession(loaded.custom_clips);
        setClipsExhausted(false);
        setClipSelectionError(null);
        setClipSelectionNote(null);
        setFindingMoreClips(false);
        setReviewedClipIds(new Set());
        setNewlyAddedClipIds(new Set());
        resetStudio(); setClipEdits({});
        setAudioStreamUrl(loaded.stream_url);
        setActiveSourceUrl(loaded.meta.source_url);
        setSessionThumbnailUrl(loaded.thumbnail_url ?? null);
        setThumbnailLoading(false);
        if (
          !loaded.thumbnail_url &&
          loadThumbnailsRef.current &&
          (loaded.meta.source_kind === "youtube" || Boolean(loaded.meta.video_id))
        ) {
          void ensureSessionThumbnail(loaded.meta.id, true);
        }
        setCompletedElapsedSecs(loaded.meta.timing.total_secs);
        setPhaseLabel("Complete");
        setProgressPct(100);
        setPipelineError(null);
        setActiveView("clips");
        pushToast("Loaded from local library", "success", loaded.meta.title);
        void refreshLogs();
      } catch (err) {
        pushToast("Load Session Failed", "error", String(err));
      }
    },
    [safeStopAudio, pushToast, refreshLogs, ensureSessionThumbnail, hydrateCustomClipsFromSession]
  );

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void listen<{ progress: number; message: string }>("clipdive://evaluator", (event) => {
      setRelookProgress(event.payload.progress);
      setRelookStatus(event.payload.message);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const streamPicks = useCallback((replace: boolean) => {
    const channel = new Channel<ClipCandidate>();
    channel.onmessage = clip => {
      const first = replace;
      replace = false;
      setClips(prev => first ? [clip] : prev.some(c => c.id === clip.id) ? prev : [...prev, clip]);
    };
    return channel;
  }, []);

  const handlePeakScan = useCallback(async () => {
    const onClip = streamPicks(true);
    setRelookingClips(true);
    setRelookProgress(0);
    setRelookStatus("Measuring audio peaks...");
    setClipSelectionError(null);
    setClipSelectionNote(null);
    try {
      const res = await invoke<{
        clips: ClipCandidate[];
        provider: string;
        peaks: AudioPeak[];
        elapsed_secs: number;
        selection_error?: string | null;
      }>("rescan_audio_peaks", {
        onClip,
        language: selectedLanguage,
        ignoreOtherLanguage,
      });
      setClips(res.clips);
      setPeaks(res.peaks);
      setClipsExhausted(false);
      if (res.clips.length === 0) {
        const detail =
          res.selection_error?.trim() ||
          `No distinct peaks found via ${res.provider}. Try Custom Clips.`;
        if (res.selection_error?.trim()) {
          setClipSelectionError(detail);
          setClipSelectionNote(null);
        } else {
          setClipSelectionNote(detail);
        }
        pushToast("No Peaks Found", "warning", detail, 5500);
      } else {
        setClipSelectionError(null);
        setClipSelectionNote(null);
        pushToast(
          "Peak Scan Complete",
          "success",
          `Found ${res.clips.length} clips from ${res.peaks.length} peaks via ${res.provider} (${res.elapsed_secs.toFixed(1)}s).`,
          5500
        );
      }
      void refreshLibrary();
      void refreshLogs();
    } catch (err) {
      const msg = String(err);
      if (!msg.toLowerCase().includes("cancelled")) {
        setClipSelectionError(msg);
        pushToast("Peak Scan Failed", "error", msg, 5500);
      } else {
        pushToast("Peak Scan Stopped", "info", "Cancelled before completion.");
      }
      void refreshLogs();
    } finally {
      onClip.onmessage = () => {};
      setRelookingClips(false);
      setRelookProgress(0);
      setRelookStatus("");
    }
  }, [selectedLanguage, ignoreOtherLanguage, pushToast, refreshLibrary, refreshLogs, streamPicks]);

  const handleFindMoreClips = useCallback(async () => {
    const onClip = streamPicks(false);
    setFindingMoreClips(true);
    setRelookProgress(0);
    setRelookStatus("Finding the next strongest audio peaks...");
    setClipSelectionError(null);
    setClipSelectionNote(null);
    try {
      const res = await invoke<FindMoreClipsResponse>("find_more_clips", {
        onClip,
        language: selectedLanguage,
        ignoreOtherLanguage,
      });
      setPeaks(res.peaks);
      setClips(res.all_clips);
      if (res.added_clips.length > 0) {
        setClipSelectionError(null);
        setClipSelectionNote(null);
        setNewlyAddedClipIds((prev) => {
          const next = new Set(prev);
          for (const c of res.added_clips) {
            next.add(c.id);
          }
          return next;
        });
        setClipsExhausted(false);
        pushToast(
          `Found ${res.added_clips.length} More Clip${res.added_clips.length === 1 ? "" : "s"}`,
          "success",
          `${res.all_clips.length} clips ready for review.`
        );
      } else {
        setClipsExhausted(true);
        if (res.all_clips.length === 0) {
          setClipSelectionNote(
            "No more distinct peaks found. You can pick timestamps in Custom Clips."
          );
          pushToast(
            "No More Audio Peaks",
            "info",
            "No more distinct peaks found. You can pick timestamps in Custom Clips."
          );
        } else {
          pushToast(
            "No More Distinct Clips Found",
            "info",
            "No more distinct peaks found. You can pick timestamps in Custom Clips."
          );
        }
      }
      void refreshLibrary();
      void refreshLogs();
    } catch (err) {
      const msg = String(err);
      if (!msg.toLowerCase().includes("cancelled")) {
        setClipSelectionError(msg);
        pushToast("Clip Discovery Failed", "error", msg, 5500);
      } else {
        pushToast("Find More Clips Stopped", "info", "Cancelled before completion.");
      }
    } finally {
      onClip.onmessage = () => {};
      setFindingMoreClips(false);
      setRelookProgress(0);
      setRelookStatus("");
    }
  }, [selectedLanguage, ignoreOtherLanguage, pushToast, refreshLibrary, refreshLogs, streamPicks]);

  const handleToggleReviewedClip = useCallback((clipId: string) => {
    setReviewedClipIds((prev) => {
      const next = new Set(prev);
      if (next.has(clipId)) {
        next.delete(clipId);
      } else {
        next.add(clipId);
      }
      return next;
    });
  }, []);

  const persistDefaultAspectRatio = useCallback((next: BaseClipAspectRatio) => {
    defaultAspectRatioRef.current = next;
    setDefaultAspectRatio(next);
    try {
      window.localStorage.setItem(DEFAULT_ASPECT_RATIO_STORAGE_KEY, next);
    } catch {
      // ignore storage quota errors
    }
  }, []);

  const persistDefaultIncludeCam = useCallback((next: boolean) => {
    defaultIncludeCamRef.current = next;
    setDefaultIncludeCam(next);
    try {
      window.localStorage.setItem(DEFAULT_INCLUDE_CAM_STORAGE_KEY, String(next));
    } catch {
      // ignore storage quota errors
    }
  }, []);

  const persistDefaultBurnCaptions = useCallback((next: boolean) => {
    defaultBurnCaptionsRef.current = next;
    setDefaultBurnCaptions(next);
    try {
      window.localStorage.setItem(DEFAULT_BURN_CAPTIONS_STORAGE_KEY, String(next));
    } catch {
      // ignore storage quota errors
    }
  }, []);

  const handleUpdateClipEdit = useCallback(
    (clipId: string, patch: Partial<ClipTrimEdit>) => {
      if (patch.aspectRatio !== undefined) {
        persistDefaultAspectRatio(getBaseAspectRatio(patch.aspectRatio));
        if (patch.aspectRatio === "9:16+cam" || patch.aspectRatio === "1:1+cam") {
          persistDefaultIncludeCam(true);
        } else if (patch.aspectRatio === "9:16" || patch.aspectRatio === "1:1") {
          persistDefaultIncludeCam(false);
        }
      }
      if (patch.burnCaptions !== undefined) {
        persistDefaultBurnCaptions(patch.burnCaptions);
      }
      const cur = clipEditsRef.current[clipId] ?? {
        startDelta: 0,
        endDelta: 0,
        aspectRatio: combineAspectWithCam(
          defaultAspectRatioRef.current,
          defaultIncludeCamRef.current
        ),
        burnCaptions: defaultBurnCaptionsRef.current,
      };
      const nextEdit = { ...cur, ...patch };
      const nextMap = { ...clipEditsRef.current, [clipId]: nextEdit };
      clipEditsRef.current = nextMap;
      setClipEdits(nextMap);

      if (patch.startDelta !== undefined || patch.endDelta !== undefined) {
        const clip = clipsRef.current.find((c) => c.id === clipId);
        if (clip) {
          const { startSec, endSec } = computeTrimmedBounds(
            clip,
            nextEdit,
            totalAudioSecRef.current
          );
          syncActiveClipTrimBounds(clipId, startSec, endSec);
        }
      }
    },
    [
      persistDefaultAspectRatio,
      persistDefaultIncludeCam,
      persistDefaultBurnCaptions,
      syncActiveClipTrimBounds,
    ]
  );

  const handleAddCustomClips = useCallback(
    (newClips: ClipCandidate[]) => {
      const nextClips = [...customClipsRef.current, ...newClips];
      customClipsRef.current = nextClips;
      setCustomClips(nextClips);
      persistSessionCustomClips(activeSessionIdRef.current, nextClips, customEditsRef.current);
    },
    [persistSessionCustomClips]
  );

  const handleRemoveCustomClip = useCallback(
    (clipId: string) => {
      if (activePlayingClipId === clipId) {
        safePauseAudio();
      }
      const nextClips = customClipsRef.current.filter((c) => c.id !== clipId);
      const nextEdits = { ...customEditsRef.current };
      delete nextEdits[clipId];
      customClipsRef.current = nextClips;
      customEditsRef.current = nextEdits;
      setCustomClips(nextClips);
      setCustomEdits(nextEdits);
      setReviewedCustomClipIds((prev) => {
        if (!prev.has(clipId)) return prev;
        const next = new Set(prev);
        next.delete(clipId);
        return next;
      });
      persistSessionCustomClips(activeSessionIdRef.current, nextClips, nextEdits);
    },
    [activePlayingClipId, safePauseAudio, persistSessionCustomClips]
  );

  const handleClearCustomClips = useCallback(() => {
    safePauseAudio();
    customClipsRef.current = [];
    customEditsRef.current = {};
    setCustomClips([]);
    setReviewedCustomClipIds(new Set());
    setCustomEdits({});
    persistSessionCustomClips(activeSessionIdRef.current, [], {});
  }, [safePauseAudio, persistSessionCustomClips]);

  const handleToggleReviewedCustomClip = useCallback((clipId: string) => {
    setReviewedCustomClipIds((prev) => {
      const next = new Set(prev);
      if (next.has(clipId)) {
        next.delete(clipId);
      } else {
        next.add(clipId);
      }
      return next;
    });
  }, []);

  const handleUpdateCustomEdit = useCallback(
    (clipId: string, patch: Partial<ClipTrimEdit>) => {
      if (patch.aspectRatio !== undefined) {
        persistDefaultAspectRatio(getBaseAspectRatio(patch.aspectRatio));
        if (patch.aspectRatio === "9:16+cam" || patch.aspectRatio === "1:1+cam") {
          persistDefaultIncludeCam(true);
        } else if (patch.aspectRatio === "9:16" || patch.aspectRatio === "1:1") {
          persistDefaultIncludeCam(false);
        }
      }
      if (patch.burnCaptions !== undefined) {
        persistDefaultBurnCaptions(patch.burnCaptions);
      }
      const cur = customEditsRef.current[clipId] ?? {
        startDelta: 0,
        endDelta: 0,
        aspectRatio: combineAspectWithCam(
          defaultAspectRatioRef.current,
          defaultIncludeCamRef.current
        ),
        burnCaptions: defaultBurnCaptionsRef.current,
      };
      const nextEdit = { ...cur, ...patch };
      const nextEdits: Record<string, ClipTrimEdit> = {
        ...customEditsRef.current,
        [clipId]: nextEdit,
      };
      customEditsRef.current = nextEdits;
      setCustomEdits(nextEdits);
      persistSessionCustomClips(activeSessionIdRef.current, customClipsRef.current, nextEdits);

      if (patch.startDelta !== undefined || patch.endDelta !== undefined) {
        const clip = customClipsRef.current.find((c) => c.id === clipId);
        if (clip) {
          const { startSec, endSec } = computeTrimmedBounds(
            clip,
            nextEdit,
            totalAudioSecRef.current
          );
          syncActiveClipTrimBounds(clipId, startSec, endSec);
        }
      }
    },
    [
      persistDefaultAspectRatio,
      persistDefaultIncludeCam,
      persistDefaultBurnCaptions,
      persistSessionCustomClips,
      syncActiveClipTrimBounds,
    ]
  );

  const handleAttachCustomSource = useCallback(
    async (urlOrPath: string) => {
      try {
        safeStopAudio();
        const res = await invoke<AttachCustomMediaResponse>("attach_custom_media_source", {
          urlOrPath,
        });
        resetStudio();
        if (res.cached_session) {
          const loaded = res.cached_session;
          setActiveSessionId(loaded.meta.id);
          setVideoTitle(loaded.meta.title);
          setTotalAudioSec(loaded.meta.total_duration);
          setDetectedLanguage(loaded.detected_language);
          const normLang =
            normalizeLanguageMode(loaded.meta.selected_language) ??
            normalizeLanguageMode(loaded.detected_language);
          if (normLang) {
            setSelectedLanguage(normLang);
          }
          setTranscriptLanguage(loaded.meta.selected_language ?? loaded.detected_language);
          setSegments(loaded.segments);
          setFilteredSegments(null);
          setPeaks(loaded.peaks);
          setClips(loaded.clips);
          setClipSelectionError(null);
          setClipSelectionNote(null);
          hydrateCustomClipsFromSession(loaded.custom_clips);
          setAudioStreamUrl(loaded.stream_url);
          setActiveSourceUrl(loaded.meta.source_url);
          setSessionThumbnailUrl(loaded.thumbnail_url ?? null);
          setThumbnailLoading(false);
          if (
            !loaded.thumbnail_url &&
            loadThumbnailsRef.current &&
            (loaded.meta.source_kind === "youtube" || Boolean(loaded.meta.video_id))
          ) {
            void ensureSessionThumbnail(loaded.meta.id, true);
          }
          setCompletedElapsedSecs(loaded.meta.timing.total_secs);
          pushToast("Loaded From Library", "success", loaded.meta.title);
        } else {
          setActiveSessionId(null);
          setSessionThumbnailUrl(null);
          setThumbnailLoading(false);
          setVideoTitle(res.title);
          setTotalAudioSec(res.duration);
          setAudioStreamUrl(res.stream_url);
          setActiveSourceUrl(res.source_url);
          setSegments([]);
          setFilteredSegments(null);
          setPeaks([]);
          setClips([]);
          setClipSelectionError(null);
          setClipSelectionNote(null);
          hydrateCustomClipsFromSession([]);
          setDetectedLanguage(null);
          setTranscriptLanguage(null);
          pushToast(
            "Media Attached for Custom Clips",
            "success",
            res.stream_url ? res.title : "YouTube / URL clip export ready."
          );
        }
        void refreshLogs();
      } catch (err) {
        pushToast("Failed to Attach Source", "error", String(err));
      }
    },
    [safeStopAudio, pushToast, refreshLogs, ensureSessionThumbnail, hydrateCustomClipsFromSession]
  );

  const handleBrowseCustomSource = useCallback(async () => {
    try {
      const meta = await invoke<LocalMediaMeta | null>("pick_media_file");
      if (meta) {
        setLocalMedia(meta);
        await handleAttachCustomSource(meta.path);
      }
    } catch (err) {
      pushToast("File Selection Error", "error", String(err));
    }
  }, [handleAttachCustomSource, pushToast]);

  const handleUnloadSession = useCallback(async () => {
    try {
      safeStopAudio();
      const el = audioRef.current;
      if (el) {
        el.removeAttribute("src");
        el.load();
      }
      setAudioStreamUrl(null);
      await invoke("unload_session");
      pendingSegmentsRef.current = [];
      seenSegmentKeysRef.current.clear();
      pendingProgressRef.current = null;
      setActiveSessionId(null);
      setSessionThumbnailUrl(null);
      setThumbnailLoading(false);
      setAudioStreamUrl(null);
      setActiveSourceUrl(null);
      setLocalMedia(null);
      setUrlInput("");
      setVideoTitle("");
      setDetectedLanguage(null);
      setTranscriptLanguage(null);
      setTotalAudioSec(0);
      setSegments([]);
      setFilteredSegments(null);
      setPeaks([]);
      setClips([]);
      setClipsExhausted(false);
      setClipSelectionError(null);
      setClipSelectionNote(null);
      setFindingMoreClips(false);
      setReviewedClipIds(new Set());
      setNewlyAddedClipIds(new Set());
      resetStudio(); setClipEdits({});
      hydrateCustomClipsFromSession([]);
      setCompletedElapsedSecs(null);
      setPipelineError(null);
      setPhaseLabel("Initializing");
      setProgressPct(0);
      setStatusText("");
      setProcessingSpeed(null);
      setCurrentAudioSec(0);
      pushToast("Session Unloaded", "info", "Memory cleared; library files kept on disk.");
      void refreshLogs();
    } catch (err) {
      pushToast("Unload Session Failed", "error", String(err));
    }
  }, [safeStopAudio, pushToast, refreshLogs, hydrateCustomClipsFromSession]);

  const handleDeleteLibrarySession = useCallback(
    async (id: string) => {
      try {
        if (activeSessionId === id) {
          safeStopAudio();
          const el = audioRef.current;
          if (el) {
            el.removeAttribute("src");
            el.load();
          }
          setAudioStreamUrl(null);
        }
        await invoke("delete_library_session", { id });
        if (activeSessionId === id) {
          safeStopAudio();
          setActiveSessionId(null);
          setSessionThumbnailUrl(null);
          setThumbnailLoading(false);
          setAudioStreamUrl(null);
          setActiveSourceUrl(null);
          setLocalMedia(null);
          setVideoTitle("");
          setDetectedLanguage(null);
          setTranscriptLanguage(null);
          setTotalAudioSec(0);
          setSegments([]);
          setFilteredSegments(null);
          setPeaks([]);
          setClips([]);
          setClipsExhausted(false);
          setClipSelectionError(null);
          setClipSelectionNote(null);
          setReviewedClipIds(new Set());
          setNewlyAddedClipIds(new Set());
          resetStudio(); setClipEdits({});
          hydrateCustomClipsFromSession([]);
          setCompletedElapsedSecs(null);
          setPipelineError(null);
        }
        const freshUrl = await invoke<string | null>("get_media_stream_url");
        if (!freshUrl) {
          safeStopAudio();
          setAudioStreamUrl(null);
        }
        await refreshLibrary();
        await refreshLogs();
        pushToast("Deleted Session", "info");
      } catch (err) {
        pushToast("Delete Session Failed", "error", String(err));
      }
    },
    [activeSessionId, safeStopAudio, refreshLibrary, refreshLogs, pushToast, hydrateCustomClipsFromSession]
  );

  const handleRevealLibraryFolder = useCallback(async () => {
    try {
      await invoke<string>("reveal_library_folder");
    } catch (err) {
      pushToast("Open Folder Failed", "error", String(err));
    }
  }, [pushToast]);

  const handleCopyFullTranscript = useCallback(() => {
    const full = buildFullTranscriptText(displaySegments, visiblePeaks, includeTimestamps, includePeaks);
    void copyText(full, "Copied full transcript to clipboard!");
  }, [displaySegments, visiblePeaks, includeTimestamps, includePeaks, copyText]);

  const handleSaveTxt = useCallback(async () => {
    try {
      const saved = await invoke<string | null>("save_transcript_txt", {
        segments: displaySegments,
        peaks: visiblePeaks,
        includeSegmentTimestamps: includeTimestamps,
        includePeaks,
        defaultTitle: videoTitle || localMedia?.file_name || "transcript",
        language: selectedLanguage,
      });
      if (saved) {
        pushToast("Saved .TXT Transcript", "success", saved);
        void refreshLogs();
      }
    } catch (err) {
      pushToast("Save Failed", "error", String(err));
    }
  }, [displaySegments, visiblePeaks, includeTimestamps, includePeaks, videoTitle, localMedia, selectedLanguage, pushToast, refreshLogs]);

  const handleSaveSrt = useCallback(async () => {
    try {
      const saved = await invoke<string | null>("save_transcript_srt", {
        segments: displaySegments,
        defaultTitle: videoTitle || localMedia?.file_name || "transcript",
        language: selectedLanguage,
      });
      if (saved) {
        pushToast("Saved .SRT Subtitles", "success", saved);
        void refreshLogs();
      }
    } catch (err) {
      pushToast("Save SRT Failed", "error", String(err));
    }
  }, [displaySegments, videoTitle, localMedia, selectedLanguage, pushToast, refreshLogs]);

  const handleOpenYouTube = useCallback(
    async (startSec: number) => {
      if (!activeSourceUrl) return;
      const ytUrl = buildYouTubeTimestampUrl(activeSourceUrl, startSec);
      if (!ytUrl) {
        pushToast("Invalid YouTube Link", "warning");
        return;
      }
      try {
        await openUrl(ytUrl);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        reportErrorToBackend("OpenYouTube", msg);
        pushToast("Failed to Open Browser", "error", msg);
      }
    },
    [activeSourceUrl, pushToast, reportErrorToBackend]
  );

  const startClipExport = useCallback(
    async (
      clip: ClipCandidate,
      startSec: number,
      endSec: number,
      aspectRatio: ClipAspectRatio,
      webcamPosition: WebcamPosition,
      webcamCrop: WebcamCropRect | undefined,
      burnCaptions: boolean,
      customCaptions?: CustomCaptionCue[],
      captionStyle?: CaptionStyleConfig
    ) => {
      if (scanBusy) {
        pushToast("Export on hold", "info", "Wait for processing to finish before exporting.");
        return;
      }
      setExportingClipIds((prev) => {
        const next = new Set(prev);
        next.add(clip.id);
        return next;
      });
      try {
        const saved = await invoke<string | null>("export_clip", {
          startSec,
          endSec,
          aspectRatio,
          webcamPosition,
          webcamCrop: webcamCrop ?? null,
          burnCaptions,
          customCaptions:
            burnCaptions && customCaptions
              ? customCaptions.map((c) => ({ start: c.start, end: c.end, text: c.text }))
              : null,
          captionStyle: burnCaptions && captionStyle ? captionStyle : null,
          title: clip.title,
        });
        if (saved) {
          const label =
            aspectRatio === "9:16+cam"
              ? "9:16 with Cam"
              : aspectRatio === "1:1+cam"
                ? "1:1 with Cam"
                : aspectRatio;
          pushToast(`${label} Clip Exported`, "success", saved, 4800);
          void refreshLogs();
        }
      } catch (err) {
        const msg = String(err);
        reportErrorToBackend("ExportClip", msg);
        pushToast("Clip Export Failed", "error", msg, 5000);
        void refreshLogs();
      } finally {
        setExportingClipIds((prev) => {
          if (!prev.has(clip.id)) return prev;
          const next = new Set(prev);
          next.delete(clip.id);
          return next;
        });
      }
    },
    [scanBusy, pushToast, refreshLogs, reportErrorToBackend]
  );

  const openStudio = useCallback((pending: CaptionModalPending) => {
    safePauseAudio();
    setStudioOrigin(activeView === "custom" || activeView === "clips" ? activeView : "studio");
    setCaptionModalPending({ ...pending, sourceSegments: displaySegments, language: selectedLanguage });
    setActiveView("studio");
  }, [activeView, safePauseAudio, displaySegments, selectedLanguage]);

  const closeStudio = useCallback(() => {
    setCaptionModalPending(null);
    setActiveView(studioOrigin);
  }, [studioOrigin]);

  const handleExportClip = useCallback(
    async (
      clip: ClipCandidate,
      startSec: number,
      endSec: number,
      aspectRatio: ClipAspectRatio,
      webcamPosition: WebcamPosition,
      webcamCrop: WebcamCropRect | undefined,
      burnCaptions: boolean
    ) => {
      if (aspectRatio === "9:16+cam" || aspectRatio === "1:1+cam") {
        setCamModalPending({
          clip,
          startSec,
          endSec,
          aspectRatio,
          webcamPosition,
          initialCrop: webcamCrop,
          burnCaptions,
        });
        setCamModalFrame(null);
        setCamModalError(null);
        setCamModalLoading(true);
        try {
          const frame = await invoke<ClipFramePreview>("extract_clip_frame", {
            startSec,
          });
          setCamModalFrame(frame);
        } catch (err) {
          setCamModalError(String(err));
        } finally {
          setCamModalLoading(false);
        }
        return;
      }

      if (burnCaptions) {
        openStudio({
          clip,
          startSec,
          endSec,
          aspectRatio,
          webcamPosition,
          webcamCrop,
        });
        return;
      }

      void startClipExport(
        clip,
        startSec,
        endSec,
        aspectRatio,
        webcamPosition,
        undefined,
        false
      );
    },
    [openStudio, startClipExport]
  );

  const editInStudio = (clip: ClipCandidate, edits: Record<string, ClipTrimEdit>) => {
    const edit = edits[clip.id] ?? {
      startDelta: 0,
      endDelta: 0,
      aspectRatio: combineAspectWithCam(defaultAspectRatio, defaultIncludeCam),
    };
    const { startSec, endSec } = computeTrimmedBounds(clip, edit, totalAudioSec);
    void handleExportClip(clip, startSec, endSec, edit.aspectRatio,
      edit.webcamPosition ?? "bottom_left", edit.webcamCrop, true);
  };

  const handleConfirmWebcamCrop = useCallback(
    (crop: WebcamCropRect) => {
      if (!camModalPending) return;
      const pending = camModalPending;
      const preloadedFrame = camModalFrame;
      setCamModalPending(null);
      setCamModalFrame(null);
      setCamModalError(null);

      // Remember crop box for this clip in both Auto Clips & Custom Clips edits
      setClipEdits((prev) =>
        pending.clip.id in prev
          ? { ...prev, [pending.clip.id]: { ...prev[pending.clip.id], webcamCrop: crop } }
          : prev
      );
      setCustomEdits((prev) =>
        pending.clip.id in prev
          ? { ...prev, [pending.clip.id]: { ...prev[pending.clip.id], webcamCrop: crop } }
          : prev
      );

      if (pending.burnCaptions) {
        openStudio({
          clip: pending.clip,
          startSec: pending.startSec,
          endSec: pending.endSec,
          aspectRatio: pending.aspectRatio,
          webcamPosition: pending.webcamPosition,
          webcamCrop: crop,
          preloadedFrame,
        });
        return;
      }

      void startClipExport(
        pending.clip,
        pending.startSec,
        pending.endSec,
        pending.aspectRatio,
        pending.webcamPosition,
        crop,
        false
      );
    },
    [camModalPending, camModalFrame, openStudio, startClipExport]
  );

  const handleCopyDiagnostics = async () => {
    try {
      const txt = await invoke<string>("export_logs_text");
      await copyText(txt, "Copied full diagnostics to clipboard!");
    } catch {
      pushToast("Failed to export diagnostics", "error");
    }
  };

  const handleUpdateApp = async () => {
    if (updatingApp) return;
    setUpdatingApp(true);
    setAppUpdateError(null);
    try {
      const report = await invoke<AppUpdateReport>("update_app");
      setAppUpdateReport(report);
      pushToast(
        report.app_update_available ? "App Update Available" : "Update Check Complete",
        report.app_update_available ? "info" : "success",
        report.summary,
        5000
      );
      await refreshLogs();
    } catch (err) {
      const msg = String(err);
      setAppUpdateError(msg);
      pushToast("App Update Check Failed", "error", msg);
      await refreshLogs();
    } finally {
      setUpdatingApp(false);
    }
  };

  // Global keyboard shortcut (Space for audio play/pause)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable;

      if (isTyping || activeView === "studio" || camModalPending !== null) return;

      if (e.code === "Space" && audioStreamUrl) {
        e.preventDefault();
        void handleToggleSpacebarPlay();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [audioStreamUrl, handleToggleSpacebarPlay, activeView, camModalPending]);

  const retryVideo = pipelineError?.startsWith("YouTube sign-in:") && activeSourceUrl &&
    activeSourceUrl === urlInput.trim() && !localMedia ? buildYouTubeTimestampUrl(activeSourceUrl, 0) : null;
  const showTelemetry = isProcessing || completedElapsedSecs !== null || pipelineError !== null;
  const mediaDisplayTitle = videoTitle || localMedia?.file_name || "";

  return (
    <div className="app-window relative flex h-screen w-screen flex-col overflow-hidden bg-[#07070B] text-[#F5F5FA]">
      {/* Singleton HTML5 Audio Element fed by Rust local HTTP byte-range server */}
      <audio
        ref={audioRef}
        src={audioStreamUrl ?? undefined}
        preload="metadata"
        onLoadedMetadata={() => {
          const el = audioRef.current;
          if (!el) return;
          if (Number.isFinite(el.duration) && el.duration > 0) {
            setTotalAudioSec((prev) => (prev > 0 ? prev : el.duration));
          }
          if (pendingSeekRef.current !== null) {
            try {
              el.currentTime = pendingSeekRef.current;
              setAudioPositionSecs(pendingSeekRef.current);
            } catch {
              // ignore
            }
            pendingSeekRef.current = null;
          }
          if (pendingPlayAfterMetadataRef.current) {
            pendingPlayAfterMetadataRef.current = false;
            void el
              .play()
              .then(() => setAudioPlaying(true))
              .catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                reportErrorToBackend("AudioPlayOnMetadata", msg);
                setAudioPlaying(false);
                setActivePlayingClipId(null);
              });
          }
        }}
        onTimeUpdate={() => {
          const el = audioRef.current;
          if (!el) return;
          const pos = el.currentTime;
          const activeBounds = activeClipBoundsRef.current;
          const stopAt = activeBounds ? activeBounds.endSec : clipStopAtSecRef.current;
          if (activeBounds && pos < activeBounds.startSec - 0.05) {
            try {
              el.currentTime = activeBounds.startSec;
            } catch {
              // ignore
            }
            setAudioPositionSecs(activeBounds.startSec);
            return;
          }
          if (stopAt !== null && pos >= stopAt) {
            const resetSec = activeBounds ? activeBounds.startSec : stopAt;
            try {
              el.currentTime = resetSec;
            } catch {
              // ignore
            }
            setAudioPositionSecs(resetSec);
            safePauseAudio();
            return;
          }
          const now = performance.now();
          if (now - lastAudioTimeUpdateRef.current >= 250) {
            lastAudioTimeUpdateRef.current = now;
            setAudioPositionSecs(pos);
          }
        }}
        onEnded={() => {
          clipStopAtSecRef.current = null;
          activeClipBoundsRef.current = null;
          setAudioPlaying(false);
          setActivePlayingClipId(null);
        }}
        onPause={() => {
          setAudioPlaying(false);
        }}
        onError={() => {
          const el = audioRef.current;
          const activeSrc = el?.getAttribute("src");
          const code = el?.error?.code ?? 0;
          const msg = el?.error?.message || `Media playback error (code ${code})`;
          if (audioStreamUrl && activeSrc) {
            reportErrorToBackend("AudioElementError", msg);
            pushToast("Audio Stream Warning", "warning", msg);
          }
          clipStopAtSecRef.current = null;
          activeClipBoundsRef.current = null;
          setAudioPlaying(false);
          setActivePlayingClipId(null);
        }}
      />

      {/* Static Radial Aurora Background (zero per-frame GPU compositing) */}
      <div className="pointer-events-none absolute inset-0 studio-aurora-bg" />

      {/* Top-Only Floating Header */}
      <TopNav
        activeView={activeView}
        onSelectView={setActiveView}
        navLayout={navLayout}
        isProcessing={isProcessing}
        segmentCount={segments.length}
        clipsCount={clips.length}
        storageCount={libraryOverview?.entries.length ?? 0}
        customCount={activeSessionId ? customClips.length : 0}
        errorCount={errorCount}
      />

      {/* Tall Fixed Left Navigation List (out of flow so centered hero/carousel stay centered) */}
      {navLayout === "left" && (
        <LeftCornerNav
          activeView={activeView}
          onSelectView={setActiveView}
          isProcessing={isProcessing}
          segmentCount={segments.length}
          clipsCount={clips.length}
          storageCount={libraryOverview?.entries.length ?? 0}
          customCount={activeSessionId ? customClips.length : 0}
          errorCount={errorCount}
        />
      )}

      {/* Full-Width Main Canvas */}
      <main className="relative z-10 flex flex-1 flex-col overflow-y-auto py-4">
        {activeView === "input" && (
          <div
            className={`mx-auto flex min-h-full w-full max-w-3xl flex-1 flex-col items-center justify-center pb-8 ${
              navLayout === "left" ? "pl-[256px] pr-6 min-[1280px]:px-6" : "px-6"
            }`}
          >
            {/* Centered Start Brand Hero */}
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3 }}
              className="mb-5 text-center"
            >
              <div className="flex items-center justify-center gap-4">
                <img
                  src="/logo.png"
                  alt="ClipDive"
                  draggable={false}
                  className="h-14 w-14 sm:h-16 sm:w-16 shrink-0 rounded-2xl shadow-[0_0_24px_-6px_rgba(0,184,105,0.65)]"
                />
                <h1
                  className="text-5xl sm:text-6xl font-bold tracking-tight text-[#F5F5FA]"
                  style={{ fontFamily: '"Inter", system-ui, -apple-system, sans-serif' }}
                >
                  ClipDive
                </h1>
              </div>
              <p className="mt-6 text-xl sm:text-2xl font-bold tracking-tight studio-gradient-text">
                Find your best clips, flawlessly.
              </p>
            </motion.div>

            {/* Centered Command Pill Omnibar */}
            <CommandOmnibar
              urlInput={urlInput}
              onChangeUrlInput={(val) => {
                setLocalMedia(null);
                setUrlInput(val);
              }}
              onBrowseFile={(filter) => void handleBrowseFile(filter)}
              onClearMedia={handleClearMedia}
              localMedia={localMedia}
              isDraggingFile={isDraggingFile}
              selectedModel={selectedModel}
              onSelectModel={setSelectedModel}
              selectedLanguage={selectedLanguage}
              onSelectLanguage={setSelectedLanguage}
              transcriptionOnly={transcriptionOnly}
              onTranscriptionOnly={setTranscriptionOnly}
              ignoreOtherLanguage={ignoreOtherLanguage}
              onToggleIgnoreOtherLanguage={(val) => void handleToggleIgnoreOtherLanguage(val)}
              isProcessing={scanBusy}
              onSubmit={() => void handleStartTranscription()}
              onStop={() => void handleStopTranscription()}
            />

            {/* Floating Live Telemetry / Result Card */}
            <AnimatePresence>
              {showTelemetry && (
                <motion.div
                  initial={{ opacity: 0, y: 14 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 8 }}
                  className="mt-6 w-full max-w-2xl space-y-3"
                >
                  {pipelineError && (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-3xl border border-rose-500/35 bg-[#1b0c14]/95 px-5 py-3.5">
                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-rose-200">
                            {pipelineError.startsWith("YouTube ") ? "YouTube download paused" : "Transcription Interrupted"}
                          </div>
                          <div className="mt-0.5 break-words text-[11px] text-rose-100/80">
                            {pipelineError}
                          </div>
                          {retryVideo && (
                            <div className="mt-3 space-y-2 text-xs text-zinc-200">
                              <div className="flex flex-wrap gap-2">
                                <button type="button" className="studio-accent-text underline"
                                  onClick={() => void openUrl(retryVideo).catch(() => pushToast("Could not open browser", "error"))}>
                                  Open on YouTube
                                </button>
                                <button type="button" className="underline" onClick={() => void handleBrowseFile()}>
                                  Use a local file
                                </button>
                              </div>
                              <p>Optional: yt-dlp will read cookies from the selected browser’s default profile for this audio download. Account use can risk restrictions. ClipDive won’t save a cookie file.</p>
                              <div className="flex flex-wrap items-center gap-2">
                                <select aria-label="Signed-in browser" value={retryBrowser}
                                  onChange={e => setRetryBrowser(e.target.value)}
                                  className="rounded-lg border border-white/20 bg-zinc-900 px-2 py-2">
                                  <option value="">Select browser</option>
                                  <option value="firefox">Firefox</option>
                                  <option value="edge">Edge</option>
                                  <option value="chrome">Chrome</option>
                                  <option value="brave">Brave</option>
                                </select>
                                <button type="button" disabled={!retryBrowser || scanBusy}
                                  className="studio-accent-pill rounded-full px-3 py-2 font-semibold disabled:opacity-40"
                                  onClick={() => void handleStartTranscription(retryBrowser)}>
                                  Allow cookies &amp; retry once
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setActiveView("logs")}
                        className="rounded-full border border-rose-400/30 bg-rose-500/15 px-3 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/25"
                      >
                        Inspect Logs
                      </button>
                    </div>
                  )}

                  {(isProcessing || completedElapsedSecs !== null) && (
                    <div className="rounded-3xl glass-panel p-5 shadow-glass">
                      <div className="flex items-center justify-between gap-4">
                        <div className="flex items-center gap-3.5 min-w-0">
                          {!isProcessing && loadThumbnails && (sessionThumbnailUrl || thumbnailLoading) ? (
                            sessionThumbnailUrl ? (
                              <img
                                src={sessionThumbnailUrl}
                                alt={mediaDisplayTitle || "Video thumbnail"}
                                loading="lazy"
                                className="h-14 w-24 shrink-0 rounded-xl border border-white/10 object-cover shadow-sm"
                              />
                            ) : (
                              <div
                                aria-hidden
                                className="h-14 w-24 shrink-0 animate-pulse rounded-xl border border-white/10 bg-white/[0.06]"
                              />
                            )
                          ) : null}
                          <div className="flex items-start gap-2.5 min-w-0">
                            {isProcessing ? (
                              <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin studio-accent-text" />
                            ) : (
                              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 studio-accent-text" />
                            )}
                            <div className="min-w-0 flex-1">
                              <span className="block truncate text-xs font-semibold text-[#F5F5FA]">
                                {isProcessing
                                  ? videoTitle || "Processing Media..."
                                  : "Transcription Complete"}
                              </span>
                              {!isProcessing && mediaDisplayTitle && (
                                <span
                                  className="mt-0.5 block truncate text-sm font-semibold text-[#F5F5FA]"
                                  title={mediaDisplayTitle}
                                >
                                  {mediaDisplayTitle}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        {isProcessing ? (
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="rounded-full border border-white/[0.1] bg-white/[0.05] px-2.5 py-0.5 font-mono text-[10px] font-medium text-zinc-200">
                              {phaseLabel}
                            </span>
                            {phaseLabel === "Transcribing" && processingSpeed && processingSpeed > 0.1 && (
                              <span className="rounded-full border border-cyan-400/25 bg-cyan-400/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-cyan-200">
                                {processingSpeed.toFixed(1)}x
                              </span>
                            )}
                            <span className="font-mono text-xs font-semibold text-cyan-300">
                              {Math.min(100, Math.max(0, progressPct)).toFixed(1)}%
                            </span>
                          </div>
                        ) : (
                          completedElapsedSecs !== null && (
                            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-white/[0.08] bg-black/30 px-2.5 py-1 text-[11px] font-medium tabular-nums text-zinc-300">
                              <Clock className="h-3.5 w-3.5 studio-accent-text" />
                              <span>Processed in {formatHumanDuration(completedElapsedSecs)}</span>
                            </span>
                          )
                        )}
                      </div>

                      {isProcessing && (
                        <>
                          <p className="mt-1.5 truncate text-[11px] text-zinc-300">{statusText}</p>

                          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]">
                            <div
                              className="h-full rounded-full studio-accent-pill transition-[width] duration-200"
                              style={{
                                width: `${Math.max(2, Math.min(100, progressPct))}%`,
                              }}
                            />
                          </div>
                        </>
                      )}

                      {isProcessing && segments.length > 0 && (
                        <div className="mt-4 border-t border-white/[0.07] pt-3">
                          <div className="mb-2 flex items-center justify-between">
                            <span className="font-mono text-[10px] uppercase tracking-wider text-cyan-300">
                              Live Stream • {segments.length} segments
                            </span>
                            <button
                              type="button"
                              onClick={() => setActiveView("transcript")}
                              className="inline-flex items-center gap-1 rounded-full border border-white/[0.1] bg-white/[0.05] px-2.5 py-1 text-[11px] text-[#F5F5FA] hover:bg-white/[0.1]"
                            >
                              <span>Open Transcript</span>
                              <ArrowRight className="h-3 w-3" />
                            </button>
                          </div>
                          <div
                            ref={liveScrollRef}
                            className="max-h-40 space-y-1.5 overflow-y-auto rounded-2xl border border-white/[0.06] bg-black/30 p-3 text-xs leading-relaxed text-[#F5F5FA]"
                          >
                            {liveLines.slice(-60).map((line) => {
                              const formatted = formatTranscriptLineText(
                                line,
                                includeTimestamps,
                                includePeaks
                              );
                              if (!formatted) return null;
                              return (
                                <div
                                  key={line.key}
                                  className={
                                    line.kind === "peak"
                                      ? "font-mono text-[11px] text-cyan-300"
                                      : "text-[#F5F5FA]"
                                  }
                                >
                                  {formatted}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {!isProcessing && segments.length > 0 && (
                        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-white/[0.07] pt-3.5">
                          {clips.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setActiveView("clips")}
                              className="inline-flex items-center gap-1.5 rounded-full studio-accent-pill px-4 py-1.5 text-xs font-semibold transition-transform hover:scale-[1.02]"
                            >
                              <span>View Clips ({clips.length})</span>
                              <ArrowRight className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setActiveView("transcript")}
                            className="inline-flex items-center gap-1.5 rounded-full studio-accent-pill px-4 py-1.5 text-xs font-semibold transition-transform hover:scale-[1.02]"
                          >
                            <span>View Transcript</span>
                            <ArrowRight className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={handleCopyFullTranscript}
                            className="inline-flex items-center gap-1.5 rounded-full studio-accent-pill px-4 py-1.5 text-xs font-semibold transition-transform hover:scale-[1.02]"
                          >
                            <Copy className="h-3.5 w-3.5" />
                            <span>Copy Transcript</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSaveTxt()}
                            className="inline-flex items-center gap-1.5 rounded-full studio-accent-pill px-4 py-1.5 text-xs font-semibold transition-transform hover:scale-[1.02]"
                          >
                            <Save className="h-3.5 w-3.5" />
                            <span>Export .txt</span>
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}

        {activeView === "transcript" && (
          <TranscriptView
            segments={displaySegments}
            totalDuration={totalAudioSec}
            visiblePeaks={visiblePeaks}
            detectedLanguage={transcriptLanguage ?? detectedLanguage}
            navLayout={navLayout}
            isProcessing={scanBusy}
            hasAudioLoaded={Boolean(audioStreamUrl)}
            includeTimestamps={includeTimestamps}
            onToggleTimestamps={setIncludeTimestamps}
            includePeaks={includePeaks}
            onTogglePeaks={setIncludePeaks}
            ignoreOtherLanguage={ignoreOtherLanguage}
            onToggleIgnoreOtherLanguage={(val) => void handleToggleIgnoreOtherLanguage(val)}
            onCopyFull={handleCopyFullTranscript}
            onCopyLine={(txt) => void copyText(txt, "Copied line to clipboard!")}
            onSaveTxt={() => void handleSaveTxt()}
            onSaveSrt={() => void handleSaveSrt()}
            onSeekAudio={(sec) => void safeSeekAndPlay(sec, null, null)}
            onGoToStart={() => setActiveView("input")}
          />
        )}

        {(activeView === "clips" || (activeView === "studio" && captionModalPending && studioOrigin === "clips")) && (
          <motion.div
            style={{ display: activeView === "clips" ? undefined : "none" }}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex min-h-full w-full flex-1 flex-col pb-8"
          >
            <AutoClipsView
              clips={clips}
              totalDuration={totalAudioSec}
              isProcessing={scanBusy}
              phaseLabel={phaseLabel}
              progressPct={progressPct}
              statusText={statusText}
              hasTranscript={segments.length > 0}
              hasAudioLoaded={Boolean(audioStreamUrl)}
              sourceUrl={activeSourceUrl}
              navLayout={navLayout}
              thumbnailUrl={sessionThumbnailUrl}
              thumbnailLoading={thumbnailLoading}
              showThumbnail={loadThumbnails}
              selectedLanguage={selectedLanguage}
              onSelectLanguage={setSelectedLanguage}
              activePlayingClipId={activePlayingClipId}
              audioPlaying={audioPlaying}
              audioPositionSecs={audioPositionSecs}
              exportingClipIds={exportingClipIds}
              findingMoreClips={findingMoreClips}
              relookingClips={relookingClips}
              relookProgress={relookProgress}
              relookStatus={relookStatus}
              clipsExhausted={clipsExhausted}
              reviewedClipIds={reviewedClipIds}
              newlyAddedClipIds={newlyAddedClipIds}
              clipEdits={clipEdits}
              defaultAspectRatio={defaultAspectRatio}
              defaultIncludeCam={defaultIncludeCam}
              defaultBurnCaptions={defaultBurnCaptions}
              onUpdateClipEdit={handleUpdateClipEdit}
              onToggleReviewedClip={handleToggleReviewedClip}
              onFindMoreClips={() => void handleFindMoreClips()}
              onPeakScan={() => void handlePeakScan()}
              onReprocessAudio={() => void handleReprocessClipsAudio()}
              onStopProcessing={() => void handleStopTranscription()}
              onDeleteClips={(ids) => void handleDeleteAutoClips(ids)}
              onGoToCustomClips={() => setActiveView("custom")}
              clipSelectionError={clipSelectionError}
              clipSelectionNote={clipSelectionNote}
              onInspectLogs={() => setActiveView("logs")}
              onPlayClip={handlePlayClip}
              onPauseAudio={safePauseAudio}
              onScrubAudio={handleScrubAudio}
              onResetPlayhead={handleResetClipPlayhead}
              onStepAudio={handleStepAudio}
              onOpenYouTube={(startSec) => void handleOpenYouTube(startSec)}
              onExportClip={(clip, s, e, ratio, camPos, camCrop, burnCaptions) =>
                void handleExportClip(clip, s, e, ratio, camPos, camCrop, burnCaptions)
              }
            />
          </motion.div>
        )}

        {activeView === "storage" && (
          <StorageView
            overview={libraryOverview}
            activeSessionId={activeSessionId}
            navLayout={navLayout}
            isProcessing={scanBusy}
            loadThumbnails={loadThumbnails}
            onRefresh={() => void refreshLibrary()}
            onRevealFolder={() => void handleRevealLibraryFolder()}
            onLoadSession={(id) => void handleLoadLibrarySession(id)}
            onUnloadSession={() => void handleUnloadSession()}
            onDeleteSession={(id) => void handleDeleteLibrarySession(id)}
            onEnsureThumbnail={(id) =>
              void ensureSessionThumbnail(id, activeSessionIdRef.current === id)
            }
          />
        )}

        {(activeView === "custom" || (activeView === "studio" && captionModalPending && studioOrigin === "custom")) && (
          <div className={activeView === "custom" ? "flex min-h-full flex-1 flex-col" : "hidden"}>
          <CustomClipsView
            activeSessionId={activeSessionId}
            navLayout={navLayout}
            customClips={customClips}
            segments={displaySegments}
            totalDuration={totalAudioSec}
            mediaTitle={mediaDisplayTitle}
            isProcessing={scanBusy}
            hasAudioLoaded={Boolean(audioStreamUrl)}
            hasExportSource={Boolean(audioStreamUrl || activeSourceUrl)}
            sourceUrl={activeSourceUrl}
            thumbnailUrl={sessionThumbnailUrl}
            thumbnailLoading={thumbnailLoading}
            showThumbnail={loadThumbnails}
            activePlayingClipId={activePlayingClipId}
            audioPlaying={audioPlaying}
            audioPositionSecs={audioPositionSecs}
            exportingClipIds={exportingClipIds}
            reviewedClipIds={reviewedCustomClipIds}
            customEdits={customEdits}
            defaultAspectRatio={defaultAspectRatio}
            defaultIncludeCam={defaultIncludeCam}
            defaultBurnCaptions={defaultBurnCaptions}
            onAddCustomClips={handleAddCustomClips}
            onRemoveCustomClip={handleRemoveCustomClip}
            onClearCustomClips={handleClearCustomClips}
            onToggleReviewedClip={handleToggleReviewedCustomClip}
            onUpdateCustomEdit={handleUpdateCustomEdit}
            onAttachSource={handleAttachCustomSource}
            onBrowseLocalSource={handleBrowseCustomSource}
            onGoToStorage={() => setActiveView("storage")}
            onGoToStart={() => setActiveView("input")}
            onPlayClip={handlePlayClip}
            onPauseAudio={safePauseAudio}
            onScrubAudio={handleScrubAudio}
            onResetPlayhead={handleResetClipPlayhead}
            onStepAudio={handleStepAudio}
            onOpenYouTube={(startSec) => void handleOpenYouTube(startSec)}
            onExportClip={(clip, s, e, ratio, camPos, camCrop, burnCaptions) =>
              void handleExportClip(clip, s, e, ratio, camPos, camCrop, burnCaptions)
            }
            onToast={(title, variant, desc) => pushToast(title, variant, desc)}
          />
          </div>
        )}

        {activeView === "studio" && !captionModalPending && (
          clips.length + customClips.length === 0 ? (
            <section
              className={`flex flex-1 min-h-[calc(100vh-6rem)] w-full items-center justify-center ${
                navLayout === "left" ? "pl-[256px] pr-8 min-[1280px]:px-6" : "px-6"
              }`}
            >
              <div className="mx-auto flex w-full max-w-xl flex-col items-center rounded-3xl glass-panel px-8 py-14 text-center shadow-glass">
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-white/[0.1] bg-white/[0.05]">
                  <Subtitles className="h-6 w-6 studio-accent-text" />
                </div>
                <h2 className="mt-4 text-xl font-semibold text-[#F5F5FA]">Studio</h2>
                <p className="mt-2 max-w-md text-sm leading-relaxed text-zinc-300">
                  Choose a clip to edit its captions.
                </p>
                <button
                  type="button"
                  className="mt-6 inline-flex h-11 items-center gap-2 rounded-full studio-accent-pill px-6 text-sm font-semibold transition-transform hover:scale-[1.02]"
                  onClick={() => setActiveView(audioStreamUrl ? "custom" : "input")}
                >
                  <span>{audioStreamUrl ? "Add a custom clip" : "Go to Start"}</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            </section>
          ) : (
            <section className={navLayout === "left" ? "pl-[256px] pr-8" : "px-6"}>
              <div className="clip-width mx-auto rounded-3xl glass-panel p-7">
                <h2 className="text-xl font-semibold text-white">Studio</h2>
                <div className="mt-5 space-y-5">
                  {([["Clips", clips, clipEdits], ["Custom Clips", customClips, customEdits]] as const)
                    .map(([label, items, edits]) => items.length > 0 && (
                      <div key={label} className="space-y-2">
                        <h3 className="text-sm font-semibold studio-accent-text">{label}</h3>
                        {items.map((clip) => (
                          <button key={clip.id} type="button"
                            className="flex w-full items-center gap-4 rounded-2xl bg-white/[0.05] px-4 py-3 text-left text-white hover:bg-white/10 disabled:opacity-50"
                            disabled={exportingClipIds.has(clip.id) || !(audioStreamUrl || activeSourceUrl)}
                            onClick={() => editInStudio(clip, edits)}>
                            <span className="shrink-0 font-mono text-xs studio-accent-text">
                              {formatSeconds(clip.start_sec)} – {formatSeconds(clip.end_sec)}
                            </span>
                            <span className="flex-1 truncate">{clip.title}</span>
                            <ArrowRight className="h-4 w-4 shrink-0" />
                          </button>
                        ))}
                      </div>
                    ))}
                </div>
              </div>
            </section>
          )
        )}

        {captionModalPending && (
          <div className={activeView !== "studio" ? "hidden" : navLayout === "left"
            ? "flex min-h-full flex-1 pl-[256px] pr-8" : "flex min-h-full flex-1 px-6"}>
            <CaptionPreviewModal
              active={activeView === "studio"}
              pending={captionModalPending}
              drafts={captionDrafts.current}
              exportBlocked={scanBusy}
              segments={captionModalPending.sourceSegments}
              selectedLanguage={captionModalPending.language}
              audioStreamUrl={audioStreamUrl}
              onCancel={closeStudio}
              onExportWithoutCaptions={(p) => {
                closeStudio();
                void startClipExport(p.clip, p.startSec, p.endSec, p.aspectRatio, p.webcamPosition, p.webcamCrop, false);
              }}
              onExportWithCaptions={(p, customCaptions, captionStyle) => {
                closeStudio();
                void startClipExport(p.clip, p.startSec, p.endSec, p.aspectRatio, p.webcamPosition, p.webcamCrop, true, customCaptions, captionStyle);
              }}
            />
          </div>
        )}

        {activeView === "logs" && (
          <div className={navLayout === "left" ? "w-full pl-[256px] pr-8" : "w-full px-6"}>
            <LogsView
              entries={logs}
              cmdLogs={cmdLogs}
              theme={theme}
              onChangeTheme={handleChangeTheme}
              navLayout={navLayout}
              onChangeNavLayout={handleChangeNavLayout}
              loadThumbnails={loadThumbnails}
              onChangeLoadThumbnails={handleChangeLoadThumbnails}
              updatingApp={updatingApp}
              appUpdateReport={appUpdateReport}
              appUpdateError={appUpdateError}
              onUpdateApp={() => void handleUpdateApp()}
              onCopyDiagnostics={() => void handleCopyDiagnostics()}
              onReprobe={() => void runEnvProbe()}
              onToast={(title, variant, desc) => pushToast(title, variant, desc)}
            />
          </div>
        )}
      </main>

      {/* Interactive Webcam Placement Modal for 9:16 / 1:1 with Cam */}
      <WebcamCropModal
        open={camModalPending !== null}
        aspectRatio={camModalPending?.aspectRatio ?? "9:16+cam"}
        clipTitle={camModalPending?.clip.title ?? ""}
        startSec={camModalPending?.startSec ?? 0}
        loading={camModalLoading}
        error={camModalError}
        frame={camModalFrame}
        initialCrop={camModalPending?.initialCrop}
        onCancel={() => {
          setCamModalPending(null);
          setCamModalFrame(null);
          setCamModalError(null);
        }}
        onConfirm={handleConfirmWebcamCrop}
      />

      {/* Bottom-Right Overlay: Toast Notifications + Live Download Progress + Background Tool Setup Pill */}
      <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-2.5">
        {scanBusy && activeView !== "input" && (
          <div className={`pointer-events-auto glass-panel rounded-2xl px-4 py-3 text-xs shadow-xl ${activeView === "studio" ? "mb-20" : ""}`}>
            <div className="flex items-center gap-2 font-semibold">
              <Loader2 className="h-4 w-4 animate-spin studio-accent-text" />
              <span role="status">{finishing ? "Finishing scan…" : scanning
                ? (clips.length ? "Finding more clips…" : "Measuring audio peaks…") : phaseLabel}</span>
              <span className="ml-auto tabular-nums studio-accent-text">{Math.round(isProcessing ? progressPct : relookProgress)}%</span>
            </div>
            <div className="mt-2 flex items-center justify-between text-zinc-300">
              <span>{clips.length ? `${clips.length} available · Export on hold` :
                transcriptOnlyRun.current === activeRunIdRef.current && isProcessing ? "Transcription only" : "Processing in background"}</span>
              {scanning && clips.length > 0 && (
                <button type="button" disabled={finishing} className="studio-accent-text disabled:opacity-40"
                  onClick={() => void handleStopTranscription()}>Stop &amp; keep</button>
              )}
            </div>
          </div>
        )}
        <ToastContainer toasts={toasts} onDismiss={dismissToast} />
        <DownloadProgressTray downloads={downloads} onDismiss={dismissDownload} />
        <AnimatePresence>
          {toolsSetup?.active && (
            <motion.div
              key="tools-setup-pill"
              initial={{ opacity: 0, y: 10, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.96 }}
              transition={{ duration: 0.18 }}
              className="pointer-events-auto inline-flex max-w-full self-end items-center gap-2 rounded-full glass-capsule px-3.5 py-2 shadow-glass"
            >
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-cyan-300" />
              <span className="truncate text-[11px] font-medium text-[#F5F5FA]">
                {toolsSetup.current_tool
                  ? toolsSetup.percent > 0
                    ? `Setting up ${toolsSetup.current_tool} • ${Math.round(toolsSetup.percent)}%`
                    : `Setting up ${toolsSetup.current_tool}...`
                  : toolsSetup.status || "Setting up tools..."}
              </span>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

export default App;
