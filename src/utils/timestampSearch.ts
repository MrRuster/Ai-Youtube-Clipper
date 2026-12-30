import type { Segment } from "../types";

export interface ParsedTimestampSearch {
  isTimestampQuery: boolean;
  /** Exact parsed timestamp in seconds when query represents a full time or plain seconds. */
  targetSeconds: number | null;
  /** Incomplete clock prefix, such as 40: or 1:02:. */
  prefixQuery: string | null;
}

export interface SegmentSearchMatch {
  segment: Segment;
  key: string;
  textMatch: boolean;
  formattedTimeMatch: boolean;
  spanTimeMatch: boolean;
  isTimestampMatch: boolean;
  isBestMatch: boolean;
}

function normalizeDigits(value: string): string {
  return value.replace(/[०-९]/g, (digit) => String(digit.charCodeAt(0) - 0x0966));
}

export function parseTimestampSearchQuery(raw: string): ParsedTimestampSearch {
  const value = normalizeDigits(raw.trim().replace(/^\[|\]$/g, "").trim());
  const exact = (seconds: number): ParsedTimestampSearch => ({
    isTimestampQuery: true,
    targetSeconds: seconds,
    prefixQuery: null,
  });

  // An explicit seconds suffix always wins, even for compact clock numbers.
  if (/^\d+(?:\.\d+)?s$/i.test(value) || /^\d+\.\d+$/.test(value)) {
    return exact(parseFloat(value));
  }
  if (/^\d+$/.test(value)) {
    if (value.length >= 3 && value.length <= 6) {
      const seconds = Number(value.slice(-2));
      const minutes = Number(value.slice(-4, -2));
      const hours = Number(value.slice(0, -4));
      if (seconds < 60 && (value.length <= 4 || minutes < 60)) {
        return exact(hours * 3600 + minutes * 60 + seconds);
      }
    }
    return exact(Number(value));
  }

  const clock = /^(?:(\d{1,3}):)?(\d{1,3}):([0-5]\d(?:\.\d+)?)$/.exec(value);
  if (clock && (!clock[1] || Number(clock[2]) < 60)) {
    return exact(Number(clock[1] ?? 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]));
  }
  const prefix = /^\d{1,3}:(?:[0-5]?\d:)?[0-5]?$/.test(value);
  return { isTimestampQuery: prefix, targetSeconds: null, prefixQuery: prefix ? value : null };
}

function matchesPrefix(start: number, prefix: string): boolean {
  const seconds = Math.floor(start);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  const tail = pad(minutes % 60) + ":" + pad(seconds % 60);
  const clock = pad(hours) + ":" + tail;
  const short = pad(minutes) + ":" + pad(seconds % 60);
  return [clock, short].some((time) => time.startsWith(prefix) || time.replace(/^0/, "").startsWith(prefix));
}

export function matchTranscriptSegments(
  segments: Segment[],
  rawQuery: string,
  totalDuration?: number
): {
  parsed: ParsedTimestampSearch;
  matches: SegmentSearchMatch[];
  bestMatchKey: string | null;
} {
  const query = normalizeDigits(rawQuery.trim().toLowerCase());
  const parsed = parseTimestampSearchQuery(rawQuery);

  if (!query) {
    return {
      parsed,
      matches: segments.map((segment) => ({
        segment,
        key: `seg-${segment.id}-${segment.start}`,
        textMatch: false,
        formattedTimeMatch: false,
        spanTimeMatch: false,
        isTimestampMatch: false,
        isBestMatch: false,
      })),
      bestMatchKey: null,
    };
  }

  const t = parsed.targetSeconds;
  const lastEnd = segments.reduce((end, seg) => Math.max(end, seg.end), 0);
  const duration = totalDuration && totalDuration > 0 ? totalDuration : lastEnd;
  const inRange = t !== null && Number.isFinite(t) && t <= duration;
  const numeric = /^\d+(?:\.\d+)?$/.test(query);
  const numberPattern = numeric ? new RegExp("(?:^|\\D)" + query.replace(".", "\\.") + "(?!\\d)") : null;
  let bestSpanKey: string | null = null;
  let bestFormattedKey: string | null = null;
  let nearestKey: string | null = null;
  let distance = Infinity;
  const preliminary: SegmentSearchMatch[] = [];

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const key = `seg-${segment.id}-${segment.start}`;
    const text = normalizeDigits(segment.text.toLowerCase());
    const textMatch = numberPattern
      ? numberPattern.test(text.replace(/(\d),\s*(?=\d)/g, "$1"))
      : text.includes(query);
    const formattedTimeMatch = parsed.prefixQuery !== null && matchesPrefix(segment.start, parsed.prefixQuery);
    const spanTimeMatch = inRange && t >= segment.start &&
      (t < segment.end || (t === lastEnd && t === segment.end));
    if (inRange && !spanTimeMatch) {
      const gap = Math.min(Math.abs(t - segment.start), Math.abs(t - segment.end));
      if (gap < distance) {
        distance = gap;
        nearestKey = key;
      }
    }
    const isTimestampMatch = formattedTimeMatch || spanTimeMatch;
    if (textMatch || isTimestampMatch || inRange) {
      if (spanTimeMatch && bestSpanKey === null) {
        bestSpanKey = key;
      }
      if (formattedTimeMatch && bestFormattedKey === null) {
        bestFormattedKey = key;
      }
      preliminary.push({
        segment,
        key,
        textMatch,
        formattedTimeMatch,
        spanTimeMatch,
        isTimestampMatch,
        isBestMatch: false,
      });
    }
  }

  const bestMatchKey = bestSpanKey ?? bestFormattedKey ?? nearestKey;
  const matches = preliminary.filter((m) => m.textMatch || m.isTimestampMatch || m.key === bestMatchKey).map((m) => ({
    ...m,
    isTimestampMatch: m.isTimestampMatch || m.key === bestMatchKey,
    isBestMatch: bestMatchKey !== null && m.key === bestMatchKey,
  }));

  return { parsed, matches, bestMatchKey };
}
