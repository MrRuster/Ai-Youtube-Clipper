import { useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { motion } from "framer-motion";
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  Copy,
  Download,
  ExternalLink,
  Image as ImageIcon,
  LayoutPanelLeft,
  ChevronDown,
  Palette,
  PanelTop,
  RefreshCw,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import { useTauriCommand } from "../hooks/useTauriCommand";
import {
  formatReadableLogTime,
  type ActionResponse,
  type AppTheme,
  type AppUpdateReport,
  type CmdLogLine,
  type LogEntry,
  type NavLayout,
} from "../types";

interface LogsViewProps {
  entries: LogEntry[];
  cmdLogs: CmdLogLine[];
  theme: AppTheme;
  onChangeTheme: (theme: AppTheme) => void;
  navLayout: NavLayout;
  onChangeNavLayout: (layout: NavLayout) => void;
  loadThumbnails: boolean;
  onChangeLoadThumbnails: (val: boolean) => void;
  updatingApp: boolean;
  appUpdateReport: AppUpdateReport | null;
  appUpdateError: string | null;
  onUpdateApp: () => void;
  onCopyDiagnostics: () => void;
  onReprobe: () => void;
  onToast: (title: string, variant?: "info" | "success" | "warning" | "error", description?: string) => void;
}

function dedupeEntries(list: LogEntry[]): LogEntry[] {
  const out: LogEntry[] = [];
  const seenKeys = new Set<string>();
  for (const item of list) {
    const prev = out[out.length - 1];
    if (prev && prev.level === item.level && prev.message === item.message) {
      out[out.length - 1] = item;
      continue;
    }
    if (item.event_key) {
      const composite = `${item.event_key}::${item.level}::${item.message}`;
      if (seenKeys.has(composite)) {
        continue;
      }
      seenKeys.add(composite);
    }
    out.push(item);
  }
  return out;
}

function sourceTagStyle(source: string): string {
  switch (source) {
    case "YT-DLP":
      return "text-amber-300 border-amber-400/30 bg-amber-500/10";
    default:
      return "studio-accent-text border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)]";
  }
}

export function LogsView({
  entries,
  cmdLogs,
  theme,
  onChangeTheme,
  navLayout,
  onChangeNavLayout,
  loadThumbnails,
  onChangeLoadThumbnails,
  updatingApp,
  appUpdateReport,
  appUpdateError,
  onUpdateApp,
  onCopyDiagnostics,
  onReprobe,
  onToast,
}: LogsViewProps) {
  const { execute: runAction, loading: actionLoading } = useTauriCommand<
    ActionResponse,
    { action: string; payload?: Record<string, unknown> }
  >("invoke_action");

  const terminalRef = useRef<HTMLDivElement | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);

  const deduped = useMemo(() => dedupeEntries(entries), [entries]);
  const dedupedCmdLogs = useMemo(() => {
    const out: CmdLogLine[] = [];
    for (const item of cmdLogs) {
      const prev = out[out.length - 1];
      if (prev && prev.source === item.source && prev.line === item.line) {
        continue;
      }
      out.push(item);
    }
    return out;
  }, [cmdLogs]);

  const problemEntries = deduped.filter(
    (e) => e.level === "WARN" || e.level === "ERROR" || e.level === "CRASH"
  );

  useEffect(() => {
    if (autoScroll && terminalRef.current) {
      terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
    }
  }, [autoScroll, dedupedCmdLogs.length]);

  const handleTerminalScroll = () => {
    const el = terminalRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setAutoScroll(distanceFromBottom <= 28);
  };

  const handleResumeAutoScroll = () => {
    setAutoScroll(true);
    if (terminalRef.current) {
      terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
    }
  };

  const handleVerifyEngine = async () => {
    try {
      const res = await runAction({
        action: "backend_health_snapshot",
        payload: { source: "activity_logs" },
      });
      onToast("Engine Check Passed", "success", res.message);
      onReprobe();
    } catch (err) {
      onToast("Check Failed", "error", err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      className="mx-auto w-full max-w-7xl space-y-5 pb-8"
    >
      {/* Unified Settings Card (larger, clearer rows; Update App on top) */}
      <div className="space-y-5 rounded-3xl glass-panel p-7 shadow-glass">
        {/* 1. Update App (Top Row) */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-4">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-white/[0.1] bg-white/[0.05]">
                <Download className="h-5 w-5 studio-accent-text" />
              </div>
              <h3 className="text-base font-semibold text-[#F5F5FA]">Update App</h3>
            </div>

            {(() => {
              const hasRealError =
                Boolean(appUpdateError) ||
                Boolean(appUpdateReport?.summary.toLowerCase().includes("failed"));
              const hasUpdate = Boolean(appUpdateReport?.app_update_available);
              const isCheckedClean = Boolean(appUpdateReport) && !hasUpdate && !hasRealError;
              const btnTone = hasRealError
                ? "border border-rose-500/40 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25"
                : hasUpdate
                  ? "border border-amber-400/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
                  : isCheckedClean
                    ? "border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] studio-accent-text hover:opacity-90"
                    : "border border-white/[0.12] bg-white/[0.06] text-[#F5F5FA] hover:border-white/25 hover:bg-white/[0.12]";

              return (
                <button
                  type="button"
                  onClick={onUpdateApp}
                  disabled={updatingApp}
                  title="Update yt-dlp and check GitHub Releases for app updates"
                  className={`inline-flex h-11 items-center gap-2 rounded-full px-5 text-sm font-semibold transition-all disabled:opacity-50 ${btnTone}`}
                >
                  {updatingApp ? (
                    <RefreshCw className="h-4 w-4 animate-spin studio-accent-text" />
                  ) : (
                    <Download className={`h-4 w-4 ${hasRealError || hasUpdate ? "" : "studio-accent-text"}`} />
                  )}
                  <span>{updatingApp ? "Checking Updates..." : "Update App"}</span>
                </button>
              );
            })()}
          </div>

          {(appUpdateReport || appUpdateError) && (
            <div
              className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-2.5 text-xs ${
                appUpdateError || appUpdateReport?.summary.toLowerCase().includes("failed")
                  ? "border-rose-500/35 bg-rose-500/10 text-rose-200"
                  : appUpdateReport?.app_update_available
                    ? "border-amber-400/35 bg-amber-500/10 text-amber-100"
                    : "border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] studio-accent-text"
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                {appUpdateReport && (
                  <span className="rounded-full border border-white/[0.12] bg-black/30 px-2 py-0.5 font-mono text-[10px] text-zinc-200">
                    v{appUpdateReport.app_current_version}
                  </span>
                )}
                <span>{appUpdateError ?? appUpdateReport?.summary}</span>
              </div>
              {appUpdateReport?.app_update_available && appUpdateReport.release_url && (
                <button
                  type="button"
                  onClick={() => void openUrl(appUpdateReport.release_url!)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/40 bg-amber-500/20 px-3 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/30"
                >
                  <ExternalLink className="h-3 w-3" />
                  <span>Download Release</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* 2. Appearance */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.07] pt-5">
          <div className="flex items-center gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-white/[0.1] bg-white/[0.05]">
              <Palette className="h-5 w-5 studio-accent-text" />
            </div>
            <h3 className="text-base font-semibold text-[#F5F5FA]">Appearance</h3>
          </div>

          <div className="relative">
            <select
              aria-label="Theme"
              value={theme}
              onChange={(event) => onChangeTheme(event.currentTarget.value as AppTheme)}
              className="h-11 min-w-48 cursor-pointer appearance-none rounded-full bg-white/[0.08] pl-5 pr-11 text-sm font-semibold text-zinc-100 hover:bg-white/[0.12] focus-visible:outline focus-visible:outline-2 focus-visible:outline-white/60"
            >
              <option className="bg-zinc-900" value="lime">Lime</option>
              <option className="bg-zinc-900" value="dark">Dark Mode</option>
            </select>
            <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
          </div>
        </div>

        {/* 3. Navigation Layout */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.07] pt-5">
          <div className="flex items-center gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-white/[0.1] bg-white/[0.05]">
              <PanelTop className="h-5 w-5 studio-accent-text" />
            </div>
            <h3 className="text-base font-semibold text-[#F5F5FA]">Navigation Layout</h3>
          </div>

          <div className="inline-flex items-center gap-1 rounded-full border border-white/[0.1] bg-black/35 p-1">
            <button
              type="button"
              onClick={() => onChangeNavLayout("top")}
              className={`inline-flex h-10 items-center gap-2 rounded-full px-5 text-sm font-semibold transition-all ${
                navLayout === "top"
                  ? "studio-accent-pill"
                  : "text-zinc-300 hover:text-[#F5F5FA]"
              }`}
            >
              <PanelTop className="h-4 w-4" />
              <span>Top Bar</span>
            </button>
            <button
              type="button"
              onClick={() => onChangeNavLayout("left")}
              className={`inline-flex h-10 items-center gap-2 rounded-full px-5 text-sm font-semibold transition-all ${
                navLayout === "left"
                  ? "studio-accent-pill"
                  : "text-zinc-300 hover:text-[#F5F5FA]"
              }`}
            >
              <LayoutPanelLeft className="h-4 w-4" />
              <span>Left Corner List</span>
            </button>
          </div>
        </div>

        {/* 4. Load Video Thumbnails */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.07] pt-5">
          <div className="flex items-center gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-white/[0.1] bg-white/[0.05]">
              <ImageIcon className="h-5 w-5 studio-accent-text" />
            </div>
            <h3 className="text-base font-semibold text-[#F5F5FA]">Load Video Thumbnails</h3>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={loadThumbnails}
            onClick={() => onChangeLoadThumbnails(!loadThumbnails)}
            className={`inline-flex h-11 items-center gap-2 rounded-full px-5 text-sm font-semibold transition-all ${
              loadThumbnails
                ? "studio-accent-pill hover:brightness-110"
                : "border border-white/[0.12] bg-white/[0.05] text-zinc-300 hover:bg-white/[0.1]"
            }`}
          >
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                loadThumbnails ? "bg-[var(--studio-accent-ink)]" : "bg-zinc-500"
              }`}
            />
            <span>{loadThumbnails ? "ON" : "OFF"}</span>
          </button>
        </div>

        {/* 5. Verify Engine */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.07] pt-5">
          <div className="flex items-center gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-white/[0.1] bg-white/[0.05]">
              <Activity className="h-5 w-5 studio-accent-text" />
            </div>
            <h3 className="text-base font-semibold text-[#F5F5FA]">Verify Engine</h3>
          </div>

          <button
            type="button"
            onClick={handleVerifyEngine}
            disabled={actionLoading}
            className="inline-flex h-11 items-center gap-2 rounded-full border border-white/[0.12] bg-white/[0.06] px-5 text-sm font-semibold text-[#F5F5FA] transition-colors hover:border-white/25 hover:bg-white/[0.12] disabled:opacity-50"
          >
            {actionLoading ? (
              <RefreshCw className="h-4 w-4 animate-spin studio-accent-text" />
            ) : (
              <Activity className="h-4 w-4 studio-accent-text" />
            )}
            <span>Verify Engine</span>
          </button>
        </div>

        {/* 6. Copy Diagnostics */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.07] pt-5">
          <div className="flex items-center gap-4">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-white/[0.1] bg-white/[0.05]">
              <Copy className="h-5 w-5 studio-accent-text" />
            </div>
            <h3 className="text-base font-semibold text-[#F5F5FA]">Copy Diagnostics</h3>
          </div>

          <button
            type="button"
            onClick={onCopyDiagnostics}
            className="inline-flex h-11 items-center gap-2 rounded-full studio-accent-pill px-5 text-sm font-semibold transition-transform hover:scale-[1.02]"
          >
            <Copy className="h-4 w-4" />
            <span>Copy Diagnostics</span>
          </button>
        </div>
      </div>

      {/* 2-Column Split Layout: Activity (Live CMD Feed) | Detected Problems & Issues */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Left Panel: Live CMD-Style Activity Feed */}
        <div className="flex flex-col rounded-3xl glass-panel p-6 shadow-glass">
          <div className="mb-3 flex items-center justify-between border-b border-white/[0.07] pb-3">
            <div className="flex items-center gap-2">
              <Terminal className="h-4 w-4 studio-accent-text" />
              <h3 className="text-sm font-semibold text-[#F5F5FA]">Activity</h3>
            </div>
            <div className="flex items-center gap-2">
              {!autoScroll && (
                <button
                  type="button"
                  onClick={handleResumeAutoScroll}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] px-2.5 py-0.5 font-mono text-[10px] font-semibold studio-accent-text hover:opacity-90"
                >
                  <ArrowDown className="h-3 w-3" />
                  <span>Resume Auto-Scroll</span>
                </button>
              )}
              <span className="font-mono text-[11px] text-zinc-400">
                1,500-line ring
              </span>
            </div>
          </div>

          {/* Crisp Dark Monospace CMD Terminal Viewer */}
          <div
            ref={terminalRef}
            onScroll={handleTerminalScroll}
            className="flex-1 min-h-[380px] max-h-[500px] overflow-y-auto rounded-2xl border border-white/[0.08] bg-[#06060A] p-3.5 font-mono text-[11px] leading-relaxed"
          >
            {dedupedCmdLogs.length === 0 ? (
              <div className="py-16 text-center text-zinc-400">
                Waiting for live command output...
              </div>
            ) : (
              <div className="space-y-1">
                {dedupedCmdLogs.map((item, idx) => {
                  const isErr = item.stream === "error";
                  const isWarn = item.stream === "warn";
                  const lineColor = isErr
                    ? "text-rose-300"
                    : isWarn
                      ? "text-amber-200"
                      : item.stream === "stderr"
                        ? "text-zinc-300"
                        : "text-zinc-100";

                  return (
                    <div
                      key={`${item.timestamp}-${item.source}-${idx}`}
                      className="flex items-start gap-2 break-words"
                    >
                      <span className="shrink-0 text-[10px] text-zinc-500 select-none">
                        {item.timestamp}
                      </span>
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0 text-[10px] font-semibold ${sourceTagStyle(item.source)}`}
                      >
                        [{item.source}]
                      </span>
                      <span className={`min-w-0 flex-1 whitespace-pre-wrap ${lineColor}`}>
                        {item.line}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Right Panel: Detected Problems & Issues */}
        <div className="flex flex-col rounded-3xl glass-panel p-6 shadow-glass">
          <div className="mb-3 flex items-center justify-between border-b border-white/[0.07] pb-3">
            <div className="flex items-center gap-2">
              <ShieldAlert
                className={`h-4 w-4 ${problemEntries.length > 0 ? "text-rose-400" : "studio-accent-text"}`}
              />
              <h3 className="text-sm font-semibold text-[#F5F5FA]">Detected Problems &amp; Issues</h3>
            </div>
            <span className="text-xs font-medium text-zinc-300">
              Warnings • Errors • CUDA Fallbacks
            </span>
          </div>

          <div className="flex flex-1 min-h-[380px] max-h-[500px] flex-col space-y-2 overflow-y-auto pr-1">
            {problemEntries.length === 0 ? (
              <div className="flex flex-1 flex-col items-center justify-center text-center">
                <AlertTriangle className="h-8 w-8 studio-accent-text" />
                <p className="mt-3 text-sm font-semibold text-[#F5F5FA]">No Problems Detected</p>
              </div>
            ) : (
              problemEntries.map((entry, idx) => {
                const isCrash = entry.level === "CRASH";
                const isErr = entry.level === "ERROR";
                const badgeLabel = isCrash ? "Crash" : isErr ? "Error" : "Warning";
                const badgeStyle = isCrash
                  ? "border-fuchsia-400/45 bg-fuchsia-500/20 text-fuchsia-200"
                  : isErr
                    ? "border-rose-500/40 bg-rose-500/15 text-rose-300"
                    : "border-amber-400/35 bg-amber-400/15 text-amber-200";

                return (
                  <div
                    key={`${entry.timestamp}-err-${idx}`}
                    className="rounded-2xl border border-white/[0.07] bg-black/35 px-3.5 py-2.5"
                  >
                    <div className="flex flex-wrap items-baseline gap-2">
                      <span className="text-[11px] font-medium text-zinc-400">
                        {formatReadableLogTime(entry.timestamp)}
                      </span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badgeStyle}`}
                      >
                        {badgeLabel}
                      </span>
                      <span className="min-w-0 flex-1 break-words text-xs text-[#F5F5FA]">
                        {entry.message}
                      </span>
                    </div>
                    {entry.details && (
                      <pre className="mt-2 max-h-36 overflow-auto rounded-2xl border border-white/[0.06] bg-black/50 p-2.5 font-mono text-[10px] text-zinc-300">
                        {entry.details}
                      </pre>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </motion.div>
  );
}
