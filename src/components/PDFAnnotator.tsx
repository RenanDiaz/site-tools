import type { FC } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import type { PDFPageProxy, RenderTask } from "pdfjs-dist";
import {
  Button,
  ButtonGroup,
  Input,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
} from "reactstrap";
import {
  EDIT_FONT_CSS,
  EDIT_FONT_LABELS,
  winAnsiUnsupported,
} from "./pdfEditorTypes";
import type { Annotation, EditFontKey, Point } from "./pdfEditorTypes";
import { extractTextRuns, sampleRunColors } from "./pdfTextRuns";
import type { TextRun } from "./pdfTextRuns";

// The page is rendered to this CSS width (points are scaled to fit). Stored
// annotation coordinates remain in page-space points regardless of this value.
const DISPLAY_WIDTH = 680;

// Zoom is a multiplier on the fit-to-DISPLAY_WIDTH scale. The page is
// re-rendered at each level so zoomed-in text stays sharp.
const ZOOM_LEVELS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const MIN_ZOOM = ZOOM_LEVELS[0];
const MAX_ZOOM = ZOOM_LEVELS[ZOOM_LEVELS.length - 1];
// Wait for zoom changes to settle (e.g. a burst of Ctrl+wheel events) before
// paying for a full re-render; the stretched bitmap stands in meanwhile.
const RERENDER_DELAY_MS = 120;

// Undo steps kept per annotator session.
const HISTORY_LIMIT = 200;

const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

type Tool =
  | "select"
  | "text"
  | "edittext"
  | "draw"
  | "line"
  | "rect"
  | "ellipse"
  | "highlight"
  | "signature";

// Tools that are created by dragging a bounding box on the page.
const BOX_TOOLS: Tool[] = ["rect", "ellipse", "highlight"];

const TOOL_LABELS: Record<Tool, string> = {
  select: "Select",
  text: "Text",
  edittext: "Edit text",
  draw: "Draw",
  line: "Line",
  rect: "Rectangle",
  ellipse: "Circle",
  highlight: "Highlight",
  signature: "Signature",
};

interface PDFAnnotatorProps {
  isOpen: boolean;
  pageBytes: Uint8Array;
  pageIndex: number;
  pageLabel: string;
  initialAnnotations: Annotation[];
  onSave: (annotations: Annotation[]) => void;
  onCancel: () => void;
}

export const PDFAnnotator: FC<PDFAnnotatorProps> = ({
  isOpen,
  pageBytes,
  pageIndex,
  pageLabel,
  initialAnnotations,
  onSave,
  onCancel,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const sigCanvasRef = useRef<HTMLCanvasElement>(null);

  const [annotations, setAnnotationsState] = useState<Annotation[]>(initialAnnotations);
  // Source of truth for the current list, updated synchronously so history
  // snapshots never read a stale render.
  const annotationsRef = useRef<Annotation[]>(initialAnnotations);

  // Undo/redo: whole-list snapshots (annotations are immutable, so these are
  // cheap). Consecutive changes sharing a coalesce key — typing in one field,
  // one drag gesture, scrubbing a colour picker — collapse into one step.
  const pastRef = useRef<Annotation[][]>([]);
  const futureRef = useRef<Annotation[][]>([]);
  const lastKeyRef = useRef<string | null>(null);
  const [historySize, setHistorySize] = useState({ undo: 0, redo: 0 });
  const [tool, setTool] = useState<Tool>("select");
  const [color, setColor] = useState<string>("#ff0000");
  const [lineWidth, setLineWidth] = useState<number>(2);
  const [fontSize, setFontSize] = useState<number>(16);
  const [fill, setFill] = useState<boolean>(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // The loaded page and its size in points; `baseScale` fits it to DISPLAY_WIDTH.
  const [page, setPage] = useState<PDFPageProxy | null>(null);
  const [pageSize, setPageSize] = useState<{ w: number; h: number } | null>(null);
  const [baseScale, setBaseScale] = useState<number>(1);
  const [zoom, setZoom] = useState<number>(1);
  // CSS px per PDF point. Layout uses this immediately on zoom; the canvas
  // bitmap catches up after the debounced re-render.
  const scale = baseScale * zoom;
  // Canvas pixels per PDF point of the bitmap currently on screen — used for
  // colour sampling, which reads canvas pixels, while a re-render is pending.
  const renderedScaleRef = useRef<number>(1);
  const viewportRef = useRef<HTMLDivElement>(null);
  // Content point to keep under the cursor across a zoom change.
  const zoomAnchorRef = useRef<{ cx: number; cy: number; ratio: number } | null>(null);

  const [isRendering, setIsRendering] = useState<boolean>(false);
  const [renderError, setRenderError] = useState<string>("");

  // Existing text on the page, offered as click targets by the "Edit text" tool.
  const [textRuns, setTextRuns] = useState<TextRun[]>([]);

  // Signature capture
  const [signatureUrl, setSignatureUrl] = useState<string>("");
  const [signatureAspect, setSignatureAspect] = useState<number>(0.4); // h / w
  const sigDrawing = useRef<boolean>(false);

  // In-progress freehand path / highlight rectangle (page-space points)
  const [draftPoints, setDraftPoints] = useState<Point[] | null>(null);
  const [draftRect, setDraftRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [draftLine, setDraftLine] = useState<{ x: number; y: number; dx: number; dy: number } | null>(null);
  const drawingRef = useRef<boolean>(false);
  const rectStart = useRef<Point | null>(null);

  // Drag state for moving an existing annotation in select mode
  const dragRef = useRef<{
    id: string;
    key: string; // coalesce key: one drag gesture = one undo step
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const syncHistorySize = useCallback(() => {
    setHistorySize({ undo: pastRef.current.length, redo: futureRef.current.length });
  }, []);

  // Every edit goes through here so it lands in the history. Pass a
  // coalesceKey to merge with the previous change if that had the same key.
  const setAnnotations = useCallback(
    (updater: (prev: Annotation[]) => Annotation[], coalesceKey?: string) => {
      const prev = annotationsRef.current;
      const next = updater(prev);
      if (next === prev) return;
      if (!coalesceKey || coalesceKey !== lastKeyRef.current) {
        pastRef.current.push(prev);
        if (pastRef.current.length > HISTORY_LIMIT) pastRef.current.shift();
        futureRef.current = [];
        syncHistorySize();
      }
      lastKeyRef.current = coalesceKey ?? null;
      annotationsRef.current = next;
      setAnnotationsState(next);
    },
    [syncHistorySize]
  );

  const restore = useCallback(
    (from: Annotation[][], to: Annotation[][]) => {
      const snapshot = from.pop();
      if (!snapshot) return;
      to.push(annotationsRef.current);
      lastKeyRef.current = null;
      annotationsRef.current = snapshot;
      setAnnotationsState(snapshot);
      // Drop the selection if the selected annotation no longer exists.
      setSelectedId((id) => (id && snapshot.some((a) => a.id === id) ? id : null));
      dragRef.current = null;
      syncHistorySize();
    },
    [syncHistorySize]
  );

  const undo = useCallback(() => restore(pastRef.current, futureRef.current), [restore]);
  const redo = useCallback(() => restore(futureRef.current, pastRef.current), [restore]);

  useEffect(() => {
    if (isOpen) {
      annotationsRef.current = initialAnnotations;
      setAnnotationsState(initialAnnotations);
      pastRef.current = [];
      futureRef.current = [];
      lastKeyRef.current = null;
      setHistorySize({ undo: 0, redo: 0 });
      setSelectedId(null);
      setTool("select");
      setZoom(1);
    }
  }, [isOpen, initialAnnotations]);

  // Load the page (and its existing text) whenever the modal opens.
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const task = pdfjsLib.getDocument({ data: new Uint8Array(pageBytes) });

    (async () => {
      setIsRendering(true);
      setRenderError("");
      setTextRuns([]);
      setPage(null);
      try {
        const pdf = await task.promise;
        const loaded = await pdf.getPage(pageIndex + 1);
        if (cancelled) return;
        const base = loaded.getViewport({ scale: 1 });
        setPageSize({ w: base.width, h: base.height });
        setBaseScale(DISPLAY_WIDTH / base.width);
        setPage(loaded);

        const runs = await extractTextRuns(loaded);
        if (!cancelled) setTextRuns(runs);
      } catch (err) {
        if (!cancelled) {
          setIsRendering(false);
          setRenderError(
            err instanceof Error ? `Failed to load page: ${err.message}` : "Failed to load page."
          );
        }
      }
    })();

    return () => {
      cancelled = true;
      task.destroy();
    };
  }, [isOpen, pageBytes, pageIndex]);

  // Render the page at the current scale. Renders go to an offscreen canvas
  // and are copied over in one step, so the visible page never flashes blank.
  useEffect(() => {
    if (!page) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;

    const timer = window.setTimeout(
      async () => {
        try {
          const viewport = page.getViewport({ scale });
          const offscreen = document.createElement("canvas");
          offscreen.width = Math.ceil(viewport.width);
          offscreen.height = Math.ceil(viewport.height);
          const offCtx = offscreen.getContext("2d");
          if (!offCtx) throw new Error("Could not create canvas context");

          renderTask = page.render({ canvas: offscreen, canvasContext: offCtx, viewport });
          await renderTask.promise;
          if (cancelled) return;

          const canvas = canvasRef.current;
          const ctx = canvas?.getContext("2d");
          if (!canvas || !ctx) return;
          canvas.width = offscreen.width;
          canvas.height = offscreen.height;
          ctx.drawImage(offscreen, 0, 0);
          renderedScaleRef.current = scale;
          setIsRendering(false);
        } catch (err) {
          // A cancelled render is expected whenever zoom changes mid-render.
          if (cancelled || (err instanceof Error && err.name === "RenderingCancelledException")) {
            return;
          }
          setIsRendering(false);
          setRenderError(
            err instanceof Error ? `Failed to render page: ${err.message}` : "Failed to render page."
          );
        }
      },
      isRendering ? 0 : RERENDER_DELAY_MS
    );

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      renderTask?.cancel();
    };
    // isRendering is read only to skip the debounce on the first render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, scale]);

  // Change zoom, optionally keeping the point under (cx, cy) — coordinates
  // relative to the scroll viewport — fixed on screen.
  const applyZoom = useCallback(
    (next: number, anchor?: { cx: number; cy: number }) => {
      setZoom((prev) => {
        const z = clampZoom(next);
        if (z === prev) return prev;
        const vp = viewportRef.current;
        const cx = anchor?.cx ?? (vp ? vp.clientWidth / 2 : 0);
        const cy = anchor?.cy ?? (vp ? vp.clientHeight / 2 : 0);
        zoomAnchorRef.current = { cx, cy, ratio: z / prev };
        return z;
      });
    },
    []
  );

  const zoomStep = useCallback(
    (dir: 1 | -1) => {
      setZoom((prev) => {
        const next =
          dir > 0
            ? ZOOM_LEVELS.find((l) => l > prev + 1e-6) ?? MAX_ZOOM
            : [...ZOOM_LEVELS].reverse().find((l) => l < prev - 1e-6) ?? MIN_ZOOM;
        const vp = viewportRef.current;
        if (next !== prev && vp) {
          zoomAnchorRef.current = {
            cx: vp.clientWidth / 2,
            cy: vp.clientHeight / 2,
            ratio: next / prev,
          };
        }
        return next;
      });
    },
    []
  );

  // After layout grows/shrinks with the new scale, scroll so the anchor point
  // stays where it was.
  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current;
    const vp = viewportRef.current;
    if (!anchor || !vp) return;
    zoomAnchorRef.current = null;
    vp.scrollLeft = (vp.scrollLeft + anchor.cx) * anchor.ratio - anchor.cx;
    vp.scrollTop = (vp.scrollTop + anchor.cy) * anchor.ratio - anchor.cy;
  }, [zoom]);

  // Ctrl/Cmd + wheel (and trackpad pinch, which browsers report the same way)
  // zooms around the cursor. Registered natively: React wheel listeners are
  // passive and cannot stop the browser's own page zoom.
  useEffect(() => {
    if (!isOpen) return;
    // The modal body mounts in a portal after open; wait a frame for the ref.
    let vp: HTMLDivElement | null = null;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !vp) return;
      e.preventDefault();
      const r = vp.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * 0.0025);
      setZoom((prev) => {
        const z = clampZoom(prev * factor);
        if (z !== prev) {
          zoomAnchorRef.current = { cx: e.clientX - r.left, cy: e.clientY - r.top, ratio: z / prev };
        }
        return z;
      });
    };
    const raf = requestAnimationFrame(() => {
      vp = viewportRef.current;
      vp?.addEventListener("wheel", onWheel, { passive: false });
    });
    return () => {
      cancelAnimationFrame(raf);
      vp?.removeEventListener("wheel", onWheel);
    };
  }, [isOpen]);

  // Keyboard: Ctrl/Cmd + "+" / "-" / "0" for zoom, Ctrl/Cmd + Z / Shift+Z / Y
  // for undo/redo, while the annotator is open — unless the user is typing in
  // a field, where the browser's own text undo applies.
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
        return;
      }
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomStep(1);
      } else if (e.key === "-") {
        e.preventDefault();
        zoomStep(-1);
      } else if (e.key === "0") {
        e.preventDefault();
        applyZoom(1);
      } else if (e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (e.key.toLowerCase() === "y") {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, zoomStep, applyZoom, undo, redo]);

  // Convert a pointer event to page-space points.
  const toPoint = useCallback(
    (clientX: number, clientY: number): Point => {
      const rect = surfaceRef.current?.getBoundingClientRect();
      if (!rect) return { x: 0, y: 0 };
      return { x: (clientX - rect.left) / scale, y: (clientY - rect.top) / scale };
    },
    [scale]
  );

  // By default, repeated edits to the same fields of the same annotation
  // coalesce into one undo step; pass `null` to always record a new step.
  const updateAnnotation = useCallback(
    (id: string, patch: Partial<Annotation>, coalesceKey: string | null = `${id}:${Object.keys(patch).sort().join(",")}`) => {
      setAnnotations(
        (prev) => prev.map((a) => (a.id === id ? ({ ...a, ...patch } as Annotation) : a)),
        coalesceKey ?? undefined
      );
    },
    [setAnnotations]
  );

  // Turn an existing run of page text into an editable replacement: cover box
  // and ink colour are sampled from the rendered page so the default looks like
  // the text it stands in for.
  const startEditRun = useCallback(
    (run: TextRun) => {
      const canvas = canvasRef.current;
      const { bg, fg } = canvas
        ? sampleRunColors(canvas, run, renderedScaleRef.current)
        : { bg: "#ffffff", fg: "#000000" };
      const id = crypto.randomUUID();
      setAnnotations((prev) => [
        ...prev,
        {
          id,
          type: "edit",
          runId: run.id,
          x: run.x,
          y: run.y,
          w: run.w,
          h: run.h,
          baselineOffset: run.baselineOffset,
          text: run.str,
          original: run.str,
          fontSize: run.fontSize,
          fontKey: run.fontKey,
          color: fg,
          bgColor: bg,
        },
      ]);
      setSelectedId(id);
      setTool("select");
    },
    [setAnnotations]
  );

  const deleteSelected = useCallback(() => {
    if (!selectedId) return;
    setAnnotations((prev) => prev.filter((a) => a.id !== selectedId));
    setSelectedId(null);
  }, [selectedId, setAnnotations]);

  // --- Surface pointer handlers (create new annotations) ---

  const handleSurfacePointerDown = (e: React.PointerEvent) => {
    if (isRendering) return;
    const p = toPoint(e.clientX, e.clientY);

    if (tool === "draw") {
      drawingRef.current = true;
      (e.target as Element).setPointerCapture?.(e.pointerId);
      setDraftPoints([p]);
      return;
    }
    if (tool === "line") {
      drawingRef.current = true;
      (e.target as Element).setPointerCapture?.(e.pointerId);
      setDraftLine({ x: p.x, y: p.y, dx: 0, dy: 0 });
      return;
    }
    if (BOX_TOOLS.includes(tool)) {
      drawingRef.current = true;
      (e.target as Element).setPointerCapture?.(e.pointerId);
      rectStart.current = p;
      setDraftRect({ x: p.x, y: p.y, w: 0, h: 0 });
      return;
    }
    if (tool === "text") {
      const id = crypto.randomUUID();
      setAnnotations((prev) => [
        ...prev,
        { id, type: "text", x: p.x, y: p.y, text: "Text", fontSize, color },
      ]);
      setSelectedId(id);
      setTool("select");
      return;
    }
    if (tool === "signature") {
      if (!signatureUrl) return;
      const id = crypto.randomUUID();
      const w = 160;
      setAnnotations((prev) => [
        ...prev,
        { id, type: "signature", x: p.x, y: p.y, w, h: w * signatureAspect, dataUrl: signatureUrl },
      ]);
      setSelectedId(id);
      setTool("select");
      return;
    }
    // select mode: clicking empty surface clears selection
    setSelectedId(null);
  };

  const handleSurfacePointerMove = (e: React.PointerEvent) => {
    if (tool === "draw" && drawingRef.current) {
      const p = toPoint(e.clientX, e.clientY);
      setDraftPoints((prev) => (prev ? [...prev, p] : [p]));
    } else if (tool === "line" && drawingRef.current) {
      const p = toPoint(e.clientX, e.clientY);
      setDraftLine((prev) => {
        if (!prev) return prev;
        let dx = p.x - prev.x;
        let dy = p.y - prev.y;
        // Shift snaps to the nearest 45° so horizontal, vertical and diagonal
        // lines come out exact.
        if (e.shiftKey) {
          const len = Math.hypot(dx, dy);
          const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
          dx = len * Math.cos(angle);
          dy = len * Math.sin(angle);
        }
        return { ...prev, dx, dy };
      });
    } else if (BOX_TOOLS.includes(tool) && drawingRef.current && rectStart.current) {
      const p = toPoint(e.clientX, e.clientY);
      const s = rectStart.current;
      setDraftRect({
        x: Math.min(s.x, p.x),
        y: Math.min(s.y, p.y),
        w: Math.abs(p.x - s.x),
        h: Math.abs(p.y - s.y),
      });
    }
  };

  const handleSurfacePointerUp = () => {
    if (tool === "draw" && drawingRef.current) {
      drawingRef.current = false;
      if (draftPoints && draftPoints.length > 1) {
        const id = crypto.randomUUID();
        setAnnotations((prev) => [
          ...prev,
          { id, type: "draw", points: draftPoints, color, lineWidth },
        ]);
      }
      setDraftPoints(null);
    } else if (tool === "line" && drawingRef.current) {
      drawingRef.current = false;
      // Ignore clicks without a real drag.
      if (draftLine && Math.hypot(draftLine.dx, draftLine.dy) > 2) {
        const id = crypto.randomUUID();
        setAnnotations((prev) => [...prev, { id, type: "line", ...draftLine, color, lineWidth }]);
        setSelectedId(id);
      }
      setDraftLine(null);
    } else if (BOX_TOOLS.includes(tool) && drawingRef.current) {
      drawingRef.current = false;
      if (draftRect && draftRect.w > 2 && draftRect.h > 2) {
        const id = crypto.randomUUID();
        if (tool === "highlight") {
          setAnnotations((prev) => [
            ...prev,
            { id, type: "highlight", ...draftRect, color, opacity: 0.4 },
          ]);
        } else {
          setAnnotations((prev) => [
            ...prev,
            { id, type: tool as "rect" | "ellipse", ...draftRect, color, lineWidth, fill },
          ]);
        }
        setSelectedId(id);
      }
      setDraftRect(null);
      rectStart.current = null;
    }
  };

  // --- Moving existing annotations (select mode) ---

  const beginDrag = (e: React.PointerEvent, a: Annotation) => {
    if (tool !== "select") return;
    e.stopPropagation();
    setSelectedId(a.id);
    if (a.type === "draw") return; // freehand paths are not draggable
    (e.target as Element).setPointerCapture?.(e.pointerId);
    dragRef.current = {
      id: a.id,
      key: `drag:${crypto.randomUUID()}`,
      startX: e.clientX,
      startY: e.clientY,
      origX: a.x,
      origY: a.y,
    };
  };

  const handleDragMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = (e.clientX - d.startX) / scale;
    const dy = (e.clientY - d.startY) / scale;
    updateAnnotation(d.id, { x: d.origX + dx, y: d.origY + dy } as Partial<Annotation>, d.key);
  };

  const endDrag = () => {
    dragRef.current = null;
  };

  // --- Signature pad ---

  const sigPos = (e: React.PointerEvent) => {
    const c = sigCanvasRef.current;
    if (!c) return { x: 0, y: 0 };
    const r = c.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * c.width, y: ((e.clientY - r.top) / r.height) * c.height };
  };

  const handleSigDown = (e: React.PointerEvent) => {
    const c = sigCanvasRef.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    sigDrawing.current = true;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const { x, y } = sigPos(e);
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 2.5;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(x, y);
  };

  const handleSigMove = (e: React.PointerEvent) => {
    if (!sigDrawing.current) return;
    const ctx = sigCanvasRef.current?.getContext("2d");
    if (!ctx) return;
    const { x, y } = sigPos(e);
    ctx.lineTo(x, y);
    ctx.stroke();
  };

  const commitSignature = useCallback(() => {
    const c = sigCanvasRef.current;
    if (!c) return;
    setSignatureUrl(c.toDataURL("image/png"));
    setSignatureAspect(c.height / c.width);
    setTool("signature");
  }, []);

  const clearSignaturePad = useCallback(() => {
    const c = sigCanvasRef.current;
    const ctx = c?.getContext("2d");
    if (c && ctx) ctx.clearRect(0, 0, c.width, c.height);
  }, []);

  const handleSignatureUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      const img = new Image();
      img.onload = () => {
        setSignatureUrl(url);
        setSignatureAspect(img.height / img.width);
        setTool("signature");
      };
      img.src = url;
    };
    reader.readAsDataURL(file);
  };

  const selected = annotations.find((a) => a.id === selectedId) ?? null;
  const cursor = tool === "select" ? "default" : tool === "edittext" ? "text" : "crosshair";

  // Runs that already have a replacement are not offered again — the existing
  // annotation is the thing to edit.
  const editedRunIds = new Set(
    annotations.filter((a) => a.type === "edit").map((a) => a.runId)
  );
  const availableRuns = textRuns.filter((r) => !editedRunIds.has(r.id));

  return (
    <Modal isOpen={isOpen} toggle={onCancel} size="xl" centered scrollable>
      <ModalHeader toggle={onCancel}>Annotate — {pageLabel}</ModalHeader>
      <ModalBody>
        <div className="d-flex flex-wrap align-items-center gap-2 mb-3">
          <ButtonGroup size="sm" aria-label="History">
            <Button
              color="outline-secondary"
              onClick={undo}
              disabled={historySize.undo === 0}
              title="Undo (Ctrl Z)"
              aria-label="Undo"
            >
              ↶
            </Button>
            <Button
              color="outline-secondary"
              onClick={redo}
              disabled={historySize.redo === 0}
              title="Redo (Ctrl Shift Z / Ctrl Y)"
              aria-label="Redo"
            >
              ↷
            </Button>
          </ButtonGroup>
          <ButtonGroup size="sm">
            {(["select", "text", "edittext", "draw", "line", "rect", "ellipse", "highlight"] as Tool[]).map(
              (t) => (
                <Button
                  key={t}
                  color={tool === t ? "primary" : "outline-secondary"}
                  onClick={() => setTool(t)}
                  disabled={t === "edittext" && textRuns.length === 0}
                  title={
                    t === "edittext" && textRuns.length === 0
                      ? "No editable text found on this page"
                      : undefined
                  }
                >
                  {TOOL_LABELS[t]}
                </Button>
              )
            )}
          </ButtonGroup>
          <Label className="mb-0 d-flex align-items-center gap-1">
            <span className="text-muted small">Color</span>
            <Input
              type="color"
              value={color}
              onChange={(e) => {
                setColor(e.target.value);
                if (selected && selected.type !== "signature") {
                  updateAnnotation(selected.id, { color: e.target.value } as Partial<Annotation>);
                }
              }}
              style={{ width: "38px", height: "31px", padding: "2px" }}
            />
          </Label>
          <Label className="mb-0 d-flex align-items-center gap-1">
            <span className="text-muted small">Width</span>
            <Input
              type="number"
              min={1}
              max={20}
              value={lineWidth}
              onChange={(e) => {
                setLineWidth(Number(e.target.value));
                if (
                  selected &&
                  (selected.type === "draw" ||
                    selected.type === "line" ||
                    selected.type === "rect" ||
                    selected.type === "ellipse")
                ) {
                  updateAnnotation(selected.id, { lineWidth: Number(e.target.value) } as Partial<Annotation>);
                }
              }}
              bsSize="sm"
              style={{ width: "64px" }}
            />
          </Label>
          <Label className="mb-0 d-flex align-items-center gap-1">
            <Input
              type="checkbox"
              checked={
                selected && (selected.type === "rect" || selected.type === "ellipse")
                  ? selected.fill
                  : fill
              }
              onChange={(e) => {
                setFill(e.target.checked);
                if (selected && (selected.type === "rect" || selected.type === "ellipse")) {
                  updateAnnotation(selected.id, { fill: e.target.checked } as Partial<Annotation>, null);
                }
              }}
            />
            <span className="text-muted small">Fill</span>
          </Label>
          <Label className="mb-0 d-flex align-items-center gap-1">
            <span className="text-muted small">Font</span>
            <Input
              type="number"
              min={6}
              max={96}
              value={fontSize}
              onChange={(e) => {
                setFontSize(Number(e.target.value));
                if (selected && selected.type === "text") {
                  updateAnnotation(selected.id, { fontSize: Number(e.target.value) } as Partial<Annotation>);
                }
              }}
              bsSize="sm"
              style={{ width: "64px" }}
            />
          </Label>
          <Button
            color="outline-danger"
            size="sm"
            onClick={deleteSelected}
            disabled={!selectedId}
          >
            Delete selected
          </Button>
          <ButtonGroup size="sm" className="ms-auto" aria-label="Zoom">
            <Button
              color="outline-secondary"
              onClick={() => zoomStep(-1)}
              disabled={zoom <= MIN_ZOOM}
              title="Zoom out (Ctrl −)"
            >
              −
            </Button>
            <Button
              color="outline-secondary"
              onClick={() => applyZoom(1)}
              title="Reset zoom (Ctrl 0). Ctrl + scroll zooms around the cursor."
              style={{ minWidth: "64px" }}
            >
              {Math.round(zoom * 100)}%
            </Button>
            <Button
              color="outline-secondary"
              onClick={() => zoomStep(1)}
              disabled={zoom >= MAX_ZOOM}
              title="Zoom in (Ctrl +)"
            >
              +
            </Button>
          </ButtonGroup>
        </div>

        {selected && selected.type === "text" && (
          <div className="mb-3">
            <Label for="annTextValue" className="text-muted small mb-1">
              Selected text
            </Label>
            <Input
              id="annTextValue"
              type="text"
              value={selected.text}
              onChange={(e) => updateAnnotation(selected.id, { text: e.target.value } as Partial<Annotation>)}
            />
          </div>
        )}

        {tool === "edittext" && (
          <p className="text-muted small mb-3">
            Click a highlighted piece of text to replace it. The original glyphs
            stay in the file underneath a cover box, so this works best on a
            flat background — and it is not redaction.
          </p>
        )}

        {selected && selected.type === "edit" && (
          <div className="mb-3 p-2 rounded" style={{ background: "var(--bs-tertiary-bg)" }}>
            <div className="d-flex flex-wrap align-items-end gap-2">
              <div className="flex-grow-1" style={{ minWidth: "220px" }}>
                <Label for="editTextValue" className="text-muted small mb-1">
                  Replacement text
                </Label>
                <Input
                  id="editTextValue"
                  type="text"
                  value={selected.text}
                  onChange={(e) =>
                    updateAnnotation(selected.id, { text: e.target.value } as Partial<Annotation>)
                  }
                />
              </div>
              <div>
                <Label for="editTextFont" className="text-muted small mb-1">
                  Font
                </Label>
                <Input
                  id="editTextFont"
                  type="select"
                  bsSize="sm"
                  value={selected.fontKey}
                  onChange={(e) =>
                    updateAnnotation(selected.id, {
                      fontKey: e.target.value as EditFontKey,
                    } as Partial<Annotation>)
                  }
                >
                  {(Object.keys(EDIT_FONT_LABELS) as EditFontKey[]).map((key) => (
                    <option key={key} value={key}>
                      {EDIT_FONT_LABELS[key]}
                    </option>
                  ))}
                </Input>
              </div>
              <div>
                <Label for="editTextSize" className="text-muted small mb-1">
                  Size
                </Label>
                <Input
                  id="editTextSize"
                  type="number"
                  min={4}
                  max={96}
                  step={0.5}
                  bsSize="sm"
                  style={{ width: "80px" }}
                  value={Math.round(selected.fontSize * 10) / 10}
                  onChange={(e) =>
                    updateAnnotation(selected.id, {
                      fontSize: Number(e.target.value),
                    } as Partial<Annotation>)
                  }
                />
              </div>
              <div>
                <Label for="editTextBg" className="text-muted small mb-1">
                  Cover
                </Label>
                <Input
                  id="editTextBg"
                  type="color"
                  value={selected.bgColor}
                  onChange={(e) =>
                    updateAnnotation(selected.id, { bgColor: e.target.value } as Partial<Annotation>)
                  }
                  style={{ width: "38px", height: "31px", padding: "2px" }}
                />
              </div>
              <Button
                color="outline-secondary"
                size="sm"
                disabled={selected.text === selected.original}
                onClick={() =>
                  updateAnnotation(selected.id, { text: selected.original } as Partial<Annotation>, null)
                }
              >
                Restore original
              </Button>
            </div>
            {winAnsiUnsupported(selected.text).length > 0 && (
              <p className="text-warning small mb-0 mt-2">
                The standard PDF fonts cannot draw{" "}
                <strong>{winAnsiUnsupported(selected.text).join(" ")}</strong> — remove those
                characters or the export will fail.
              </p>
            )}
          </div>
        )}

        {renderError && <p className="text-danger">{renderError}</p>}

        {/* Scroll viewport: a zoomed page scrolls here instead of stretching the
            modal. `margin: 0 auto` (not flex centering) keeps the left edge
            reachable when the page is wider than the viewport. */}
        <div
          ref={viewportRef}
          style={{
            overflow: "auto",
            maxHeight: "70vh",
            padding: "8px",
            background: zoom > 1 ? "var(--bs-tertiary-bg)" : undefined,
            borderRadius: "4px",
          }}
        >
          <div
            ref={surfaceRef}
            onPointerDown={handleSurfacePointerDown}
            onPointerMove={(e) => {
              handleSurfacePointerMove(e);
              handleDragMove(e);
            }}
            onPointerUp={() => {
              handleSurfacePointerUp();
              endDrag();
            }}
            style={{
              position: "relative",
              lineHeight: 0,
              cursor,
              touchAction: "none",
              boxShadow: "0 0 8px rgba(0,0,0,0.4)",
              width: "fit-content",
              margin: "0 auto",
            }}
          >
            <canvas
              ref={canvasRef}
              style={{
                display: "block",
                // Sized from the live scale so layout (and pointer mapping)
                // follows zoom instantly, before the sharper bitmap arrives.
                width: pageSize ? pageSize.w * scale : undefined,
                height: pageSize ? pageSize.h * scale : undefined,
              }}
            />
            {isRendering && (
              <div
                className="d-flex align-items-center justify-content-center gap-2"
                style={{ position: "absolute", inset: 0, background: "var(--bs-tertiary-bg)" }}
              >
                <Spinner size="sm" color="primary" />
                <span className="text-muted">Rendering…</span>
              </div>
            )}

            {/* Every annotation is rendered in creation order with an explicit
                z-index so freehand strokes and shapes drawn over earlier text,
                signatures or other annotations always appear on top — matching
                the order pdf-lib paints them on export. */}
            {annotations.map((a, index) => {
              const vectorEvents: React.CSSProperties = {
                pointerEvents: tool === "select" ? "auto" : "none",
              };
              const isSel = selectedId === a.id;

              if (a.type === "text") {
                return (
                  <div
                    key={a.id}
                    onPointerDown={(e) => beginDrag(e, a)}
                    style={{
                      position: "absolute",
                      zIndex: index + 1,
                      left: a.x * scale,
                      top: a.y * scale,
                      color: a.color,
                      fontSize: a.fontSize * scale,
                      lineHeight: 1,
                      whiteSpace: "pre",
                      fontFamily: "Helvetica, Arial, sans-serif",
                      pointerEvents: tool === "select" ? "auto" : "none",
                      cursor: tool === "select" ? "move" : cursor,
                      outline: isSel ? "1px dashed #0d6efd" : "none",
                    }}
                  >
                    {a.text || " "}
                  </div>
                );
              }

              if (a.type === "edit") {
                const css = EDIT_FONT_CSS[a.fontKey];
                return (
                  <div
                    key={a.id}
                    onPointerDown={(e) => beginDrag(e, a)}
                    style={{
                      position: "absolute",
                      zIndex: index + 1,
                      left: a.x * scale,
                      top: a.y * scale,
                      width: a.w * scale,
                      height: a.h * scale,
                      background: a.bgColor,
                      pointerEvents: tool === "select" ? "auto" : "none",
                      cursor: tool === "select" ? "move" : cursor,
                      outline: isSel ? "1px dashed #0d6efd" : "none",
                    }}
                  >
                    {/* Positioned so the text sits on the original baseline,
                        matching how pdf-lib draws it on export. */}
                    <span
                      style={{
                        position: "absolute",
                        left: 0,
                        top: (a.baselineOffset - a.fontSize) * scale,
                        fontSize: a.fontSize * scale,
                        lineHeight: 1,
                        color: a.color,
                        whiteSpace: "pre",
                        ...css,
                      }}
                    >
                      {a.text}
                    </span>
                  </div>
                );
              }

              if (a.type === "signature") {
                return (
                  <img
                    key={a.id}
                    src={a.dataUrl}
                    alt="signature"
                    draggable={false}
                    onPointerDown={(e) => beginDrag(e, a)}
                    style={{
                      position: "absolute",
                      zIndex: index + 1,
                      left: a.x * scale,
                      top: a.y * scale,
                      width: a.w * scale,
                      height: a.h * scale,
                      pointerEvents: tool === "select" ? "auto" : "none",
                      cursor: tool === "select" ? "move" : cursor,
                      outline: isSel ? "1px dashed #0d6efd" : "none",
                    }}
                  />
                );
              }

              // Vector annotations (draw / highlight / rect / ellipse) each live
              // in their own full-surface SVG so they can be layered by z-index.
              return (
                <svg
                  key={a.id}
                  width="100%"
                  height="100%"
                  style={{ position: "absolute", inset: 0, zIndex: index + 1, pointerEvents: "none" }}
                >
                  {a.type === "highlight" ? (
                    <rect
                      x={a.x * scale}
                      y={a.y * scale}
                      width={a.w * scale}
                      height={a.h * scale}
                      fill={a.color}
                      fillOpacity={a.opacity}
                      stroke={isSel ? "#0d6efd" : "none"}
                      strokeWidth={isSel ? 2 : 0}
                      style={vectorEvents}
                      onPointerDown={(e) => beginDrag(e, a)}
                    />
                  ) : a.type === "draw" ? (
                    <polyline
                      points={a.points.map((p) => `${p.x * scale},${p.y * scale}`).join(" ")}
                      fill="none"
                      stroke={a.color}
                      strokeWidth={a.lineWidth * scale}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      opacity={isSel ? 0.7 : 1}
                      style={vectorEvents}
                      onPointerDown={(e) => beginDrag(e, a)}
                    />
                  ) : a.type === "line" ? (
                    <g style={vectorEvents} onPointerDown={(e) => beginDrag(e, a)}>
                      <line
                        x1={a.x * scale}
                        y1={a.y * scale}
                        x2={(a.x + a.dx) * scale}
                        y2={(a.y + a.dy) * scale}
                        stroke={a.color}
                        strokeWidth={a.lineWidth * scale}
                        strokeLinecap="round"
                        strokeDasharray={isSel ? `${6 * scale} ${4 * scale}` : undefined}
                      />
                      {/* Invisible wider stroke so thin lines are easy to grab. */}
                      <line
                        x1={a.x * scale}
                        y1={a.y * scale}
                        x2={(a.x + a.dx) * scale}
                        y2={(a.y + a.dy) * scale}
                        stroke="transparent"
                        strokeWidth={Math.max(12, a.lineWidth * scale + 8)}
                        strokeLinecap="round"
                        style={{ cursor: tool === "select" ? "move" : undefined }}
                      />
                    </g>
                  ) : a.type === "rect" ? (
                    <rect
                      x={a.x * scale}
                      y={a.y * scale}
                      width={a.w * scale}
                      height={a.h * scale}
                      fill={a.fill ? a.color : "none"}
                      stroke={a.color}
                      strokeWidth={a.lineWidth * scale}
                      strokeDasharray={isSel ? "4 3" : undefined}
                      style={vectorEvents}
                      onPointerDown={(e) => beginDrag(e, a)}
                    />
                  ) : (
                    <ellipse
                      cx={(a.x + a.w / 2) * scale}
                      cy={(a.y + a.h / 2) * scale}
                      rx={(a.w / 2) * scale}
                      ry={(a.h / 2) * scale}
                      fill={a.fill ? a.color : "none"}
                      stroke={a.color}
                      strokeWidth={a.lineWidth * scale}
                      strokeDasharray={isSel ? "4 3" : undefined}
                      style={vectorEvents}
                      onPointerDown={(e) => beginDrag(e, a)}
                    />
                  )}
                </svg>
              );
            })}

            {/* In-progress drafts always render on top while drawing. */}
            <svg
              width="100%"
              height="100%"
              style={{ position: "absolute", inset: 0, zIndex: annotations.length + 1, pointerEvents: "none" }}
            >
              {draftRect &&
                (tool === "highlight" ? (
                  <rect
                    x={draftRect.x * scale}
                    y={draftRect.y * scale}
                    width={draftRect.w * scale}
                    height={draftRect.h * scale}
                    fill={color}
                    fillOpacity={0.4}
                  />
                ) : tool === "ellipse" ? (
                  <ellipse
                    cx={(draftRect.x + draftRect.w / 2) * scale}
                    cy={(draftRect.y + draftRect.h / 2) * scale}
                    rx={(draftRect.w / 2) * scale}
                    ry={(draftRect.h / 2) * scale}
                    fill={fill ? color : "none"}
                    stroke={color}
                    strokeWidth={lineWidth * scale}
                  />
                ) : (
                  <rect
                    x={draftRect.x * scale}
                    y={draftRect.y * scale}
                    width={draftRect.w * scale}
                    height={draftRect.h * scale}
                    fill={fill ? color : "none"}
                    stroke={color}
                    strokeWidth={lineWidth * scale}
                  />
                ))}
              {draftLine && (
                <line
                  x1={draftLine.x * scale}
                  y1={draftLine.y * scale}
                  x2={(draftLine.x + draftLine.dx) * scale}
                  y2={(draftLine.y + draftLine.dy) * scale}
                  stroke={color}
                  strokeWidth={lineWidth * scale}
                  strokeLinecap="round"
                />
              )}
              {draftPoints && draftPoints.length > 1 && (
                <polyline
                  points={draftPoints.map((p) => `${p.x * scale},${p.y * scale}`).join(" ")}
                  fill="none"
                  stroke={color}
                  strokeWidth={lineWidth * scale}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
            </svg>

            {/* Click targets for the existing page text, on top of everything
                else so a run can still be picked where annotations overlap. */}
            {tool === "edittext" &&
              availableRuns.map((run) => (
                <div
                  key={run.id}
                  title={run.str}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    startEditRun(run);
                  }}
                  style={{
                    position: "absolute",
                    zIndex: annotations.length + 2,
                    left: run.x * scale,
                    top: run.y * scale,
                    width: run.w * scale,
                    height: run.h * scale,
                    background: "rgba(13,110,253,0.12)",
                    outline: "1px solid rgba(13,110,253,0.5)",
                    cursor: "text",
                  }}
                />
              ))}
          </div>
        </div>

        {/* Signature capture */}
        <div className="mt-3 border-top pt-3">
          <div className="d-flex flex-wrap align-items-start gap-3">
            <div>
              <Label className="text-muted small d-block mb-1">Draw a signature</Label>
              <canvas
                ref={sigCanvasRef}
                width={300}
                height={120}
                onPointerDown={handleSigDown}
                onPointerMove={handleSigMove}
                onPointerUp={() => (sigDrawing.current = false)}
                style={{
                  background: "#ffffff",
                  border: "1px solid var(--bs-border-color)",
                  borderRadius: "4px",
                  touchAction: "none",
                  cursor: "crosshair",
                }}
              />
              <div className="d-flex gap-2 mt-2">
                <Button color="primary" size="sm" onClick={commitSignature}>
                  Use signature
                </Button>
                <Button color="outline-secondary" size="sm" onClick={clearSignaturePad}>
                  Clear pad
                </Button>
              </div>
            </div>
            <div>
              <Label for="sigUpload" className="text-muted small d-block mb-1">
                …or upload an image
              </Label>
              <Input id="sigUpload" type="file" accept="image/png,image/jpeg" bsSize="sm" onChange={handleSignatureUpload} />
              {signatureUrl && (
                <div className="mt-2 d-flex align-items-center gap-2">
                  <img
                    src={signatureUrl}
                    alt="signature preview"
                    style={{ maxHeight: "40px", background: "#fff", border: "1px solid var(--bs-border-color)" }}
                  />
                  <span className="text-muted small">
                    Ready — pick the <strong>Signature</strong> tool, then click the page.
                  </span>
                  <Button
                    color={tool === "signature" ? "primary" : "outline-secondary"}
                    size="sm"
                    onClick={() => setTool("signature")}
                  >
                    Signature tool
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      </ModalBody>
      <ModalFooter>
        <Button color="outline-secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button color="primary" onClick={() => onSave(annotations)}>
          Apply annotations
        </Button>
      </ModalFooter>
    </Modal>
  );
};
