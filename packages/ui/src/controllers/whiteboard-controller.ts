// Infinite Real-Time Collaborative P2P Whiteboard Controller
// Open to EVERY participant in the room by default — zero Owner permission required!
// Features: Infinite pan & zoom canvas, Pen, Highlighter, Arrow, Line, Rect, Ellipse, Text,
// Object Eraser, Laser Pointer, Game Map / Background Image drop/upload, Live Multiplayer Cursors,
// Per-User Undo, Clear, PNG Export, and chunked P2P late-join snapshot sync.

import {
  CollaborativeWhiteboardEngine,
  MAX_WB_BG_IMAGE_CHARS,
  MAX_WB_POINTS_PER_STROKE,
  MAX_WB_TEXT_LENGTH,
  RTCMesh,
  WHITEBOARD_COLORS,
  escapeHtml,
  sanitizeWhiteboardBackground,
  sanitizeWhiteboardColor,
  sanitizeWhiteboardElement,
  type WhiteboardBackgroundImage,
  type WhiteboardElement,
  type WhiteboardShapeElement,
  type WhiteboardStrokeElement,
  type WhiteboardTextElement,
  type WhiteboardTool,
} from '@ridisc/core';
import type { AppElements, AppState, ToastFn } from './app-dom-state.js';
import { sanitizeSafeName } from './storage-device.js';

const MAX_WB_SYNC_CHUNKS = 512;
const CURSOR_THROTTLE_MS = 14; // ~72Hz zero-HoL live cursors
const STROKE_BATCH_MS = 12; // ~83Hz live stroke delta streaming
const STROKE_TRAILING_FLUSH_MS = 16; // flush mid-stroke pause immediately
const LIVE_SHAPE_THROTTLE_MS = 14; // ~72Hz live shape drag preview
const LASER_BROADCAST_MS = 12; // ~83Hz zero-HoL laser streaming
const LASER_TTL_MS = 1_450;
const REMOTE_CURSOR_TTL_MS = 3_200;
const REMOTE_PREVIEW_TTL_MS = 2_400;

interface RemoteCursor {
  peerId: string;
  name: string;
  color: string;
  wx: number;
  wy: number;
  targetWx: number;
  targetWy: number;
  tool: WhiteboardTool;
  drawing: boolean;
  updatedAt: number;
}

interface RemoteLiveShape {
  shape: WhiteboardShapeElement;
  updatedAt: number;
}

interface RemoteLiveText {
  wx: number;
  wy: number;
  text: string;
  color: string;
  fontSize: number;
  name: string;
  updatedAt: number;
}

interface LaserTrail {
  peerId: string;
  color: string;
  points: Array<{ x: number; y: number; ts: number }>;
}

interface PendingJsonChunk {
  total: number;
  received: number;
  parts: Array<string | undefined>;
  createdAt: number;
}

export interface WhiteboardControllerDeps {
  state: AppState;
  els: AppElements;
  toast: ToastFn;
  isDestroyed: () => boolean;
  getRtc: () => RTCMesh | null;
  onStageVisibilityChanged?: () => void;
}

function makeWbId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 14)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
  return `${prefix}_${rand}`;
}

export function createWhiteboardController(deps: WhiteboardControllerDeps) {
  const { state, els, toast, isDestroyed, getRtc } = deps;

  const engine = new CollaborativeWhiteboardEngine();
  const remoteCursors = new Map<string, RemoteCursor>();
  const remoteLiveShapes = new Map<string, RemoteLiveShape>();
  const remoteLiveTexts = new Map<string, RemoteLiveText>();
  const laserTrails = new Map<string, LaserTrail>();
  const incomingChunks = new Map<string, PendingJsonChunk>();
  const lastSnapshotSentAt = new Map<string, number>();
  const activeTouchPoints = new Map<number, { x: number; y: number }>();
  let lastPinchDist = 0;
  let lastPinchCenterX = 0;
  let lastPinchCenterY = 0;
  const strokeRequests = new Map<string, { id: string; ts: number }>();

  let cachedCtx: CanvasRenderingContext2D | null = null;
  let lastRenderPerf = 0;
  let cachedCanvasRect: { left: number; top: number; width: number; height: number } | null = null;
  let dotPatternCache: {
    key: string;
    tile: HTMLCanvasElement;
    pattern: CanvasPattern;
    majorPx: number;
  } | null = null;
  let remoteCursorExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  const elementBoundsCache = new WeakMap<
    WhiteboardElement,
    { len: number; minX: number; maxX: number; minY: number; maxY: number }
  >();

  let panelOpen = false;
  let roomRevision = 0;
  let mapLoadRevision = 0;
  let hasUnreadActivity = false;
  let activeTool: WhiteboardTool = 'pen';
  let activeColor = WHITEBOARD_COLORS[0]!;
  let activeWidth = 3.5;

  // Infinite camera state (world coordinates at canvas center + zoom factor)
  let camX = 0;
  let camY = 0;
  let zoom = 1;
  let spacePanHeld = false;

  // Background image HTMLImageElement cache
  let bgImgEl: HTMLImageElement | null = null;
  let bgImgId: string | null = null;

  // Active pointer interaction
  let pointerMode: 'none' | 'pan' | 'stroke' | 'shape' | 'eraser' | 'laser' = 'none';
  let activePointerId: number | null = null;
  let panLastSx = 0;
  let panLastSy = 0;
  let activeStroke: WhiteboardStrokeElement | null = null;
  let pendingStrokePoints: number[] = [];
  let lastStrokeFlushAt = 0;
  let strokeTrailingTimer: ReturnType<typeof setTimeout> | null = null;
  let activeShape: WhiteboardShapeElement | null = null;
  let lastShapeBroadcastAt = 0;
  let lastCursorBroadcastAt = 0;
  let lastLaserBroadcastAt = 0;
  let pendingTextWorld: { wx: number; wy: number } | null = null;
  let hoverSx = 0;
  let hoverSy = 0;
  let isHoveringCanvas = false;

  let rafId = 0;
  let dirty = true;
  let resizeObserver: ResizeObserver | null = null;
  const cleanups: Array<() => void> = [];

  function isOpen(): boolean {
    return panelOpen;
  }

  function refreshCanvasRect(): { left: number; top: number; width: number; height: number } {
    const canvas = els.wbCanvas;
    if (typeof canvas.getBoundingClientRect === 'function') {
      const r = canvas.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        cachedCanvasRect = { left: r.left, top: r.top, width: r.width, height: r.height };
        return cachedCanvasRect;
      }
    }
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    cachedCanvasRect = { left: 0, top: 0, width: w, height: h };
    return cachedCanvasRect;
  }

  function getCanvasLogicalSize(): { w: number; h: number } {
    if (cachedCanvasRect && cachedCanvasRect.width > 0 && cachedCanvasRect.height > 0) {
      return { w: cachedCanvasRect.width, h: cachedCanvasRect.height };
    }
    return { w: els.wbCanvas.clientWidth || 1, h: els.wbCanvas.clientHeight || 1 };
  }

  function disposeDotPatternCache(): void {
    if (dotPatternCache) {
      dotPatternCache.tile.width = 0;
      dotPatternCache.tile.height = 0;
      dotPatternCache = null;
    }
  }

  function clearRemoteCursorExpiryTimer(): void {
    if (remoteCursorExpiryTimer) {
      clearTimeout(remoteCursorExpiryTimer);
      remoteCursorExpiryTimer = null;
    }
  }

  function screenToWorld(sx: number, sy: number): { wx: number; wy: number } {
    const { w, h } = getCanvasLogicalSize();
    return {
      wx: (sx - w / 2) / zoom + camX,
      wy: (sy - h / 2) / zoom + camY,
    };
  }

  function worldToScreen(wx: number, wy: number): { sx: number; sy: number } {
    const { w, h } = getCanvasLogicalSize();
    return {
      sx: (wx - camX) * zoom + w / 2,
      sy: (wy - camY) * zoom + h / 2,
    };
  }

  function syncBackgroundImgElement(): void {
    const bg = engine.getBackground();
    if (!bg) {
      bgImgEl = null;
      bgImgId = null;
      els.btnWbRemoveBg.classList.add('hidden');
      return;
    }
    els.btnWbRemoveBg.classList.remove('hidden');
    if (bgImgId === bg.id && bgImgEl) return;
    bgImgId = bg.id;
    bgImgEl = null;
    const revision = roomRevision;
    const img = new Image();
    img.onload = () => {
      if (revision === roomRevision && bgImgId === bg.id && !isDestroyed()) {
        bgImgEl = img;
        requestDraw();
      }
    };
    img.src = bg.dataUrl;
  }

  function requestDraw(): void {
    dirty = true;
    if (!panelOpen || rafId || isDestroyed()) return;
    rafId = requestAnimationFrame(renderFrame);
  }

  function resizeCanvas(): void {
    const canvas = els.wbCanvas;
    const parent = canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    cachedCanvasRect = { left: rect.left, top: rect.top, width: w, height: h };
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }
    requestDraw();
  }

  function isElementInViewport(
    el: WhiteboardElement,
    viewMinX: number,
    viewMaxX: number,
    viewMinY: number,
    viewMaxY: number
  ): boolean {
    if ('points' in el) {
      const pts = el.points;
      if (pts.length < 2) return false;
      let bounds = elementBoundsCache.get(el);
      if (!bounds || bounds.len !== pts.length) {
        let minX = pts[0]!;
        let maxX = minX;
        let minY = pts[1]!;
        let maxY = minY;
        for (let i = 2; i + 1 < pts.length; i += 2) {
          const x = pts[i]!;
          const y = pts[i + 1]!;
          if (x < minX) minX = x;
          else if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          else if (y > maxY) maxY = y;
        }
        const pad = el.kind === 'highlighter' ? el.width * 2 : el.width;
        bounds = { len: pts.length, minX: minX - pad, maxX: maxX + pad, minY: minY - pad, maxY: maxY + pad };
        elementBoundsCache.set(el, bounds);
      }
      return !(bounds.maxX < viewMinX || bounds.minX > viewMaxX || bounds.maxY < viewMinY || bounds.minY > viewMaxY);
    }
    if (el.kind === 'text') {
      const approxW = Math.max(120, el.text.length * el.fontSize * 0.7);
      const approxH = (el.text.split('\n').length + 1) * el.fontSize * 1.4;
      return !(el.x + approxW < viewMinX || el.x > viewMaxX || el.y + approxH < viewMinY || el.y - el.fontSize * 1.5 > viewMaxY);
    }
    if (!('x1' in el)) return true;
    const pad = Math.max(16, el.width * 4.5);
    const minX = Math.min(el.x1, el.x2) - pad;
    const maxX = Math.max(el.x1, el.x2) + pad;
    const minY = Math.min(el.y1, el.y2) - pad;
    const maxY = Math.max(el.y1, el.y2) + pad;
    return !(maxX < viewMinX || minX > viewMaxX || maxY < viewMinY || minY > viewMaxY);
  }

  function drawDotGrid(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    dpr: number,
    isLightTheme: boolean
  ): void {
    let gridStep = 32;
    while (gridStep * zoom < 18) gridStep *= 2;
    while (gridStep * zoom > 96) gridStep /= 2;
    const majorStep = gridStep * 4;
    const majorPx = majorStep * zoom;
    const minorRadius = Math.max(0.85, Math.min(1.15, 0.95 * Math.sqrt(zoom)));
    const majorRadius = minorRadius + 0.55;
    const minorColor = isLightTheme ? 'rgba(15, 23, 42, 0.12)' : 'rgba(255, 255, 255, 0.075)';
    const majorColor = isLightTheme ? 'rgba(15, 23, 42, 0.22)' : 'rgba(255, 255, 255, 0.16)';

    // Fast cached CanvasPattern tile (pixel-identical two-tier dot grid in 1 draw call instead of ~2,500 arcs/frame!)
    if (
      typeof document !== 'undefined' &&
      typeof ctx.createPattern === 'function' &&
      typeof DOMMatrix !== 'undefined' &&
      majorPx >= 32 &&
      majorPx <= 512
    ) {
      const tileLogical = Math.max(32, Math.round(majorPx));
      const tileW = Math.max(32, Math.round(tileLogical * dpr));
      const key = `${isLightTheme ? 1 : 0}:${tileLogical}:${dpr.toFixed(2)}`;
      if (!dotPatternCache || dotPatternCache.key !== key) {
        disposeDotPatternCache();
        const tile = document.createElement('canvas');
        tile.width = tileW;
        tile.height = tileW;
        const tctx = tile.getContext('2d');
        if (tctx) {
          const scale = tileW / tileLogical;
          tctx.setTransform(scale, 0, 0, scale, 0, 0);
          const subStep = tileLogical / 4;
          tctx.beginPath();
          for (let ix = 0; ix < 4; ix += 1) {
            for (let iy = 0; iy < 4; iy += 1) {
              if (ix === 0 && iy === 0) continue;
              const cx = ix * subStep;
              const cy = iy * subStep;
              tctx.moveTo(cx + minorRadius, cy);
              tctx.arc(cx, cy, minorRadius, 0, Math.PI * 2);
            }
          }
          tctx.fillStyle = minorColor;
          tctx.fill();

          tctx.beginPath();
          // Draw major dot cleanly wrapped across all 4 corners so zero clipping at tile boundary
          for (const ox of [0, tileLogical]) {
            for (const oy of [0, tileLogical]) {
              tctx.moveTo(ox + majorRadius, oy);
              tctx.arc(ox, oy, majorRadius, 0, Math.PI * 2);
            }
          }
          tctx.fillStyle = majorColor;
          tctx.fill();

          const pattern = ctx.createPattern(tile, 'repeat');
          if (pattern) {
            dotPatternCache = { key, tile, pattern, majorPx: tileLogical };
          } else {
            tile.width = 0;
            tile.height = 0;
          }
        }
      }

      if (dotPatternCache && dotPatternCache.key === key) {
        const originSx = -camX * zoom + w / 2;
        const originSy = -camY * zoom + h / 2;
        const scaleBack = dotPatternCache.majorPx / dotPatternCache.tile.width;
        const ratio = majorPx / dotPatternCache.majorPx;
        dotPatternCache.pattern.setTransform(
          new DOMMatrix().translate(originSx, originSy).scale(scaleBack * ratio, scaleBack * ratio)
        );
        ctx.fillStyle = dotPatternCache.pattern;
        ctx.fillRect(0, 0, w, h);
        return;
      }
    }

    // Fallback direct vector loop (environments without DOMMatrix/createPattern)
    const topLeft = screenToWorld(0, 0);
    const botRight = screenToWorld(w, h);
    const startX = Math.floor(topLeft.wx / gridStep) * gridStep;
    const startY = Math.floor(topLeft.wy / gridStep) * gridStep;

    ctx.beginPath();
    for (let gx = startX; gx <= botRight.wx; gx += gridStep) {
      const isMajorX = Math.abs(gx % majorStep) < 0.001;
      const sx = (gx - camX) * zoom + w / 2;
      for (let gy = startY; gy <= botRight.wy; gy += gridStep) {
        if (isMajorX && Math.abs(gy % majorStep) < 0.001) continue;
        const sy = (gy - camY) * zoom + h / 2;
        ctx.moveTo(sx + minorRadius, sy);
        ctx.arc(sx, sy, minorRadius, 0, Math.PI * 2);
      }
    }
    ctx.fillStyle = minorColor;
    ctx.fill();

    ctx.beginPath();
    const majorStartX = Math.floor(topLeft.wx / majorStep) * majorStep;
    const majorStartY = Math.floor(topLeft.wy / majorStep) * majorStep;
    for (let gx = majorStartX; gx <= botRight.wx; gx += majorStep) {
      const sx = (gx - camX) * zoom + w / 2;
      for (let gy = majorStartY; gy <= botRight.wy; gy += majorStep) {
        const sy = (gy - camY) * zoom + h / 2;
        ctx.moveTo(sx + majorRadius, sy);
        ctx.arc(sx, sy, majorRadius, 0, Math.PI * 2);
      }
    }
    ctx.fillStyle = majorColor;
    ctx.fill();
  }

  // ---------------------------------------------------------------------------
  // Canvas 2D Renderer (Infinite Dot Grid + Map + Elements + Laser + Cursors)
  // ---------------------------------------------------------------------------

  function resolveRenderColor(hex: string, isLightTheme: boolean): string {
    if (isLightTheme && (hex.toLowerCase() === '#f8fafc' || hex.toLowerCase() === '#ffffff')) {
      return '#0f172a';
    }
    return hex;
  }

  function drawElement(ctx: CanvasRenderingContext2D, el: WhiteboardElement, isLightTheme = false): void {
    const drawColor = resolveRenderColor(el.color, isLightTheme);
    ctx.save();
    ctx.strokeStyle = drawColor;
    ctx.fillStyle = drawColor;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (el.kind === 'pen' || el.kind === 'highlighter') {
      const pts = el.points;
      if (pts.length < 2) {
        ctx.restore();
        return;
      }
      ctx.globalAlpha = el.kind === 'highlighter' ? 0.34 : 1;
      ctx.lineWidth = el.kind === 'highlighter' ? el.width * 3.4 : el.width;
      ctx.beginPath();
      ctx.moveTo(pts[0]!, pts[1]!);
      if (pts.length === 2) {
        ctx.lineTo(pts[0]! + 0.1, pts[1]! + 0.1);
      } else {
        for (let i = 2; i + 3 < pts.length; i += 2) {
          const midX = (pts[i]! + pts[i + 2]!) * 0.5;
          const midY = (pts[i + 1]! + pts[i + 3]!) * 0.5;
          ctx.quadraticCurveTo(pts[i]!, pts[i + 1]!, midX, midY);
        }
        ctx.lineTo(pts[pts.length - 2]!, pts[pts.length - 1]!);
      }
      ctx.stroke();
    } else if (el.kind === 'line') {
      ctx.lineWidth = el.width;
      ctx.beginPath();
      ctx.moveTo(el.x1, el.y1);
      ctx.lineTo(el.x2, el.y2);
      ctx.stroke();
    } else if (el.kind === 'arrow') {
      ctx.lineWidth = el.width;
      const dx = el.x2 - el.x1;
      const dy = el.y2 - el.y1;
      const angle = Math.atan2(dy, dx);
      const headLen = Math.max(12, el.width * 4.2);
      ctx.beginPath();
      ctx.moveTo(el.x1, el.y1);
      ctx.lineTo(el.x2, el.y2);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(el.x2, el.y2);
      ctx.lineTo(
        el.x2 - headLen * Math.cos(angle - Math.PI / 6),
        el.y2 - headLen * Math.sin(angle - Math.PI / 6)
      );
      ctx.lineTo(
        el.x2 - headLen * Math.cos(angle + Math.PI / 6),
        el.y2 - headLen * Math.sin(angle + Math.PI / 6)
      );
      ctx.closePath();
      ctx.fill();
    } else if (el.kind === 'rect') {
      ctx.lineWidth = el.width;
      const x = Math.min(el.x1, el.x2);
      const y = Math.min(el.y1, el.y2);
      const w = Math.abs(el.x2 - el.x1);
      const h = Math.abs(el.y2 - el.y1);
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.stroke();
    } else if (el.kind === 'ellipse') {
      ctx.lineWidth = el.width;
      const cx = (el.x1 + el.x2) / 2;
      const cy = (el.y1 + el.y2) / 2;
      const rx = Math.max(1, Math.abs(el.x2 - el.x1) / 2);
      const ry = Math.max(1, Math.abs(el.y2 - el.y1) / 2);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (el.kind === 'text') {
      ctx.font = `600 ${el.fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif`;
      ctx.textBaseline = 'alphabetic';
      const lines = el.text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        ctx.fillText(lines[i]!, el.x, el.y + i * el.fontSize * 1.28);
      }
    }

    ctx.restore();
  }

  function getCanvasContext(): CanvasRenderingContext2D | null {
    if (cachedCtx && cachedCtx.canvas === els.wbCanvas) return cachedCtx;
    try {
      cachedCtx =
        (els.wbCanvas.getContext('2d', { desynchronized: true } as CanvasRenderingContext2DSettings) as CanvasRenderingContext2D | null) ??
        els.wbCanvas.getContext('2d');
    } catch {
      cachedCtx = els.wbCanvas.getContext('2d');
    }
    return cachedCtx;
  }

  function renderFrame(): void {
    rafId = 0;
    if (!panelOpen || isDestroyed()) return;

    const canvas = els.wbCanvas;
    const ctx = getCanvasContext();
    if (!ctx) return;

    const nowPerf = performance.now();
    const dtMs = lastRenderPerf > 0 ? Math.min(64, Math.max(1, nowPerf - lastRenderPerf)) : 16;
    lastRenderPerf = nowPerf;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const { w, h } = getCanvasLogicalSize();
    const targetW = Math.floor(w * dpr);
    const targetH = Math.floor(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const now = Date.now();

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const isLightTheme =
      typeof document !== 'undefined' && document.documentElement.dataset.themeTone === 'light';
    drawDotGrid(ctx, w, h, dpr, isLightTheme);

    // World-space transform
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-camX, -camY);

    // Visible world bounds for frustum culling
    const padWorld = 64 / zoom;
    const viewMinX = camX - w / (2 * zoom) - padWorld;
    const viewMaxX = camX + w / (2 * zoom) + padWorld;
    const viewMinY = camY - h / (2 * zoom) - padWorld;
    const viewMaxY = camY + h / (2 * zoom) + padWorld;

    // Optional shared game map / diagram background centered at world origin (0,0)
    const bg = engine.getBackground();
    if (bg && bgImgEl) {
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 24 / zoom;
      ctx.drawImage(bgImgEl, -bg.width / 2, -bg.height / 2, bg.width, bg.height);
      ctx.restore();
    }

    // All committed elements (frustum-culled to visible viewport!)
    const elements = engine.getElements();
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i]!;
      if (isElementInViewport(el, viewMinX, viewMaxX, viewMinY, viewMaxY)) {
        drawElement(ctx, el, isLightTheme);
      }
    }

    // Live in-progress shape preview (local + all remote peers in real time!)
    let hasRemoteLivePreviews = false;
    for (const [pid, live] of remoteLiveShapes) {
      if (now - live.updatedAt > REMOTE_PREVIEW_TTL_MS) {
        remoteLiveShapes.delete(pid);
        continue;
      }
      hasRemoteLivePreviews = true;
      ctx.save();
      ctx.globalAlpha = 0.84;
      drawElement(ctx, live.shape, isLightTheme);
      ctx.restore();
    }
    if (activeShape) {
      drawElement(ctx, activeShape, isLightTheme);
    }

    // Live in-progress remote inline text typing previews (letter-by-letter!)
    for (const [pid, lt] of remoteLiveTexts) {
      if (now - lt.updatedAt > REMOTE_PREVIEW_TTL_MS) {
        remoteLiveTexts.delete(pid);
        continue;
      }
      hasRemoteLivePreviews = true;
      ctx.save();
      ctx.font = `600 ${lt.fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif`;
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = resolveRenderColor(lt.color, isLightTheme);
      ctx.globalAlpha = 0.88;
      ctx.fillText(lt.text, lt.wx, lt.wy);
      const tw = ctx.measureText(lt.text).width;
      if (Math.floor(now / 450) % 2 === 0) {
        ctx.fillRect(lt.wx + tw + 2, lt.wy - lt.fontSize * 0.88, Math.max(1.5, 2 / zoom), lt.fontSize * 1.05);
      }
      ctx.restore();
    }

    // Fading optical dual-layer laser trails (outer glow + crisp white core filament)
    let hasActiveLaser = false;
    for (const [pid, trail] of laserTrails) {
      trail.points = trail.points.filter((p) => now - p.ts <= LASER_TTL_MS);
      if (trail.points.length === 0) {
        laserTrails.delete(pid);
        continue;
      }
      hasActiveLaser = true;
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (let i = 1; i < trail.points.length; i += 1) {
        const p0 = trail.points[i - 1]!;
        const p1 = trail.points[i]!;
        const age = (now - p1.ts) / LASER_TTL_MS;
        const alpha = Math.pow(Math.max(0, 1 - age), 1.35);
        // Outer luminous halo
        ctx.strokeStyle = trail.color;
        ctx.globalAlpha = alpha * 0.34;
        ctx.lineWidth = (12 / zoom) * alpha + 2.5 / zoom;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
        // Crisp inner core
        ctx.strokeStyle = '#ffffff';
        ctx.globalAlpha = alpha * 0.92;
        ctx.lineWidth = (3.4 / zoom) * alpha + 0.9 / zoom;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
      }
      const head = trail.points[trail.points.length - 1]!;
      const headAlpha = Math.max(0, 1 - (now - head.ts) / LASER_TTL_MS);
      ctx.globalAlpha = headAlpha;
      ctx.fillStyle = '#ffffff';
      ctx.shadowColor = trail.color;
      ctx.shadowBlur = 16;
      ctx.beginPath();
      ctx.arc(head.x, head.y, 4.2 / zoom, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();

    // Subtle local tactile brush / eraser / laser hover preview ring (Figma / Freeform craft)
    const effectiveTool = spacePanHeld ? 'pan' : activeTool;
    if (
      isHoveringCanvas &&
      pointerMode !== 'pan' &&
      !pendingTextWorld &&
      (effectiveTool === 'pen' ||
        effectiveTool === 'highlighter' ||
        effectiveTool === 'eraser' ||
        effectiveTool === 'laser')
    ) {
      ctx.save();
      if (effectiveTool === 'eraser') {
        ctx.beginPath();
        ctx.arc(hoverSx, hoverSy, 14, 0, Math.PI * 2);
        ctx.fillStyle = isLightTheme ? 'rgba(15, 23, 42, 0.06)' : 'rgba(255, 255, 255, 0.08)';
        ctx.fill();
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = isLightTheme ? 'rgba(15, 23, 42, 0.45)' : 'rgba(255, 255, 255, 0.55)';
        ctx.stroke();
      } else if (effectiveTool === 'laser') {
        ctx.beginPath();
        ctx.arc(hoverSx, hoverSy, 6, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.6)';
        ctx.lineWidth = 1.25;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(hoverSx, hoverSy, 2.2, 0, Math.PI * 2);
        ctx.fillStyle = '#ef4444';
        ctx.fill();
      } else {
        const inkColor = resolveRenderColor(activeColor, isLightTheme);
        const rawDiameter = activeWidth * (effectiveTool === 'highlighter' ? 3.4 : 1) * zoom;
        const radius = Math.max(3, Math.min(48, rawDiameter / 2));
        ctx.beginPath();
        ctx.arc(hoverSx, hoverSy, radius, 0, Math.PI * 2);
        ctx.fillStyle = inkColor;
        ctx.globalAlpha = effectiveTool === 'highlighter' ? 0.2 : 0.14;
        ctx.fill();
        ctx.globalAlpha = 0.85;
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = inkColor;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(hoverSx, hoverSy, radius + 1.1, 0, Math.PI * 2);
        ctx.globalAlpha = 0.25;
        ctx.lineWidth = 1;
        ctx.strokeStyle = isLightTheme ? '#ffffff' : '#000000';
        ctx.stroke();
      }
      ctx.restore();
    }

    // Screen-space live multiplayer cursors (60-120fps exponential spring smoothing — stops rAF once converged!)
    let hasMovingCursors = false;
    let soonestCursorExpiryMs = Infinity;
    const smoothAlpha = 1 - Math.exp(-dtMs * 0.032);
    for (const [pid, cur] of remoteCursors) {
      const remainingMs = REMOTE_CURSOR_TTL_MS - (now - cur.updatedAt);
      if (remainingMs <= 0) {
        remoteCursors.delete(pid);
        continue;
      }
      if (remainingMs < soonestCursorExpiryMs) soonestCursorExpiryMs = remainingMs;
      const dxW = cur.targetWx - cur.wx;
      const dyW = cur.targetWy - cur.wy;
      if (Math.abs(dxW) > 0.2 || Math.abs(dyW) > 0.2) {
        cur.wx += dxW * smoothAlpha;
        cur.wy += dyW * smoothAlpha;
        hasMovingCursors = true;
      } else {
        cur.wx = cur.targetWx;
        cur.wy = cur.targetWy;
      }
      const { sx, sy } = worldToScreen(cur.wx, cur.wy);
      if (sx < -40 || sy < -40 || sx > w + 40 || sy > h + 40) continue;

      ctx.save();
      ctx.translate(sx, sy);
      if (cur.drawing) {
        ctx.beginPath();
        ctx.arc(0, 0, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = cur.color;
        ctx.globalAlpha = 0.28;
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      // Crisp pointer arrow
      ctx.fillStyle = cur.color;
      ctx.strokeStyle = 'rgba(0,0,0,0.65)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, 15);
      ctx.lineTo(4.5, 11.5);
      ctx.lineTo(10.5, 11.5);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Nickname pill
      ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif';
      const label = cur.name;
      const tw = ctx.measureText(label).width;
      const pillX = 11;
      const pillY = 10;
      const pillW = tw + 12;
      const pillH = 19;
      ctx.fillStyle = cur.color;
      ctx.beginPath();
      ctx.roundRect?.(pillX, pillY, pillW, pillH, 6);
      if (!ctx.roundRect) ctx.rect(pillX, pillY, pillW, pillH);
      ctx.fill();
      ctx.fillStyle = '#090b12';
      ctx.fillText(label, pillX + 6, pillY + 13);
      ctx.restore();
    }

    dirty = false;
    clearRemoteCursorExpiryTimer();
    if (hasActiveLaser || hasMovingCursors || hasRemoteLivePreviews) {
      rafId = requestAnimationFrame(renderFrame);
    } else if (Number.isFinite(soonestCursorExpiryMs) && soonestCursorExpiryMs > 0) {
      remoteCursorExpiryTimer = setTimeout(() => {
        remoteCursorExpiryTimer = null;
        if (panelOpen && !isDestroyed()) requestDraw();
      }, Math.min(REMOTE_CURSOR_TTL_MS, Math.max(50, Math.ceil(soonestCursorExpiryMs) + 20)));
    }
  }

  // ---------------------------------------------------------------------------
  // P2P Synchronization (Open to ALL Peers — No Owner Lock)
  // ---------------------------------------------------------------------------

  function sliceJsonSafeChunks(raw: string, maxEncodedBytes: number): string[] {
    const chunks: string[] = [];
    const encoder = new TextEncoder();
    let pos = 0;
    const safeBudget = Math.max(2048, maxEncodedBytes);
    while (pos < raw.length) {
      let end = Math.min(raw.length, pos + Math.floor(safeBudget * 0.65));
      // Avoid splitting UTF-16 surrogate pairs
      if (end < raw.length) {
        const prevCode = raw.charCodeAt(end - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
          end -= 1;
        }
      }
      if (end <= pos) end = Math.min(raw.length, pos + 1);
      // Shrink if JSON-escaped UTF-8 exceeds SCTP safe chunk budget
      while (end > pos + 1 && encoder.encode(JSON.stringify(raw.slice(pos, end))).byteLength > safeBudget) {
        end = pos + Math.max(1, Math.floor((end - pos) * 0.72));
        const prevCode = raw.charCodeAt(end - 1);
        if (end > pos + 1 && prevCode >= 0xd800 && prevCode <= 0xdbff) {
          end -= 1;
        }
      }
      chunks.push(raw.slice(pos, end));
      pos = end;
    }
    return chunks.length > 0 ? chunks : [''];
  }

  function sendChunkedJson(
    targetPeerId: string | null,
    channelType: 'wb-sync-chunk' | 'wb-bg-chunk',
    payloadObj: unknown
  ): void {
    const rtc = getRtc();
    if (!rtc) return;
    const raw = JSON.stringify(payloadObj);
    const revision = roomRevision;
    const txId = makeWbId('wtx');

    const targets = targetPeerId ? [targetPeerId] : Array.from(rtc.peers.keys());
    for (const pid of targets) {
      if (pid === state.peerId) continue;
      const maxPeerMsg = rtc.getPeerMaxMessageSize(pid);
      const chunkBudget = Math.max(4096, Math.min(11_500, maxPeerMsg - 640));
      const chunks = sliceJsonSafeChunks(raw, chunkBudget);
      const total = chunks.length;
      if (total > MAX_WB_SYNC_CHUNKS) continue;
      void (async () => {
        for (let i = 0; i < total; i += 1) {
          if (isDestroyed() || revision !== roomRevision || !state.joined || rtc !== getRtc()) return;
          const ok = await rtc.sendDataWithBackpressure(pid, {
            type: channelType,
            txId,
            index: i,
            total,
            chunk: chunks[i]!,
          });
          if (!ok) return;
        }
      })().catch(() => {});
    }
  }

  function clearStrokeTrailingTimer(): void {
    if (strokeTrailingTimer) {
      clearTimeout(strokeTrailingTimer);
      strokeTrailingTimer = null;
    }
  }

  function flushPendingStrokePoints(): void {
    clearStrokeTrailingTimer();
    if (!activeStroke || pendingStrokePoints.length === 0) return;
    const batch = pendingStrokePoints;
    pendingStrokePoints = [];
    lastStrokeFlushAt = performance.now();
    getRtc()?.broadcast({
      type: 'wb-stroke-pts',
      id: activeStroke.id,
      pointOffset: (activeStroke.points.length - batch.length) / 2,
      pts: batch,
    });
  }

  function scheduleStrokeTrailingFlush(): void {
    if (strokeTrailingTimer) return;
    strokeTrailingTimer = setTimeout(() => {
      strokeTrailingTimer = null;
      if (!isDestroyed()) flushPendingStrokePoints();
    }, STROKE_TRAILING_FLUSH_MS);
  }

  function broadcastLiveShape(shape: WhiteboardShapeElement | null, force = false): void {
    const now = performance.now();
    if (!force && now - lastShapeBroadcastAt < LIVE_SHAPE_THROTTLE_MS) return;
    lastShapeBroadcastAt = now;
    const rtc = getRtc();
    if (!rtc) return;
    const payload = shape ? { type: 'wb-shape-live', shape } : { type: 'wb-shape-live', shape: null };
    if (typeof rtc.broadcastRealtime === 'function') {
      rtc.broadcastRealtime(payload);
    } else {
      rtc.broadcast(payload);
    }
  }

  function broadcastLiveText(text: string | null): void {
    const rtc = getRtc();
    if (!rtc) return;
    const payload =
      text && pendingTextWorld
        ? {
            type: 'wb-text-live',
            wx: Math.round(pendingTextWorld.wx * 2) / 2,
            wy: Math.round(pendingTextWorld.wy * 2) / 2,
            text: text.slice(0, MAX_WB_TEXT_LENGTH),
            color: activeColor,
            fontSize: Math.round(14 + activeWidth * 2),
            name: state.profile.name || 'Participante',
          }
        : { type: 'wb-text-live', text: null };
    if (typeof rtc.broadcastRealtime === 'function') {
      rtc.broadcastRealtime(payload);
    } else {
      rtc.broadcast(payload);
    }
  }

  function broadcastCursor(wx: number, wy: number): void {
    const now = performance.now();
    if (now - lastCursorBroadcastAt < CURSOR_THROTTLE_MS) return;
    lastCursorBroadcastAt = now;
    const rtc = getRtc();
    if (!rtc) return;
    const payload = {
      type: 'wb-cursor',
      wx: Math.round(wx * 2) / 2,
      wy: Math.round(wy * 2) / 2,
      tool: activeTool,
      drawing: pointerMode === 'stroke' || pointerMode === 'shape' || pointerMode === 'laser',
      color: state.profile.color || activeColor,
      name: state.profile.name || 'Participante',
    };
    if (typeof rtc.broadcastRealtime === 'function') {
      rtc.broadcastRealtime(payload);
    } else {
      rtc.broadcast(payload);
    }
  }

  function handleP2PMessage(fromPeerId: string, msg: Record<string, unknown>): boolean {
    const type = typeof msg.type === 'string' ? msg.type : '';
    if (!type.startsWith('wb-')) return false;
    if (!state.joined || isDestroyed()) return true;

    const now = Date.now();

    if (type === 'wb-elem-upsert') {
      const el = sanitizeWhiteboardElement(msg.element);
      if (el && el.authorPeerId === fromPeerId && engine.upsertElement(el)) {
        // Clear any live drag/text preview for this peer now that element committed
        const prevShape = remoteLiveShapes.get(fromPeerId);
        if (prevShape && prevShape.shape.id === el.id) {
          remoteLiveShapes.delete(fromPeerId);
        }
        if (el.kind === 'text') {
          remoteLiveTexts.delete(fromPeerId);
        }
        markRemoteActivity();
        requestDraw();
      }
      return true;
    }

    if (type === 'wb-shape-live') {
      if (!msg.shape) {
        if (remoteLiveShapes.delete(fromPeerId)) requestDraw();
        return true;
      }
      const el = sanitizeWhiteboardElement(msg.shape);
      if (el && (el.kind === 'arrow' || el.kind === 'line' || el.kind === 'rect' || el.kind === 'ellipse')) {
        remoteLiveShapes.set(fromPeerId, { shape: el, updatedAt: now });
        requestDraw();
      }
      return true;
    }

    if (type === 'wb-text-live') {
      const text = typeof msg.text === 'string' ? msg.text.slice(0, MAX_WB_TEXT_LENGTH) : '';
      const wx = Number(msg.wx);
      const wy = Number(msg.wy);
      if (!text || !Number.isFinite(wx) || !Number.isFinite(wy)) {
        if (remoteLiveTexts.delete(fromPeerId)) requestDraw();
        return true;
      }
      const peer = state.peers.get(fromPeerId);
      const fontSizeNum = Number(msg.fontSize);
      remoteLiveTexts.set(fromPeerId, {
        wx,
        wy,
        text,
        color: sanitizeWhiteboardColor(msg.color, '#f8fafc'),
        fontSize: Number.isFinite(fontSizeNum) ? Math.max(12, Math.min(64, Math.round(fontSizeNum))) : 18,
        name: sanitizeSafeName(typeof msg.name === 'string' ? msg.name : peer?.name, 'Participante'),
        updatedAt: now,
      });
      requestDraw();
      return true;
    }

    if (type === 'wb-stroke-pts') {
      const id = typeof msg.id === 'string' ? msg.id : '';
      const pts = Array.isArray(msg.pts) ? (msg.pts as number[]) : null;
      const offset = msg.pointOffset;
      if (!id || id.length > 64 || !pts || pts.length < 2 || pts.length > MAX_WB_POINTS_PER_STROKE * 2) return true;
      if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) ||
          offset < 0 || pts.length % 2 !== 0 || offset + pts.length / 2 > MAX_WB_POINTS_PER_STROKE)) return true;
      const el = engine.getElement(id);
      if (el && el.authorPeerId !== fromPeerId) return true;
      if (el && el.kind !== 'pen' && el.kind !== 'highlighter') return true;
      if (offset !== undefined && (!el || offset > el.points.length / 2)) {
        // The initial element or a batch may have been missed during reconnect.
        // Request just this stroke, without bridging the gap with a straight line.
        const last = strokeRequests.get(fromPeerId);
        if (last?.id !== id || now - last.ts >= 1000) {
          strokeRequests.set(fromPeerId, { id, ts: now });
          getRtc()?.sendToPeerById(fromPeerId, { type: 'wb-stroke-req', id });
        }
        return true;
      }
      if (el && engine.appendStrokePoints(id, pts, offset)) {
        markRemoteActivity();
        requestDraw();
      }
      return true;
    }

    if (type === 'wb-stroke-req') {
      const el = typeof msg.id === 'string' ? engine.getElement(msg.id) : null;
      if (el && el.authorPeerId === state.peerId && (el.kind === 'pen' || el.kind === 'highlighter')) {
        sendChunkedJson(fromPeerId, 'wb-sync-chunk', { clearEpoch: el.clearEpoch, elements: [el] });
      }
      return true;
    }

    if (type === 'wb-elem-del') {
      const id = typeof msg.id === 'string' ? msg.id : '';
      if (id && id.length <= 64 && engine.deleteElement(id)) {
        updateCountBadge();
        requestDraw();
      }
      return true;
    }

    if (type === 'wb-clear') {
      const epoch = typeof msg.clearEpoch === 'number' ? msg.clearEpoch : engine.getClearEpoch() + 1;
      const includeBg = Boolean(msg.includeBackground);
      const prevEpoch = engine.getClearEpoch();
      const afterEpoch = engine.clearBoard(epoch, includeBg);
      if (afterEpoch > prevEpoch) {
        cancelActiveInteraction();
        remoteLiveShapes.clear();
        remoteLiveTexts.clear();
        syncBackgroundImgElement();
        updateCountBadge();
        requestDraw();
      }
      return true;
    }

    if (type === 'wb-bg-clear') {
      const ts = typeof msg.ts === 'number' && Number.isFinite(msg.ts) ? msg.ts : Date.now();
      if (engine.setBackground(null, ts)) {
        syncBackgroundImgElement();
        requestDraw();
      }
      return true;
    }

    if (type === 'wb-laser') {
      const wx = Number(msg.wx);
      const wy = Number(msg.wy);
      if (Number.isFinite(wx) && Number.isFinite(wy)) {
        let trail = laserTrails.get(fromPeerId);
        if (!trail) {
          trail = {
            peerId: fromPeerId,
            color: sanitizeWhiteboardColor(msg.color, '#ef4444'),
            points: [],
          };
          laserTrails.set(fromPeerId, trail);
        }
        trail.color = sanitizeWhiteboardColor(msg.color, trail.color);
        trail.points.push({ x: wx, y: wy, ts: now });
        if (trail.points.length > 64) trail.points.shift();
        requestDraw();
      }
      return true;
    }

    if (type === 'wb-cursor') {
      const wx = Number(msg.wx);
      const wy = Number(msg.wy);
      if (Number.isFinite(wx) && Number.isFinite(wy)) {
        const peer = state.peers.get(fromPeerId);
        const existing = remoteCursors.get(fromPeerId);
        remoteCursors.set(fromPeerId, {
          peerId: fromPeerId,
          name: sanitizeSafeName(typeof msg.name === 'string' ? msg.name : peer?.name, 'Participante'),
          color: sanitizeWhiteboardColor(msg.color ?? peer?.color, '#818cf8'),
          wx: existing ? existing.wx : wx,
          wy: existing ? existing.wy : wy,
          targetWx: wx,
          targetWy: wy,
          tool: typeof msg.tool === 'string' ? (msg.tool as WhiteboardTool) : 'pen',
          drawing: Boolean(msg.drawing),
          updatedAt: now,
        });
        requestDraw();
      }
      return true;
    }

    if (type === 'wb-sync-req') {
      if (engine.hasSyncState()) {
        sendChunkedJson(fromPeerId, 'wb-sync-chunk', engine.exportSnapshot());
      }
      return true;
    }

    if (type === 'wb-sync-chunk' || type === 'wb-bg-chunk') {
      const txId = typeof msg.txId === 'string' ? msg.txId : '';
      const total = Number(msg.total);
      const index = Number(msg.index);
      const chunk = typeof msg.chunk === 'string' ? msg.chunk : '';
      if (
        !txId ||
        !Number.isInteger(total) ||
        total <= 0 ||
        total > MAX_WB_SYNC_CHUNKS ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= total ||
        chunk.length > 24_000
      ) {
        return true;
      }
      // Prune stale assemblies
      for (const [k, v] of incomingChunks) {
        if (now - v.createdAt > 25_000) incomingChunks.delete(k);
      }
      const key = `${fromPeerId}:${type}:${txId}`;
      let acc = incomingChunks.get(key);
      if (!acc) {
        if (incomingChunks.size >= 64) {
          const oldest = incomingChunks.keys().next().value;
          if (oldest) incomingChunks.delete(oldest);
        }
        acc = { total, received: 0, parts: new Array<string | undefined>(total), createdAt: now };
        incomingChunks.set(key, acc);
      } else if (acc.total !== total) {
        return true;
      }
      if (acc.parts[index] === undefined) {
        acc.parts[index] = chunk;
        acc.received += 1;
      }
      if (acc.received >= acc.total) {
        incomingChunks.delete(key);
        try {
          const joined = acc.parts.join('');
          if (joined.length > 2_000_000) return true;
          const parsed: unknown = JSON.parse(joined);
          if (type === 'wb-sync-chunk') {
            if (engine.mergeSnapshot(parsed)) {
              syncBackgroundImgElement();
              markRemoteActivity();
              requestDraw();
            }
          } else {
            const bg = sanitizeWhiteboardBackground(parsed);
            if (bg && engine.setBackground(bg, bg.ts)) {
              syncBackgroundImgElement();
              markRemoteActivity();
              requestDraw();
            }
          }
        } catch {
          // ignore malformed JSON
        }
      }
      return true;
    }

    return true;
  }

  function markRemoteActivity(): void {
    if (!panelOpen) {
      hasUnreadActivity = true;
      els.vcWhiteboardDot.classList.remove('hidden');
    }
    updateCountBadge();
  }

  function updateCountBadge(): void {
    const n = engine.getElementCount();
    els.wbZoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    els.wbMetaLabel.textContent = n === 0 ? '' : `${n} ${n === 1 ? 'traço' : 'traços'}`;
    els.wbMetaLabel.classList.toggle('hidden', n === 0);
  }

  function handlePeerConnected(peerId: string): void {
    if (!peerId || peerId === state.peerId || !state.joined) return;
    const revision = roomRevision;
    const trySync = (): boolean => {
      if (isDestroyed() || !state.joined || revision !== roomRevision) return true;
      const r = getRtc();
      if (!r || r.peers.get(peerId)?.dc?.readyState !== 'open') return false;
      r.sendToPeerById(peerId, { type: 'wb-sync-req' });
      const now = Date.now();
      if (engine.hasSyncState() && now - (lastSnapshotSentAt.get(peerId) ?? 0) >= 2000) {
        lastSnapshotSentAt.set(peerId, now);
        sendChunkedJson(peerId, 'wb-sync-chunk', engine.exportSnapshot());
      }
      return true;
    };
    if (!trySync()) {
      setTimeout(() => {
        void trySync();
      }, 100);
    }
  }

  function handlePeerDisconnected(peerId: string): void {
    strokeRequests.delete(peerId);
    lastSnapshotSentAt.delete(peerId);
    let droppedInFlight = false;
    for (const key of Array.from(incomingChunks.keys())) {
      if (key.startsWith(`${peerId}:`)) {
        incomingChunks.delete(key);
        droppedInFlight = true;
      }
    }
    if (droppedInFlight && state.joined && !isDestroyed()) {
      const rtc = getRtc();
      if (rtc) {
        for (const [otherId, entry] of rtc.peers) {
          if (otherId !== peerId && otherId !== state.peerId && entry.dc?.readyState === 'open') {
            rtc.sendToPeerById(otherId, { type: 'wb-sync-req' });
            break;
          }
        }
      }
    }
    remoteCursors.delete(peerId);
    remoteLiveShapes.delete(peerId);
    remoteLiveTexts.delete(peerId);
    laserTrails.delete(peerId);
    if (panelOpen) requestDraw();
  }

  // ---------------------------------------------------------------------------
  // Map / Background Image Compression & PNG Export
  // ---------------------------------------------------------------------------

  async function loadMapImageFile(file: File): Promise<void> {
    if (!file || !file.type.startsWith('image/')) {
      toast('Selecione uma imagem válida (PNG, JPG ou WebP) para usar como mapa/fundo.', 'warn');
      return;
    }
    const loadRevision = ++mapLoadRevision;
    const objUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Falha ao carregar imagem'));
        el.src = objUrl;
      });
      if (loadRevision !== mapLoadRevision || isDestroyed() || !state.joined) return;
      const maxDim = 1280;
      const scale = Math.min(1, maxDim / Math.max(1, img.naturalWidth, img.naturalHeight));
      const tw = Math.max(64, Math.round(img.naturalWidth * scale));
      const th = Math.max(64, Math.round(img.naturalHeight * scale));
      const off = document.createElement('canvas');
      off.width = tw;
      off.height = th;
      let dataUrl = '';
      try {
        const octx = off.getContext('2d');
        if (!octx) return;
        octx.drawImage(img, 0, 0, tw, th);

        dataUrl = off.toDataURL('image/webp', 0.78);
        if (dataUrl.length > MAX_WB_BG_IMAGE_CHARS || !dataUrl.startsWith('data:image/webp')) {
          dataUrl = off.toDataURL('image/jpeg', 0.74);
        }
        if (dataUrl.length > MAX_WB_BG_IMAGE_CHARS) {
          dataUrl = off.toDataURL('image/jpeg', 0.52);
        }
      } finally {
        off.width = 0;
        off.height = 0;
      }
      if (dataUrl.length > MAX_WB_BG_IMAGE_CHARS) {
        toast('Imagem grande demais para sincronização rápida no quadro.', 'warn');
        return;
      }

      const bg: WhiteboardBackgroundImage = {
        id: makeWbId('wbg'),
        dataUrl,
        width: tw,
        height: th,
        addedBy: state.peerId,
        ts: engine.nextBackgroundTimestamp(),
      };
      if (!engine.setBackground(bg, bg.ts)) return;
      syncBackgroundImgElement();
      camX = 0;
      camY = 0;
      zoom = Math.min(1, Math.max(0.35, Math.min((els.wbCanvas.clientWidth - 80) / tw, (els.wbCanvas.clientHeight - 120) / th)));
      updateCountBadge();
      requestDraw();
      sendChunkedJson(null, 'wb-bg-chunk', bg);
      toast('Imagem de fundo atualizada', 'ok', 2000);
    } catch {
      if (loadRevision === mapLoadRevision && !isDestroyed()) toast('Não foi possível abrir esta imagem.', 'err');
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  }

  function exportBoardAsPng(): void {
    const canvas = els.wbCanvas;
    const out = document.createElement('canvas');
    out.width = canvas.width || 1280;
    out.height = canvas.height || 720;
    const octx = out.getContext('2d');
    if (!octx) {
      out.width = 0;
      out.height = 0;
      return;
    }
    const isLightTheme =
      typeof document !== 'undefined' && document.documentElement.dataset.themeTone === 'light';
    octx.fillStyle = isLightTheme ? '#f4f5f8' : '#09090b';
    octx.fillRect(0, 0, out.width, out.height);
    octx.drawImage(canvas, 0, 0);
    const filename = `ridisc-quadro-${Date.now()}.png`;
    if (typeof out.toBlob === 'function') {
      out.toBlob((blob) => {
        out.width = 0;
        out.height = 0;
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.download = filename;
        link.href = url;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }, 'image/png');
    } else {
      const link = document.createElement('a');
      link.download = filename;
      link.href = out.toDataURL('image/png');
      link.click();
      out.width = 0;
      out.height = 0;
    }
    toast('Imagem salva', 'ok', 2000);
  }

  // ---------------------------------------------------------------------------
  // Inline Text Tool Popover
  // ---------------------------------------------------------------------------

  function repositionTextOverlay(): void {
    if (!pendingTextWorld || els.wbTextOverlay.classList.contains('hidden')) return;
    const { sx, sy } = worldToScreen(pendingTextWorld.wx, pendingTextWorld.wy);
    els.wbTextOverlay.style.left = `${Math.max(14, Math.min((els.wbCanvas.clientWidth || 300) - 220, sx))}px`;
    els.wbTextOverlay.style.top = `${Math.max(66, Math.min((els.wbCanvas.clientHeight || 200) - 148, sy - 18))}px`;
  }

  function openTextInputAt(sx: number, sy: number, wx: number, wy: number): void {
    pendingTextWorld = { wx, wy };
    els.wbTextOverlay.classList.remove('hidden');
    els.wbTextOverlay.style.left = `${Math.max(14, Math.min((els.wbCanvas.clientWidth || 300) - 220, sx))}px`;
    els.wbTextOverlay.style.top = `${Math.max(66, Math.min((els.wbCanvas.clientHeight || 200) - 148, sy - 18))}px`;
    els.wbTextInput.value = '';
    const isLightTheme =
      typeof document !== 'undefined' && document.documentElement.dataset.themeTone === 'light';
    els.wbTextInput.style.color = resolveRenderColor(activeColor, isLightTheme);
    els.wbTextInput.focus();
  }

  function commitTextInput(): void {
    if (!pendingTextWorld) {
      els.wbTextOverlay.classList.add('hidden');
      return;
    }
    const raw = els.wbTextInput.value.trim().slice(0, MAX_WB_TEXT_LENGTH);
    const coords = pendingTextWorld;
    pendingTextWorld = null;
    els.wbTextOverlay.classList.add('hidden');
    els.wbTextInput.value = '';
    broadcastLiveText(null);
    if (!raw) return;

    const el: WhiteboardTextElement = {
      id: makeWbId('wbt'),
      kind: 'text',
      authorPeerId: state.peerId,
      authorName: state.profile.name || 'Participante',
      color: activeColor,
      width: activeWidth,
      createdAt: Date.now(),
      clearEpoch: engine.getClearEpoch(),
      x: Math.round(coords.wx * 2) / 2,
      y: Math.round(coords.wy * 2) / 2,
      text: raw,
      fontSize: Math.round(14 + activeWidth * 2),
    };
    engine.upsertElement(el);
    getRtc()?.broadcast({ type: 'wb-elem-upsert', element: el });
    updateCountBadge();
    requestDraw();
  }

  // ---------------------------------------------------------------------------
  // Panel Lifecycle & Toolbar UI
  // ---------------------------------------------------------------------------

  function syncToolbarUi(): void {
    els.wbToolsGroup.querySelectorAll<HTMLButtonElement>('[data-wb-tool]').forEach((btn) => {
      const isCur = btn.dataset.wbTool === activeTool;
      btn.classList.toggle('active', isCur);
      btn.setAttribute('aria-pressed', String(isCur));
    });
    els.wbColorsGroup.querySelectorAll<HTMLButtonElement>('[data-wb-color]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.wbColor === activeColor);
    });
    els.wbWidthsGroup.querySelectorAll<HTMLButtonElement>('[data-wb-width]').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.wbWidth) === activeWidth);
    });
    const isLightTheme =
      typeof document !== 'undefined' && document.documentElement.dataset.themeTone === 'light';
    els.wbWidthsGroup.style.setProperty('--wb-active-ink', resolveRenderColor(activeColor, isLightTheme));
    els.wbCanvas.dataset.tool = spacePanHeld ? 'pan' : activeTool;
    updateCountBadge();
    if (isHoveringCanvas) requestDraw();
  }

  function cancelActiveInteraction(broadcast = true): void {
    clearStrokeTrailingTimer();
    if (broadcast && pointerMode === 'stroke' && activeStroke) {
      flushPendingStrokePoints();
    } else if (broadcast && pointerMode === 'shape' && activeShape) {
      broadcastLiveShape(null, true);
    }
    pointerMode = 'none';
    activePointerId = null;
    activeStroke = null;
    pendingStrokePoints = [];
    activeShape = null;
  }

  function setPanelOpen(open: boolean): void {
    const next = Boolean(open && state.joined);
    panelOpen = next;
    els.whiteboardPanel.classList.toggle('hidden', !next);
    els.btnVcWhiteboard.classList.toggle('active', next);
    els.btnVcWhiteboard.setAttribute('aria-expanded', String(next));
    if (next) {
      hasUnreadActivity = false;
      els.vcWhiteboardDot.classList.add('hidden');
      syncBackgroundImgElement();
      syncToolbarUi();
      resizeCanvas();
      requestDraw();
      // Request latest board state if board looks empty
      if (engine.getElementCount() === 0 && !engine.getBackground()) {
        getRtc()?.broadcast({ type: 'wb-sync-req' });
      }
    } else {
      spacePanHeld = false;
      isHoveringCanvas = false;
      cancelActiveInteraction();
      pendingTextWorld = null;
      els.wbTextOverlay.classList.add('hidden');
      clearRemoteCursorExpiryTimer();
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      // Release GPU/RAM canvas backing store (2–33 MiB) & 2D context immediately while hidden
      els.wbCanvas.width = 0;
      els.wbCanvas.height = 0;
      cachedCtx = null;
      cachedCanvasRect = null;
      disposeDotPatternCache();
    }
    deps.onStageVisibilityChanged?.();
  }

  function togglePanel(): void {
    setPanelOpen(!panelOpen);
  }

  function resetRoom(): void {
    roomRevision += 1;
    mapLoadRevision += 1;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    spacePanHeld = false;
    cancelActiveInteraction(false);
    engine.reset();
    // Discard the previous room's pixels and release backing store memory + 2D context
    clearRemoteCursorExpiryTimer();
    disposeDotPatternCache();
    cachedCtx = null;
    cachedCanvasRect = null;
    els.wbCanvas.width = 0;
    els.wbCanvas.height = 0;
    remoteCursors.clear();
    remoteLiveShapes.clear();
    remoteLiveTexts.clear();
    laserTrails.clear();
    incomingChunks.clear();
    lastSnapshotSentAt.clear();
    activeTouchPoints.clear();
    lastPinchDist = 0;
    strokeRequests.clear();
    lastRenderPerf = 0;
    bgImgEl = null;
    bgImgId = null;
    camX = 0;
    camY = 0;
    zoom = 1;
    els.wbTextInput.value = '';
    updateCountBadge();
    hasUnreadActivity = false;
    els.vcWhiteboardDot.classList.add('hidden');
    els.btnWbRemoveBg.classList.add('hidden');
    setPanelOpen(false);
  }

  function undoOwnLast(): void {
    const removedId = engine.undoLastByAuthor(state.peerId);
    if (!removedId) return;
    getRtc()?.broadcast({ type: 'wb-elem-del', id: removedId });
    updateCountBadge();
    requestDraw();
  }

  function bindEvents(): void {
    const on = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement,
      type: K,
      fn: (ev: HTMLElementEventMap[K]) => void
    ): void => {
      el.addEventListener(type, fn);
      cleanups.push(() => el.removeEventListener(type, fn));
    };

    // Populate color swatches
    els.wbColorsGroup.innerHTML = WHITEBOARD_COLORS.map(
      (hex) =>
        `<button type="button" class="wb-color-swatch ${hex === activeColor ? 'active' : ''}" data-wb-color="${escapeHtml(hex)}" style="--swatch:${escapeHtml(hex)}" title="Cor ${escapeHtml(hex)}" aria-label="Cor ${escapeHtml(hex)}"></button>`
    ).join('');

    on(els.btnVcWhiteboard, 'click', () => togglePanel());
    on(els.btnWbClose, 'click', () => setPanelOpen(false));

    on(els.wbToolsGroup, 'click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-wb-tool]');
      if (!btn?.dataset.wbTool) return;
      activeTool = btn.dataset.wbTool as WhiteboardTool;
      syncToolbarUi();
    });

    on(els.wbColorsGroup, 'click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-wb-color]');
      if (!btn?.dataset.wbColor) return;
      activeColor = sanitizeWhiteboardColor(btn.dataset.wbColor, activeColor);
      syncToolbarUi();
    });

    on(els.wbWidthsGroup, 'click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-wb-width]');
      const val = Number(btn?.dataset.wbWidth);
      if (!Number.isFinite(val)) return;
      activeWidth = val;
      syncToolbarUi();
    });

    on(els.btnWbUndo, 'click', () => undoOwnLast());
    on(els.btnWbClear, 'click', () => {
      // UI-11: Cancel active local draw/text interactions and clear remote previews when clearing board
      activePointerId = null;
      pointerMode = 'none';
      activeStroke = null;
      activeShape = null;
      pendingStrokePoints = [];
      if (pendingTextWorld) {
        pendingTextWorld = null;
        els.wbTextOverlay.classList.add('hidden');
        els.wbTextInput.value = '';
        broadcastLiveText(null);
      }
      remoteLiveShapes.clear();
      remoteLiveTexts.clear();
      laserTrails.clear();
      const nextEpoch = engine.clearBoard(undefined, false);
      getRtc()?.broadcast({ type: 'wb-clear', clearEpoch: nextEpoch, includeBackground: false });
      updateCountBadge();
      requestDraw();
      toast('Quadro limpo', 'info', 1800);
    });
    on(els.btnWbExportPng, 'click', () => exportBoardAsPng());
    on(els.btnWbAddBg, 'click', () => els.wbBgFileInput.click());
    on(els.wbBgFileInput, 'change', () => {
      const f = els.wbBgFileInput.files?.[0];
      els.wbBgFileInput.value = '';
      if (f) void loadMapImageFile(f);
    });
    on(els.btnWbRemoveBg, 'click', () => {
      mapLoadRevision += 1;
      const ts = engine.nextBackgroundTimestamp();
      engine.setBackground(null, ts);
      syncBackgroundImgElement();
      getRtc()?.broadcast({ type: 'wb-bg-clear', ts });
      requestDraw();
      toast('Fundo removido', 'info', 1800);
    });

    on(els.btnWbZoomOut, 'click', () => {
      zoom = Math.max(0.2, Math.round((zoom / 1.25) * 100) / 100);
      repositionTextOverlay();
      updateCountBadge();
      requestDraw();
    });
    on(els.btnWbZoomIn, 'click', () => {
      zoom = Math.min(4.0, Math.round(zoom * 1.25 * 100) / 100);
      repositionTextOverlay();
      updateCountBadge();
      requestDraw();
    });
    on(els.btnWbZoomReset, 'click', () => {
      camX = 0;
      camY = 0;
      zoom = 1;
      repositionTextOverlay();
      updateCountBadge();
      requestDraw();
    });

    on(els.wbTextInput, 'input', () => {
      if (pendingTextWorld) {
        broadcastLiveText(els.wbTextInput.value);
      }
    });
    on(els.wbTextInput, 'keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        commitTextInput();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        pendingTextWorld = null;
        els.wbTextOverlay.classList.add('hidden');
        broadcastLiveText(null);
      }
    });
    on(els.wbTextInput, 'blur', () => {
      if (pendingTextWorld) commitTextInput();
    });

    // Canvas pointer interaction (Infinite Pan + Zoom + Draw + Erase + Laser)
    const canvas = els.wbCanvas;
    on(canvas, 'pointerdown', (e) => {
      if (!panelOpen) return;
      const rect = refreshCanvasRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      // UI-U1: Two-finger touch pinch-to-zoom & pan on tablets/phones
      if (e.pointerType === 'touch') {
        activeTouchPoints.set(e.pointerId, { x: sx, y: sy });
        if (activeTouchPoints.size === 2) {
          e.preventDefault();
          if (pointerMode === 'stroke' && activeStroke) {
            flushPendingStrokePoints();
            activeStroke = null;
          } else if (pointerMode === 'shape' && activeShape) {
            broadcastLiveShape(null, true);
            activeShape = null;
          }
          activePointerId = null;
          pointerMode = 'none';
          const pts = Array.from(activeTouchPoints.values());
          const p0 = pts[0]!;
          const p1 = pts[1]!;
          lastPinchDist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
          lastPinchCenterX = (p0.x + p1.x) / 2;
          lastPinchCenterY = (p0.y + p1.y) / 2;
          canvas.setPointerCapture?.(e.pointerId);
          return;
        }
        if (activeTouchPoints.size > 2) return;
      }

      if (activePointerId !== null) return;
      if (pendingTextWorld) commitTextInput();

      const { wx, wy } = screenToWorld(sx, sy);

      // Middle click OR Space + drag OR Pan tool -> infinite pan
      if (e.button === 1 || spacePanHeld || activeTool === 'pan') {
        e.preventDefault();
        activePointerId = e.pointerId;
        pointerMode = 'pan';
        panLastSx = sx;
        panLastSy = sy;
        canvas.setPointerCapture?.(e.pointerId);
        return;
      }
      if (e.button !== 0) return;

      if (activeTool === 'text') {
        // Prevent browser's default mousedown focus shift from immediately blurring wbTextInput
        e.preventDefault();
        openTextInputAt(sx, sy, wx, wy);
        return;
      }

      activePointerId = e.pointerId;
      canvas.setPointerCapture?.(e.pointerId);

      if (activeTool === 'eraser') {
        pointerMode = 'eraser';
        const hit = engine.hitTestElement(wx, wy, 14 / zoom);
        if (hit && engine.deleteElement(hit.id)) {
          getRtc()?.broadcast({ type: 'wb-elem-del', id: hit.id });
          updateCountBadge();
          requestDraw();
        }
        return;
      }

      if (activeTool === 'laser') {
        pointerMode = 'laser';
        addLocalLaserPoint(wx, wy);
        return;
      }

      if (activeTool === 'pen' || activeTool === 'highlighter') {
        pointerMode = 'stroke';
        const rx = Math.round(wx * 2) / 2;
        const ry = Math.round(wy * 2) / 2;
        activeStroke = {
          id: makeWbId('wbs'),
          kind: activeTool,
          authorPeerId: state.peerId,
          authorName: state.profile.name || 'Participante',
          color: activeColor,
          width: activeWidth,
          createdAt: Date.now(),
          clearEpoch: engine.getClearEpoch(),
          points: [rx, ry],
        };
        pendingStrokePoints = [];
        lastStrokeFlushAt = performance.now();
        engine.upsertElement(activeStroke);
        getRtc()?.broadcast({ type: 'wb-elem-upsert', element: activeStroke });
        updateCountBadge();
        requestDraw();
        return;
      }

      if (
        activeTool === 'arrow' ||
        activeTool === 'line' ||
        activeTool === 'rect' ||
        activeTool === 'ellipse'
      ) {
        pointerMode = 'shape';
        const rx = Math.round(wx * 2) / 2;
        const ry = Math.round(wy * 2) / 2;
        activeShape = {
          id: makeWbId('wbh'),
          kind: activeTool,
          authorPeerId: state.peerId,
          authorName: state.profile.name || 'Participante',
          color: activeColor,
          width: activeWidth,
          createdAt: Date.now(),
          clearEpoch: engine.getClearEpoch(),
          x1: rx,
          y1: ry,
          x2: rx,
          y2: ry,
        };
        requestDraw();
      }
    });

    on(canvas, 'pointermove', (e) => {
      if (!panelOpen) return;
      const rect = cachedCanvasRect ?? refreshCanvasRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (e.pointerType === 'touch' && activeTouchPoints.has(e.pointerId)) {
        activeTouchPoints.set(e.pointerId, { x: sx, y: sy });
        if (activeTouchPoints.size === 2) {
          e.preventDefault();
          const pts = Array.from(activeTouchPoints.values());
          const p0 = pts[0]!;
          const p1 = pts[1]!;
          const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
          const cx = (p0.x + p1.x) / 2;
          const cy = (p0.y + p1.y) / 2;
          if (lastPinchDist > 8 && dist > 8) {
            const before = screenToWorld(cx, cy);
            const scaleFactor = dist / lastPinchDist;
            zoom = Math.max(0.2, Math.min(4.0, zoom * scaleFactor));
            const after = screenToWorld(cx, cy);
            camX += before.wx - after.wx - (cx - lastPinchCenterX) / zoom;
            camY += before.wy - after.wy - (cy - lastPinchCenterY) / zoom;
            repositionTextOverlay();
            updateCountBadge();
            requestDraw();
          }
          lastPinchDist = dist;
          lastPinchCenterX = cx;
          lastPinchCenterY = cy;
          return;
        }
      }

      if (activePointerId !== null && e.pointerId !== activePointerId) return;
      hoverSx = sx;
      hoverSy = sy;
      isHoveringCanvas = e.pointerType === 'mouse';
      const { wx, wy } = screenToWorld(sx, sy);

      broadcastCursor(wx, wy);

      if (pointerMode === 'none') {
        requestDraw();
      }

      if (pointerMode === 'pan') {
        const dx = sx - panLastSx;
        const dy = sy - panLastSy;
        panLastSx = sx;
        panLastSy = sy;
        camX -= dx / zoom;
        camY -= dy / zoom;
        repositionTextOverlay();
        requestDraw();
        return;
      }

      if (pointerMode === 'eraser') {
        const hit = engine.hitTestElement(wx, wy, 14 / zoom);
        if (hit && engine.deleteElement(hit.id)) {
          getRtc()?.broadcast({ type: 'wb-elem-del', id: hit.id });
          updateCountBadge();
          requestDraw();
        }
        return;
      }

      if (pointerMode === 'laser') {
        const samples = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
        if (samples.length > 0) {
          for (const se of samples) {
            const c = screenToWorld(se.clientX - rect.left, se.clientY - rect.top);
            addLocalLaserPoint(c.wx, c.wy);
          }
        } else {
          addLocalLaserPoint(wx, wy);
        }
        return;
      }

      if (pointerMode === 'stroke' && activeStroke) {
        const samples = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
        const events = samples.length > 0 ? samples : [e];
        let appendedAny = false;
        for (const se of events) {
          const c = screenToWorld(se.clientX - rect.left, se.clientY - rect.top);
          const pts = activeStroke.points;
          const lastX = pts[pts.length - 2] ?? c.wx;
          const lastY = pts[pts.length - 1] ?? c.wy;
          const dist = Math.hypot(c.wx - lastX, c.wy - lastY);
          if (dist >= 1.25 / zoom) {
            const rx = Math.round(c.wx * 2) / 2;
            const ry = Math.round(c.wy * 2) / 2;
            if (engine.appendStrokePoints(activeStroke.id, [rx, ry])) {
              pendingStrokePoints.push(rx, ry);
              appendedAny = true;
            }
          }
        }
        if (appendedAny) {
          if (performance.now() - lastStrokeFlushAt >= STROKE_BATCH_MS) {
            flushPendingStrokePoints();
          } else {
            scheduleStrokeTrailingFlush();
          }
          requestDraw();
        }
        return;
      }

      if (pointerMode === 'shape' && activeShape) {
        activeShape.x2 = Math.round(wx * 2) / 2;
        activeShape.y2 = Math.round(wy * 2) / 2;
        broadcastLiveShape(activeShape);
        requestDraw();
      }
    });

    const finishPointer = (e: PointerEvent): void => {
      if (e.pointerType === 'touch') {
        activeTouchPoints.delete(e.pointerId);
        if (activeTouchPoints.size < 2) lastPinchDist = 0;
      }
      if (e.pointerType !== 'mouse' && isHoveringCanvas) {
        isHoveringCanvas = false;
        requestDraw();
      }
      if (activePointerId !== null && e.pointerId !== activePointerId) return;
      activePointerId = null;
      if (pointerMode === 'stroke' && activeStroke) {
        flushPendingStrokePoints();
        activeStroke = null;
      } else if (pointerMode === 'shape' && activeShape) {
        const moved = Math.hypot(activeShape.x2 - activeShape.x1, activeShape.y2 - activeShape.y1);
        if (moved >= 2 / zoom) {
          engine.upsertElement(activeShape);
          getRtc()?.broadcast({ type: 'wb-elem-upsert', element: activeShape });
          updateCountBadge();
        } else {
          broadcastLiveShape(null, true);
        }
        activeShape = null;
        requestDraw();
      }
      pointerMode = 'none';
    };

    on(canvas, 'pointerup', finishPointer);
    on(canvas, 'pointercancel', finishPointer);
    on(canvas, 'lostpointercapture', finishPointer);
    on(canvas, 'pointerleave', () => {
      if (isHoveringCanvas) {
        isHoveringCanvas = false;
        requestDraw();
      }
    });

    // Cursor-centered infinite wheel zoom
    const onWheel = (e: WheelEvent): void => {
      if (!panelOpen) return;
      e.preventDefault();
      const rect = cachedCanvasRect ?? refreshCanvasRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const before = screenToWorld(sx, sy);
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoom = Math.max(0.2, Math.min(4.0, zoom * factor));
      const after = screenToWorld(sx, sy);
      camX += before.wx - after.wx;
      camY += before.wy - after.wy;
      repositionTextOverlay();
      updateCountBadge();
      requestDraw();
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    cleanups.push(() => canvas.removeEventListener('wheel', onWheel));

    // Drag & drop map image directly onto the Whiteboard
    on(els.whiteboardPanel, 'dragover', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    on(els.whiteboardPanel, 'drop', (e) => {
      const f = e.dataTransfer?.files?.[0];
      if (!f || !f.type.startsWith('image/')) return;
      e.preventDefault();
      void loadMapImageFile(f);
    });

    // Spacebar temporary pan + Ctrl+Z undo while Whiteboard open
    const isInteractiveTarget = (el: HTMLElement | null): boolean => {
      if (!el) return false;
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return true;
      if (el.isContentEditable) return true;
      if (
        el.closest(
          '[role="button"], .sb-panel, .modal-backdrop, .notepad-panel, .chat-stage, .members-sidebar, .room-approvals-panel, .room-knock-banner'
        )
      ) {
        return true;
      }
      return false;
    };
    const isAnyModalOpen = (): boolean =>
      !els.modalSettings.classList.contains('hidden') ||
      !els.modalDiag.classList.contains('hidden') ||
      !els.modalScreen.classList.contains('hidden') ||
      !els.modalLightbox.classList.contains('hidden') ||
      Boolean(els.soundboardPanel && !els.soundboardPanel.classList.contains('hidden')) ||
      Boolean(els.membersSidebar && els.membersSidebar.classList.contains('mobile-open')) ||
      Boolean(typeof document !== 'undefined' && document.querySelector('.room-approvals-panel:not(.hidden)'));
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!panelOpen || isAnyModalOpen()) return;
      if (isInteractiveTarget(e.target as HTMLElement | null)) return;
      if (e.code === 'Space') {
        e.preventDefault();
        if (!spacePanHeld) {
          spacePanHeld = true;
          syncToolbarUi();
        }
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        undoOwnLast();
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === '0') {
        e.preventDefault();
        camX = 0;
        camY = 0;
        zoom = 1;
        updateCountBadge();
        requestDraw();
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const keyToolMap: Record<string, WhiteboardTool> = {
          p: 'pen',
          h: 'highlighter',
          a: 'arrow',
          l: 'line',
          r: 'rect',
          o: 'ellipse',
          t: 'text',
          e: 'eraser',
          v: 'pan',
        };
        const mapped = keyToolMap[e.key.toLowerCase()];
        if (mapped && mapped !== activeTool) {
          activeTool = mapped;
          syncToolbarUi();
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.code === 'Space' && spacePanHeld) {
        spacePanHeld = false;
        syncToolbarUi();
      }
    };
    const onWindowBlur = (): void => {
      if (activePointerId !== null) {
        activePointerId = null;
        if (pointerMode === 'stroke' && activeStroke) {
          flushPendingStrokePoints();
          activeStroke = null;
        } else if (pointerMode === 'shape' && activeShape) {
          broadcastLiveShape(null, true);
          activeShape = null;
          requestDraw();
        }
        pointerMode = 'none';
      }
      if (spacePanHeld) {
        spacePanHeld = false;
        syncToolbarUi();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onWindowBlur);
    cleanups.push(() => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onWindowBlur);
    });

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (panelOpen) resizeCanvas();
      });
      if (canvas.parentElement) {
        resizeObserver.observe(canvas.parentElement);
      }
    }
  }

  function addLocalLaserPoint(wx: number, wy: number): void {
    const now = Date.now();
    let trail = laserTrails.get(state.peerId);
    if (!trail) {
      trail = { peerId: state.peerId, color: '#ef4444', points: [] };
      laserTrails.set(state.peerId, trail);
    }
    trail.points.push({ x: wx, y: wy, ts: now });
    if (trail.points.length > 64) trail.points.shift();
    requestDraw();

    if (performance.now() - lastLaserBroadcastAt >= LASER_BROADCAST_MS) {
      lastLaserBroadcastAt = performance.now();
      const rtc = getRtc();
      if (!rtc) return;
      const payload = {
        type: 'wb-laser',
        wx: Math.round(wx * 2) / 2,
        wy: Math.round(wy * 2) / 2,
        color: '#ef4444',
      };
      if (typeof rtc.broadcastRealtime === 'function') {
        rtc.broadcastRealtime(payload);
      } else {
        rtc.broadcast(payload);
      }
    }
  }

  bindEvents();
  syncToolbarUi();

  function destroy(): void {
    resetRoom();
    resizeObserver?.disconnect();
    resizeObserver = null;
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    cleanups.length = 0;
  }

  return {
    isOpen,
    setPanelOpen,
    togglePanel,
    handleP2PMessage,
    handlePeerConnected,
    handlePeerDisconnected,
    resetRoom,
    destroy,
  };
}

export type WhiteboardController = ReturnType<typeof createWhiteboardController>;
