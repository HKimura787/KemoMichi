import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, forwardRef } from "react";
import { editGuide, guideCenter, guidePixels, type GuideMode, type Point } from "../guideGeometry";
import { mediaUrl } from "../api";
import { useI18n } from "../i18n";
import type { ColorAdjust, Detection, FileDetail, Guide, ShapeKind, VideoInfo } from "../types";

// Colour-blind-safe annotation colours (Okabe & Ito 2008), design system §2.7.
export const ANNOTATION_COLORS = ["#E69F00", "#56B4E9", "#009E73", "#F0E442", "#0072B2", "#D55E00", "#CC79A7", "#FFFFFF"];

export const NEUTRAL_COLOR: ColorAdjust = { brightness: 1, contrast: 1, saturation: 1, gamma: 1, grayscale: false };

export function filterCss(c: ColorAdjust): string {
  return `url(#km-gamma) brightness(${c.brightness}) contrast(${c.contrast}) saturate(${c.saturation}) grayscale(${c.grayscale ? 1 : 0})`;
}

export interface ViewerHandle {
  currentFrame: () => number;
  seekFrame: (frame: number) => void;
  step: (delta: number) => void;
  togglePlay: () => void;
  pause: () => void;
  fit: () => void;
  capture: () => Promise<string | null>;
  isPlaying: () => boolean;
}

interface Props {
  mediaSession: string;
  initialFrame?: number;
  onPositionCommit?: () => void;
  detail: FileDetail | null;
  missingPath: string;
  color: ColorAdjust;
  compare: boolean;
  guides: Guide[];
  showGuides: boolean;
  guideEdit: { id: string; mode: GuideMode } | null;
  onGuideEdited: (guide: Guide) => void;
  detections: Detection[];
  showBoxes: boolean;
  boxThreshold: number;
  categoryLabel: (d: Detection) => string;
  drawing: ShapeKind | null;
  onDrawn: (shape: ShapeKind, points: [number, number][]) => void;
  videoInfo: VideoInfo | null;
  playbackRate?: number;
  onFrame: (frame: number) => void;
}

export const Viewer = forwardRef<ViewerHandle, Props>(function Viewer(props, ref) {
  const { t } = useI18n();
  const { detail, color, compare } = props;
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const [draft, setDraft] = useState<[number, number][]>([]);
  const [hover, setHover] = useState<[number, number] | null>(null);
  const [frame, setFrame] = useState(0);
  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);
  const [preview, setPreview] = useState<Guide | null>(null);
  const gesture = useRef<{ id: number; guide: Guide; mode: GuideMode; from: Point; vertex: number; last: Guide } | null>(null);
  const cancelEdit = useCallback(() => {
    const id = gesture.current?.id;
    gesture.current = null;
    if (id !== undefined && stageRef.current?.hasPointerCapture(id)) stageRef.current.releasePointerCapture(id);
    setPreview(null);
  }, []);
  useLayoutEffect(cancelEdit, [detail?.id, props.mediaSession, props.guideEdit?.id, props.guideEdit?.mode, props.showGuides, cancelEdit]);
  const isVideo = detail?.kind === "video";
  const onFrameRef = useRef(props.onFrame);
  onFrameRef.current = props.onFrame;
  const frameTimes = props.videoInfo?.frameTimes ?? [];
  const resumeApplied = useRef<number | null>(null);

  const fit = useCallback(() => {
    const stage = stageRef.current;
    if (!stage || !natural) return;
    const scale = Math.min(stage.clientWidth / natural.w, stage.clientHeight / natural.h);
    setView({ scale, x: (stage.clientWidth - natural.w * scale) / 2, y: (stage.clientHeight - natural.h * scale) / 2 });
  }, [natural]);

  useLayoutEffect(fit, [fit]);
  useEffect(() => {
    const onResize = () => fit();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [fit]);
  useEffect(() => {
    setNatural(null);
    setDraft([]);
    setFrame(0);
  }, [detail?.id]);
  useEffect(() => setDraft([]), [props.drawing]);

  // ---- video frames ---------------------------------------------------------------------
  const frameAt = useCallback((time: number) => {
    if (!frameTimes.length) return 0;
    let lo = 0, hi = frameTimes.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (frameTimes[mid] <= time + 1e-4) lo = mid; else hi = mid - 1;
    }
    return lo;
  }, [frameTimes]);

  const seekFrame = useCallback((target: number) => {
    const video = videoRef.current;
    if (!video || !frameTimes.length) return;
    const f = Math.max(0, Math.min(frameTimes.length - 1, target));
    const next = frameTimes[f + 1] ?? frameTimes[f] + 0.04;
    // Aim a quarter into the frame so rounding never shows the previous one.
    video.currentTime = frameTimes[f] + (next - frameTimes[f]) / 4;
    setFrame(f);
    onFrameRef.current(f);
  }, [frameTimes]);

  useEffect(() => {
    if (!isVideo || !detail || !natural || !frameTimes.length || resumeApplied.current === detail.id) return;
    resumeApplied.current = detail.id;
    seekFrame(props.initialFrame ?? 0);
  }, [isVideo, detail?.id, natural, frameTimes, props.initialFrame, seekFrame]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isVideo) return;
    let handle = 0;
    const anyVideo = video as any;
    const update = () => {
      const f = frameAt(video.currentTime);
      setFrame(f);
      onFrameRef.current(f);
    };
    const loop = () => {
      update();
      handle = anyVideo.requestVideoFrameCallback ? anyVideo.requestVideoFrameCallback(loop) : 0;
    };
    if (anyVideo.requestVideoFrameCallback) handle = anyVideo.requestVideoFrameCallback(loop);
    video.addEventListener("seeked", update);
    video.addEventListener("timeupdate", update);
    return () => {
      if (handle && anyVideo.cancelVideoFrameCallback) anyVideo.cancelVideoFrameCallback(handle);
      video.removeEventListener("seeked", update);
      video.removeEventListener("timeupdate", update);
    };
  }, [isVideo, frameAt, detail?.id]);

  useEffect(() => {
    if (videoRef.current && props.playbackRate) {
      videoRef.current.playbackRate = props.playbackRate;
    }
  }, [props.playbackRate, detail?.id]);

  useImperativeHandle(ref, () => ({
    currentFrame: () => frame,
    pause: () => videoRef.current?.pause(),
    seekFrame,
    step: (delta) => {
      videoRef.current?.pause();
      seekFrame(frame + delta);
    },
    togglePlay: () => {
      const v = videoRef.current;
      if (!v) return;
      if (v.paused) v.play(); else v.pause();
    },
    fit,
    isPlaying: () => {
      const v = videoRef.current;
      return !!(v && !v.paused && !v.ended && v.readyState > 1);
    },
    capture: async () => {
      if (!natural) return null;
      try {
        const canvas = document.createElement("canvas");
        canvas.width = natural.w;
        canvas.height = natural.h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;

        if (!compare) {
          ctx.filter = `brightness(${color.brightness}) contrast(${color.contrast}) saturate(${color.saturation}) grayscale(${color.grayscale ? 1 : 0})`;
        }

        if (isVideo && videoRef.current) {
          ctx.drawImage(videoRef.current, 0, 0, natural.w, natural.h);
        } else if (imgRef.current) {
          ctx.drawImage(imgRef.current, 0, 0, natural.w, natural.h);
        } else {
          return null;
        }

        if (!compare && color.gamma !== 1) {
          const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const d = imgData.data;
          const invGamma = 1 / color.gamma;
          const lut = new Uint8Array(256);
          for (let i = 0; i < 256; i++) {
            lut[i] = Math.min(255, Math.max(0, Math.round(255 * Math.pow(i / 255, invGamma))));
          }
          for (let i = 0; i < d.length; i += 4) {
            d[i] = lut[d[i]];
            d[i + 1] = lut[d[i + 1]];
            d[i + 2] = lut[d[i + 2]];
          }
          ctx.putImageData(imgData, 0, 0);
        }

        return canvas.toDataURL("image/jpeg", 0.95);
      } catch (err) {
        console.error("Frame capture error:", err);
        return null;
      }
    },
  }), [frame, seekFrame, fit, natural, isVideo, compare, color]);

  // ---- pan, zoom and drawing -----------------------------------------------------------
  const toImage = (e: { clientX: number; clientY: number }): [number, number] | null => {
    const stage = stageRef.current;
    if (!stage || !natural) return null;
    const rect = stage.getBoundingClientRect();
    const x = (e.clientX - rect.left - view.x) / (view.scale * natural.w);
    const y = (e.clientY - rect.top - view.y) / (view.scale * natural.h);
    return [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
  };

  const selected = props.showGuides ? props.guides.find(g => g.id === props.guideEdit?.id) : undefined;
  const pointerPixel = (e: React.PointerEvent): Point => {
    const rect = e.currentTarget.getBoundingClientRect();
    return [(e.clientX - rect.left - view.x) / view.scale, (e.clientY - rect.top - view.y) / view.scale];
  };
  const beginEdit = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!selected || !natural || !props.guideEdit || props.drawing || e.button !== 0 || gesture.current) return;
    const mode = props.guideEdit.mode;
    const from = pointerPixel(e);
    let vertex = -1;
    if (mode === "vertex") {
      const handle = (e.target as Element).closest("[data-guide-vertex]");
      if (!handle) return;
      vertex = Number(handle.getAttribute("data-guide-vertex"));
    }
    drag.current = null;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = { id: e.pointerId, guide: selected, mode, from, vertex, last: selected };
  };
  const updateEdit = (e: React.PointerEvent<HTMLDivElement>, finish = false) => {
    const g = gesture.current;
    if (!g || e.pointerId !== g.id || !natural) return;
    const result = editGuide(g.guide, natural, g.mode, g.from, pointerPixel(e), g.vertex);
    if (result) g.last = result;
    if (finish) {
      cancelEdit();
      if (g.last !== g.guide && JSON.stringify(g.last.points) !== JSON.stringify(g.guide.points)) props.onGuideEdited(g.last);
    } else setPreview(g.last);
  };

  const needed: Record<ShapeKind, number> = { line: 2, triangle: 3, rect: 2, circle: 2, polygon: Infinity };

  const onWheel = (e: React.WheelEvent) => {
    const stage = stageRef.current;
    if (!stage || gesture.current) return;
    const rect = stage.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;
    const factor = Math.exp(-e.deltaY * 0.0015);
    setView((v) => {
      const scale = Math.min(40, Math.max(0.05, v.scale * factor));
      const k = scale / v.scale;
      return { scale, x: px - (px - v.x) * k, y: py - (py - v.y) * k };
    });
  };

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || selected) return;
    if (props.drawing) {
      const p = toImage(e);
      if (!p) return;
      const points = [...draft, p];
      if (points.length >= needed[props.drawing]) {
        props.onDrawn(props.drawing, points);
        setDraft([]);
      } else {
        setDraft(points);
      }
      return;
    }
    drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
  };
  const onMouseMove = (e: React.MouseEvent) => {
    if (props.drawing) setHover(toImage(e));
    const d = drag.current;
    if (!d) return;
    setView((v) => ({ ...v, x: d.vx + e.clientX - d.x, y: d.vy + e.clientY - d.y }));
  };
  const finishPolygon = () => {
    if (props.drawing === "polygon" && draft.length >= 3) {
      props.onDrawn("polygon", draft);
      setDraft([]);
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelEdit();
      if (e.key === "Enter" && props.drawing === "polygon") finishPolygon();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!detail) {
    return <div className="stage"><div className="notice">{t("viewer.empty")}</div></div>;
  }
  if (!detail.exists) {
    return <div className="stage"><div className="notice">{t("viewer.missing", { path: props.missingPath })}</div></div>;
  }

  const w = natural?.w ?? 1, h = natural?.h ?? 1;
  const filter = compare ? "none" : filterCss(color);
  const lineWidth = Math.max(1, 2 / view.scale);
  const boxes = props.showBoxes
    ? props.detections.filter((d) => d.conf >= props.boxThreshold && d.category !== "0" &&
        (!isVideo || d.frame === null || d.frame === frame))
    : [];

  return (
    <div ref={stageRef} className={`stage${props.drawing ? " drawing" : ""}`}
         style={selected ? { touchAction: "none", cursor: props.guideEdit?.mode === "move" ? "move" : "crosshair" } : undefined}
         onPointerDown={beginEdit} onPointerMove={e => updateEdit(e)} onPointerUp={e => updateEdit(e, true)}
         onPointerCancel={e => { if (gesture.current?.id === e.pointerId) cancelEdit(); }}
         onLostPointerCapture={e => { if (gesture.current?.id === e.pointerId) cancelEdit(); }}
         onWheel={onWheel} onMouseDown={onMouseDown} onMouseMove={onMouseMove}
         onMouseUp={() => (drag.current = null)} onMouseLeave={() => (drag.current = null)}
         onDoubleClick={finishPolygon}>
      <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden>
        <filter id="km-gamma">
          <feComponentTransfer>
            {(["R", "G", "B"] as const).map((c) => {
              const Fn = `feFunc${c}` as "feFuncR";
              return <Fn key={c} type="gamma" amplitude={1} exponent={compare ? 1 : 1 / color.gamma} offset={0} />;
            })}
          </feComponentTransfer>
        </filter>
      </svg>
      <div className="content" style={{
        width: w * view.scale, height: h * view.scale, transform: `translate(${view.x}px, ${view.y}px)`,
        visibility: natural ? "visible" : "hidden",
      }}>
        {isVideo ? (
          <video key={detail.id} ref={videoRef} src={mediaUrl(detail.id, "video", props.mediaSession)} preload="auto" muted
                 onPause={() => {
                   const video = videoRef.current;
                   if (video && frameTimes.length) onFrameRef.current(frameAt(video.currentTime));
                   props.onPositionCommit?.();
                 }}
                 crossOrigin="anonymous"
                 style={{ filter }} playsInline
                 onLoadedMetadata={(e) => {
                   const v = e.currentTarget;
                   if (props.playbackRate) v.playbackRate = props.playbackRate;
                   setNatural({ w: v.videoWidth, h: v.videoHeight });
                 }}
                 onPlay={(e) => {
                   if (props.playbackRate) e.currentTarget.playbackRate = props.playbackRate;
                 }} />
        ) : (
          <img key={detail.id} ref={imgRef} src={mediaUrl(detail.id, "preview", props.mediaSession)} alt={detail.values.File} draggable={false}
               crossOrigin="anonymous"
               style={{ filter }}
               onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
        )}
        {natural && (
          <svg className="overlay" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
            {props.showGuides && props.guides.map((g) => <GuideShape key={g.id} guide={preview?.id === g.id ? preview : g} w={w} h={h} lw={lineWidth} />)}
            {props.drawing && (draft.length > 0 || hover) && (
              <GuideShape guide={{ id: "draft", shape: props.drawing, name: "", color: "#FFFFFF", width: 1,
                                   points: hover ? [...draft, hover] : draft }} w={w} h={h} lw={lineWidth} dashed />
            )}
            {boxes.map((d, i) => {
              const [x, y, bw, bh] = d.bbox;
              const stroke = ANNOTATION_COLORS[Number(d.category) % ANNOTATION_COLORS.length] ?? "#E69F00";
              const label = `${props.categoryLabel(d)} ${Math.round(d.conf * 100)}%`;
              const fs = 14 / view.scale;
              return (
                <g key={d.id ?? i}>
                  <rect x={x * w} y={y * h} width={bw * w} height={bh * h} fill="none" stroke="#000" strokeWidth={lineWidth * 2} />
                  <rect x={x * w} y={y * h} width={bw * w} height={bh * h} fill="none" stroke={stroke} strokeWidth={lineWidth} />
                  <rect x={x * w} y={y * h - fs * 1.4} width={label.length * fs * 0.62 + fs * 0.6} height={fs * 1.4} fill="#000" rx={fs * 0.25} />
                  <text x={x * w + fs * 0.3} y={y * h - fs * 0.35} fill="#fff" fontSize={fs} fontWeight={700}>{label}</text>
                </g>
              );
            })}
            {selected && props.guideEdit && <GuideHandles guide={preview ?? selected} mode={props.guideEdit.mode}
                                                            w={w} h={h} scale={view.scale} />}
          </svg>
        )}
      </div>
      {compare && <div className="compare-tag">{t("viewer.original")}</div>}
      {props.drawing && (
        <div className="hint">
          {props.drawing === "polygon" ? t("guide.polygonHint") : t("guide.drawing", { shape: t(`guide.${props.drawing}`) })}
        </div>
      )}
    </div>
  );
});

function GuideHandles({ guide, mode, w, h, scale }: { guide: Guide; mode: GuideMode; w: number; h: number; scale: number }) {
  const points = guidePixels(guide, { w, h });
  if (!points.length) return null;
  const center = guideCenter(guide, points);
  const radius = 7 / scale;
  if (mode === "vertex") {
    return <g>{points.map(([x, y], index) => <g key={index}>
      <circle cx={x} cy={y} r={radius} fill="#fff" stroke="#111" strokeWidth={2 / scale} />
      <circle data-guide-vertex={index} cx={x} cy={y} r={12 / scale} fill="transparent" pointerEvents="all" />
    </g>)}</g>;
  }
  // Keep the rotation grip away from the pivot even for tiny or degenerate shapes.
  const far = points.reduce((a, b) => Math.hypot(b[0] - center[0], b[1] - center[1]) >
    Math.hypot(a[0] - center[0], a[1] - center[1]) ? b : a);
  const handle = mode === "move" ? center : Math.hypot(far[0] - center[0], far[1] - center[1]) >= 2 * radius ? far
    : [center[0] + (center[0] < w / 2 ? 1 : -1) * 3 * radius, center[1]];
  return <g data-guide-handle={mode} transform={`translate(${handle[0]} ${handle[1]}) scale(${1 / scale})`} pointerEvents="all">
    <circle r="11" fill="#fff" stroke="#111" strokeWidth="2" />
    <path d={mode === "move" ? "M-7 0H7 M0 -7V7 M-5 -2L-7 0L-5 2 M5 -2L7 0L5 2 M-2 -5L0 -7L2 -5 M-2 5L0 7L2 5"
                           : "M5 -2A5.5 5.5 0 1 0 5 3 M5 -6V-1H0"} fill="none" stroke="#111" strokeWidth="1.6" strokeLinejoin="round" />
  </g>;
}

export function GuideShape({ guide, w, h, lw, dashed }: { guide: Guide; w: number; h: number; lw: number; dashed?: boolean }) {
  const pts = guidePixels(guide, { w, h });
  const width = (guide.width || 1) * lw;
  const dash = dashed ? `${6 * lw} ${4 * lw}` : undefined;
  const common = { fill: "none", strokeLinejoin: "round" as const, strokeDasharray: dash };
  let shape: JSX.Element | null = null;
  const draw = (el: (stroke: string, sw: number, fill?: string) => JSX.Element) => (
    <>
      {el("#000", width + 2 * lw)}
      {el(guide.color || "#FFFFFF", width, "rgba(255,255,255,0.15)")}
    </>
  );
  if (guide.shape === "line" && pts.length >= 2) {
    shape = draw((s, sw) => <line x1={pts[0][0]} y1={pts[0][1]} x2={pts[1][0]} y2={pts[1][1]} stroke={s} strokeWidth={sw} strokeDasharray={dash} />);
  } else if (guide.shape === "circle" && pts.length >= 2) {
    const r = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
    shape = draw((s, sw, fill) => <circle cx={pts[0][0]} cy={pts[0][1]} r={r} {...common} fill={fill ?? "none"} stroke={s} strokeWidth={sw} />);
  } else if (pts.length >= 2) {
    const d = pts.map((p) => p.join(",")).join(" ");
    shape = draw((s, sw, fill) => <polygon points={d} {...common} fill={fill ?? "none"} stroke={s} strokeWidth={sw} />);
  }
  if (!shape) return null;
  return (
    <g>
      {shape}
      {pts.map((p, i) => <circle key={i} cx={p[0]} cy={p[1]} r={3 * lw} fill={guide.color || "#fff"} stroke="#000" strokeWidth={lw} />)}
    </g>
  );
}

/** A bar on the timeline: an event's part inside this video. `end` null means it is still open. */
export interface Segment { key: number; start: number; end: number | null; label: string; carriedIn: boolean; carriedOut: boolean }

const Icon = ({ d }: { d: string }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>
);

export const ICONS = {
  prevFile: "M3 5h2v14H3zM13 5v14l-8-7zM22 5v14l-8-7z",
  back: "M5 5h2.5v14H5zM19 5v14l-10-7z",
  play: "M7 5v14l12-7z",
  pause: "M6 5h4.5v14H6zM13.5 5H18v14h-4.5z",
  stop: "M6 6h12v12H6z",
  forward: "M16.5 5H19v14h-2.5zM5 5v14l10-7z",
  nextFile: "M19 5h2v14h-2zM2 5v14l8-7zM11 5v14l8-7z",
};

const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

/**
 * The transport under the viewer (design: 再生バー). For a video it shows the event track and the frame
 * controls; for an image only the file navigation and the S/E buttons. `message` replaces the track
 * while a video is being prepared or cannot be analysed.
 */
export function Transport({
  video, message, fileNavigation, eventButtons,
}: {
  video?: {
    frame: number; total: number; frameTimes: number[]; segments: Segment[]; exact: boolean;
    onSeek: (frame: number) => void; selected: number | null; onSelect: (key: number) => void;
    playbackRate: number; onPlaybackRateChange: (rate: number) => void;
    isPlaying: boolean; onTogglePlay: () => void; onStep: (delta: number) => void; onStop: () => void;
  };
  message?: string;
  fileNavigation: React.ReactNode;
  eventButtons: React.ReactNode;
}) {
  const { t } = useI18n();
  const trackRef = useRef<HTMLDivElement>(null);
  const v = video;
  const total = v?.total ?? 0;
  const pct = (f: number) => (total > 1 ? (f / (total - 1)) * 100 : 0);
  const seekFrom = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || !v) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    v.onSeek(Math.round(ratio * (total - 1)));
  };
  // Events that overlap in time (several animals) go on separate lanes so their bars do not cover each other.
  const LANE = 26;
  const laneEnds: number[] = [];
  const placed = v ? [...v.segments].sort((x, y) => x.start - y.start).map((s) => {
    const end = s.end ?? v.frame;
    const a = Math.min(s.start, end), b = Math.max(s.start, end);
    let lane = laneEnds.findIndex((e) => e < a);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = b;
    return { s, a, b, lane };
  }) : [];
  const height = Math.max(58, laneEnds.length * LANE + 8);
  const seconds = v ? v.frameTimes[v.frame] ?? 0 : 0;
  return (
    <div className="tp" aria-label={t("video.transport")}>
      {v && (
        <div className="track" ref={trackRef} style={{ height }} data-testid="track"
             onMouseDown={(e) => {
               if ((e.target as HTMLElement).closest(".sg")) return;
               seekFrom(e.clientX);
               const move = (ev: MouseEvent) => seekFrom(ev.clientX);
               const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
               window.addEventListener("mousemove", move);
               window.addEventListener("mouseup", up);
             }}>
          {placed.map(({ s, a, b, lane }) => (
            <button key={s.key} type="button" className={`sg${s.end === null ? " pend" : ""}`}
                    aria-pressed={v.selected === s.key} title={s.label}
                    style={{ left: `${pct(a)}%`, width: `${Math.max(0.5, pct(b) - pct(a))}%`, top: 4 + lane * LANE }}
                    onClick={() => v.onSelect(s.key)}>
              {s.carriedIn ? "◀ " : ""}{s.label}{s.carriedOut ? " ▶" : ""}
            </button>
          ))}
          <div className="head" style={{ left: `${pct(v.frame)}%` }} />
        </div>
      )}
      {message && <div className="msg" role="status">{message}</div>}
      <div className="ctl">
        <div className="g">
          {fileNavigation}
          {v && <>
            <button type="button" className="pb2" onClick={() => v.onStep(-1)}
                    aria-label={t("video.back1")} title={`${t("video.back1")} (,)`}><Icon d={ICONS.back} /></button>
            <button type="button" className="pb2" onClick={v.onTogglePlay}
                    aria-label={v.isPlaying ? t("video.pause") : t("video.play")} title="Space">
              <Icon d={v.isPlaying ? ICONS.pause : ICONS.play} />
            </button>
            <button type="button" className="pb2" onClick={v.onStop}
                    aria-label={t("video.stop")} title={t("video.stop")}><Icon d={ICONS.stop} /></button>
            <button type="button" className="pb2" onClick={() => v.onStep(1)}
                    aria-label={t("video.fwd1")} title={`${t("video.fwd1")} (.)`}><Icon d={ICONS.forward} /></button>
          </>}
        </div>
        {v && (
          <>
            <div className="tcs">
              <span data-testid="timecode">{formatTimecode(seconds)}{!v.exact && <span title={t("video.approx")}> ≈</span>}</span>
              <span className="fr" data-testid="frame">{t("video.frame", { frame: v.frame, total: Math.max(0, total - 1) })}</span>
            </div>
            <select value={v.playbackRate} onChange={(e) => v.onPlaybackRateChange(Number(e.target.value))}
                    aria-label={t("video.speed")} title={`${t("video.speed")} ([ ])`}>
              {RATES.map((r) => <option key={r} value={r}>{r}×</option>)}
            </select>
          </>
        )}
        <div className="evb">{eventButtons}</div>
      </div>
    </div>
  );
}

export function formatTimecode(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000);
  const pad = (n: number, l = 2) => String(n).padStart(l, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`;
}
