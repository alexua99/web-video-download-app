"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useLanguage } from "@/components/LanguageProvider";
import {
  interpolate,
  isErrorCode,
  qualityLabel,
  type ErrorCode,
} from "@/lib/i18n";
import { apiUrl } from "@/lib/api-base";
import type { Platform } from "@/lib/platforms";
import type { VideoFormatOption, VideoInfo } from "@/lib/ytdlp";

type InfoResponse = VideoInfo & { platform: Platform };
type Status = "idle" | "loading-info" | "ready" | "downloading";

function platformFromUrl(value: string): Platform | null {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    if (hostname.includes("youtu")) return "youtube";
    if (hostname.includes("tiktok")) return "tiktok";
    if (hostname.includes("instagram") || hostname.includes("instagr.am")) {
      return "instagram";
    }
  } catch {
    return null;
  }
  return null;
}

async function readApiError(
  response: Response,
): Promise<{ code: ErrorCode; retryAfter: number }> {
  let code: ErrorCode = "generic";
  try {
    const data = (await response.json()) as { code?: string };
    if (data.code && isErrorCode(data.code)) code = data.code;
  } catch {
    // not json
  }

  const retryHeader = response.headers.get("Retry-After");
  let retryAfter = Number(retryHeader);
  if (retryHeader && !Number.isFinite(retryAfter)) {
    retryAfter = Math.ceil((Date.parse(retryHeader) - Date.now()) / 1000);
  }
  if (!Number.isFinite(retryAfter) || retryAfter <= 0) {
    retryAfter =
      response.status === 429 || code === "rate_limited"
        ? 60
        : code === "too_busy"
          ? 15
          : 0;
  }

  return { code, retryAfter: Math.ceil(retryAfter) };
}

function filenameFromHeaders(response: Response): string {
  const encoded = response.headers.get("X-Filename");
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  }

  const disposition = response.headers.get("Content-Disposition") ?? "";
  const utfMatch = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (utfMatch) {
    return decodeURIComponent(utfMatch[1]);
  }
  const asciiMatch = disposition.match(/filename="([^"]+)"/i);
  return asciiMatch?.[1] || "video.mp4";
}

function shareFilename(name: string, audio: boolean): string {
  const extension = audio ? "mp3" : "mp4";
  const fallback = audio ? "audio" : "video";
  const title = name.replace(/\.[a-z0-9]{2,4}$/i, "");
  const base = audio
    ? title.trim()
    : title
        .replace(/[^\p{L}\p{N} _-]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80)
        .trim();
  return `${base || fallback}.${extension}`;
}

export function Downloader() {
  const { locale, t } = useLanguage();
  const [url, setUrl] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<ErrorCode | null>(null);
  const [info, setInfo] = useState<InfoResponse | null>(null);
  const [quality, setQuality] = useState("best");
  const [progress, setProgress] = useState<number | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState<number | null>(null);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [ahead, setAhead] = useState(0);
  const [phoneFile, setPhoneFile] = useState<File | null>(null);
  const [desktopSite, setDesktopSite] = useState(false);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const resultRef = useRef<HTMLElement | null>(null);
  const scrollToResult = useRef(false);
  const setResultRef = (element: HTMLElement | null) => {
    resultRef.current = element;
  };

  const guessedPlatform = useMemo(() => platformFromUrl(url.trim()), [url]);
  const platforms = [
    { id: "youtube" as const, name: "YouTube", hint: t.youtubeHint },
    { id: "tiktok" as const, name: "TikTok", hint: t.tiktokHint },
    { id: "instagram" as const, name: "Instagram", hint: t.instagramHint },
  ];

  useEffect(() => {
    const waiting = status === "loading-info" || status === "downloading";
    if (!waiting) {
      setAhead(0);
      return;
    }

    let cancelled = false;
    const bucket = status === "loading-info" ? "info" : "download";

    const tick = async () => {
      try {
        const response = await fetch(apiUrl("/api/queue"), { cache: "no-store" });
        if (!response.ok) return;
        const data = (await response.json()) as {
          info?: { active?: number; waiting?: number; max?: number };
          download?: { active?: number; waiting?: number; max?: number };
        };
        const active = Number(data[bucket]?.active ?? 0);
        const waitingCount = Number(data[bucket]?.waiting ?? 0);
        const limit = Number(data[bucket]?.max) || (bucket === "info" ? 2 : 4);
        if (!cancelled) {
          setAhead(active >= limit ? Math.max(0, waitingCount) : 0);
        }
      } catch {
        // queue status is optional
      }
    };

    void tick();
    const timer = window.setInterval(() => void tick(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [status]);

  useEffect(() => {
    if (!cooldownUntil) return;

    const updateCountdown = () => {
      const remaining = Math.max(
        0,
        Math.ceil((cooldownUntil - Date.now()) / 1000),
      );
      setCooldownSeconds(remaining);
      if (remaining === 0) {
        setCooldownUntil(null);
        setError((current) =>
          current === "rate_limited" || current === "too_busy" ? null : current,
        );
      }
    };

    updateCountdown();
    const timer = window.setInterval(updateCountdown, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownUntil]);

  // After Find: scroll to the skeleton while loading, then to the video card.
  useEffect(() => {
    if (!scrollToResult.current) return;
    if (status !== "loading-info" && status !== "ready") return;
    if (status === "ready") scrollToResult.current = false;

    const element = resultRef.current;
    if (!element) return;
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    element.scrollIntoView({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "start",
    });
  }, [status, info]);

  function startCooldown(seconds: number) {
    if (seconds <= 0) return;
    setCooldownSeconds(seconds);
    setCooldownUntil(Date.now() + seconds * 1000);
  }

  async function fetchInfo(event: React.FormEvent) {
    event.preventDefault();
    if (cooldownSeconds > 0) return;
    // Close the mobile keyboard so the scroll to the result isn't cut off.
    (document.activeElement as HTMLElement | null)?.blur();
    scrollToResult.current = true;
    setError(null);
    setInfo(null);
    setStatus("loading-info");
    setProgress(null);

    try {
      const response = await fetch(apiUrl("/api/info"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept-Language": locale,
        },
        body: JSON.stringify({ url, locale }),
      });

      if (!response.ok) {
        const failure = await readApiError(response);
        startCooldown(failure.retryAfter);
        throw failure.code;
      }

      const data = (await response.json()) as InfoResponse;
      setInfo(data);
      setQuality(data.qualities[0]?.id ?? "best");
      setStatus("ready");
    } catch (err) {
      scrollToResult.current = false;
      setStatus("idle");
      setError(typeof err === "string" && isErrorCode(err) ? err : "parse_link");
    }
  }

  function shouldSaveOnPage() {
    const ua = navigator.userAgent;
    if (/iPhone|iPad|iPod|Android/i.test(ua)) return true;
    // iPhone and iPad in desktop mode report themselves as a Mac.
    return navigator.maxTouchPoints > 1;
  }

  useEffect(() => {
    setDesktopSite(
      /Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1,
    );
  }, []);

  useEffect(() => {
    if (!phoneFile) return;
    saveButtonRef.current?.scrollIntoView({ block: "center" });
  }, [phoneFile]);

  async function savePhoneFile() {
    if (!phoneFile) return;
    const audio =
      phoneFile.type.startsWith("audio/") || /\.mp3$/i.test(phoneFile.name);
    // Keep the title. For video, drop emoji and symbols: iOS Photos only
    // stores a shared file whose name looks like a plain video file.
    const file = new File([phoneFile], shareFilename(phoneFile.name, audio), {
      type: audio ? "audio/mpeg" : "video/mp4",
    });
    try {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file] });
        return;
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
    }

    const objectUrl = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = file.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
  }

  async function download() {
    if (!info || cooldownSeconds > 0) return;
    setError(null);
    setPhoneFile(null);
    setAhead(0);
    setStatus("downloading");
    setProgress(null);

    try {
      const response = await fetch(apiUrl("/api/download"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept-Language": locale,
        },
        body: JSON.stringify({
          url: info.webpageUrl || url,
          quality,
          locale,
        }),
      });

      if (!response.ok) {
        const failure = await readApiError(response);
        startCooldown(failure.retryAfter);
        throw failure.code;
      }

      const filename = filenameFromHeaders(response);
      const total = Number(response.headers.get("Content-Length") || 0);
      const body = response.body;

      if (!body) {
        throw "no_file" satisfies ErrorCode;
      }

      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          if (total > 0) {
            setProgress(Math.min(99, Math.round((received / total) * 100)));
          }
        }
      }

      const mime =
        response.headers.get("Content-Type") ||
        (filename.endsWith(".mp4")
          ? "video/mp4"
          : filename.endsWith(".mp3")
            ? "audio/mpeg"
            : "application/octet-stream");
      const type = mime.split(";")[0].trim() || "video/mp4";
      const blob = new Blob(
        chunks.map((chunk) => chunk.slice()),
        { type },
      );

      if (shouldSaveOnPage()) {
        const file = new File([blob], filename, { type });
        setPhoneFile(file);
        setProgress(100);
        setStatus("ready");
        return;
      }

      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);

      setProgress(100);
      setStatus("ready");
    } catch (err) {
      setStatus("ready");
      setProgress(null);
      setError(
        typeof err === "string" && isErrorCode(err) ? err : "download_failed",
      );
    }
  }

  async function pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setUrl(text.trim());
        setError(null);
      }
    } catch {
      setError("clipboard");
    }
  }

  return (
    <div className="flex w-full max-w-2xl flex-col gap-8">
      <form onSubmit={fetchInfo} className="relative">
        <div className="search-shell">
          <label className="sr-only" htmlFor="video-url">
            {t.urlLabel}
          </label>
          <input
            id="video-url"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder={t.placeholder}
            autoComplete="off"
            inputMode="url"
            className="search-input"
            disabled={status === "loading-info" || status === "downloading"}
          />
          <div className="search-actions">
            <button
              type="button"
              className="ghost-button"
              onClick={pasteFromClipboard}
              disabled={status === "loading-info" || status === "downloading"}
            >
              {t.paste}
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={
                !url.trim() ||
                status === "loading-info" ||
                status === "downloading" ||
                cooldownSeconds > 0
              }
            >
              {status === "loading-info"
                ? t.searching
                : cooldownSeconds > 0
                  ? interpolate(t.waitSeconds, { seconds: cooldownSeconds })
                  : t.find}
            </button>
          </div>
        </div>
        {guessedPlatform ? (
          <p className="mt-3 text-sm text-white/55">
            {interpolate(t.looksLike, {
              platform:
                platforms.find((item) => item.id === guessedPlatform)?.name ??
                guessedPlatform,
            })}
          </p>
        ) : (
          <p className="mt-3 text-sm text-white/40">
            {t.urlHint} {t.durationLimit}
          </p>
        )}
      </form>

      <div className="grid gap-3 sm:grid-cols-3">
        {platforms.map((platform) => {
          const active =
            guessedPlatform === platform.id || info?.platform === platform.id;
          return (
            <div
              key={platform.id}
              className={`platform-chip ${active ? "platform-chip-active" : ""}`}
            >
              <PlatformMark platform={platform.id} />
              <div>
                <div className="text-sm font-semibold text-white">
                  {platform.name}
                </div>
                <div className="text-xs text-white/45">{platform.hint}</div>
              </div>
            </div>
          );
        })}
      </div>

      {error ? (
        <div className="error-banner" role="alert" aria-live="polite">
          {t[error]}
          {cooldownSeconds > 0 ? (
            <span className="ml-1 font-semibold text-white">
              {interpolate(t.retryCountdown, { seconds: cooldownSeconds })}
            </span>
          ) : null}
        </div>
      ) : null}

      {status === "loading-info" ? (
        <div ref={setResultRef} className="scroll-mt-6 space-y-3">
          {ahead > 0 ? (
            <p className="text-sm text-white/70" role="status">
              {interpolate(t.queueAhead, { count: ahead })}
            </p>
          ) : null}
          <PreviewSkeleton />
        </div>
      ) : null}

      {info && status !== "loading-info" ? (
        <article ref={setResultRef} className="result-card scroll-mt-6">
          <div className="result-media">
            {info.thumbnail ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={info.thumbnail} alt="" className="h-full w-full object-cover" />
            ) : (
              <div className="flex h-full items-center justify-center bg-white/5 text-white/40">
                {t.noPreview}
              </div>
            )}
            {info.durationLabel ? (
              <span className="duration-badge">{info.durationLabel}</span>
            ) : null}
          </div>

          <div className="flex flex-1 flex-col gap-5 p-5">
            <div>
              <p className="mb-1 text-xs uppercase tracking-[0.18em] text-white/40">
                {info.platform}
              </p>
              <h2 className="font-[family-name:var(--font-display)] text-xl leading-snug text-white">
                {info.title}
              </h2>
              {info.uploader ? (
                <p className="mt-2 text-sm text-white/50">{info.uploader}</p>
              ) : null}
            </div>

            <fieldset className="space-y-2">
              <legend className="text-sm text-white/60">{t.quality}</legend>
              <div className="flex flex-wrap gap-2">
                {info.qualities.map((option) => (
                  <QualityChip
                    key={option.id}
                    option={option}
                    label={qualityLabel(locale, option.id)}
                    selected={quality === option.id}
                    disabled={status === "downloading"}
                    onSelect={setQuality}
                  />
                ))}
              </div>
            </fieldset>

            {phoneFile ? (
              <button
                ref={saveButtonRef}
                type="button"
                onClick={() => void savePhoneFile()}
                className="primary-button download-button"
              >
                {t.saveToPhone}
              </button>
            ) : null}
            {phoneFile && desktopSite ? (
              <p className="text-sm text-white/60">{t.desktopSaveHint}</p>
            ) : null}

            <button
              type="button"
              onClick={download}
              disabled={status === "downloading" || cooldownSeconds > 0}
              className="primary-button download-button"
            >
              {status === "downloading"
                ? progress === null
                  ? t.preparing
                  : interpolate(t.downloading, { progress })
                : cooldownSeconds > 0
                  ? interpolate(t.waitSeconds, { seconds: cooldownSeconds })
                  : t.download}
            </button>

            {status === "downloading" && ahead > 0 ? (
              <p className="text-sm text-white/70" role="status">
                {interpolate(t.queueAhead, { count: ahead })}
              </p>
            ) : null}

            {status === "downloading" ? (
              <div className="progress-track" aria-hidden>
                <div
                  className="progress-fill"
                  style={{ width: `${progress ?? 12}%` }}
                />
              </div>
            ) : null}
          </div>
        </article>
      ) : null}
    </div>
  );
}

function QualityChip({
  option,
  label,
  selected,
  disabled,
  onSelect,
}: {
  option: VideoFormatOption;
  label: string;
  selected: boolean;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(option.id)}
      disabled={disabled}
      className={`quality-chip ${selected ? "quality-chip-selected" : ""}`}
    >
      {label}
    </button>
  );
}

function PreviewSkeleton() {
  return (
    <div className="result-card overflow-hidden">
      <div className="skeleton h-44 w-full sm:h-auto sm:w-56" />
      <div className="flex flex-1 flex-col gap-3 p-5">
        <div className="skeleton h-3 w-20" />
        <div className="skeleton h-6 w-11/12" />
        <div className="skeleton h-4 w-1/3" />
        <div className="mt-4 skeleton h-11 w-full" />
      </div>
    </div>
  );
}

function PlatformMark({ platform }: { platform: Platform }) {
  if (platform === "youtube") {
    return (
      <span className="mark mark-youtube" aria-hidden>
        <svg viewBox="0 0 24 24" className="h-4 w-4 fill-current">
          <path d="M23 12.2s0-3.2-.4-4.6c-.2-.9-.9-1.6-1.8-1.8C19.2 5.4 12 5.4 12 5.4s-7.2 0-8.8.4c-.9.2-1.6.9-1.8 1.8C1 9 1 12.2 1 12.2s0 3.2.4 4.6c.2.9.9 1.6 1.8 1.8 1.6.4 8.8.4 8.8.4s7.2 0 8.8-.4c.9-.2 1.6-.9 1.8-1.8.4-1.4.4-4.6.4-4.6zM9.8 15.5V8.9l6.2 3.3-6.2 3.3z" />
        </svg>
      </span>
    );
  }

  if (platform === "tiktok") {
    return (
      <span className="mark mark-tiktok" aria-hidden>
        <svg viewBox="0 0 24 24" className="h-4 w-4 fill-current">
          <path d="M14.5 3c.4 2.6 1.8 4.5 4.5 4.8v3.1c-1.5 0-2.9-.5-4.1-1.3v6.7c0 3.5-2.8 6.4-6.4 6.4S2 19.8 2 16.2s2.8-6.4 6.4-6.4c.4 0 .8 0 1.1.1v3.3c-.4-.1-.7-.2-1.1-.2-1.8 0-3.2 1.5-3.2 3.2s1.5 3.2 3.2 3.2 3.2-1.5 3.2-3.2V3h2.9z" />
        </svg>
      </span>
    );
  }

  return (
    <span className="mark mark-instagram" aria-hidden>
      <svg viewBox="0 0 24 24" className="h-4 w-4 fill-current">
        <path d="M8 3h8a5 5 0 0 1 5 5v8a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5V8a5 5 0 0 1 5-5zm0 2a3 3 0 0 0-3 3v8a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3V8a3 3 0 0 0-3-3H8zm9.2 1.3a1.1 1.1 0 1 1 0 2.2 1.1 1.1 0 0 1 0-2.2zM12 8.2A3.8 3.8 0 1 1 8.2 12 3.8 3.8 0 0 1 12 8.2zm0 2a1.8 1.8 0 1 0 1.8 1.8A1.8 1.8 0 0 0 12 10.2z" />
      </svg>
    </span>
  );
}
