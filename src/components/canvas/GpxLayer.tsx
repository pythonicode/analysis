import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Circle, Group, Layer, Line, Shape } from 'react-konva'
import type { KonvaEventObject } from 'konva/lib/Node'
import type { Context } from 'konva/lib/Context'
import { useAppStore } from '../../store'
import {
  alignTrack,
  nearestVertex,
  warpPoints,
  type TrackGeometry,
} from '../../utils/warp'
import { resolveGpxStrokeWidth } from '../../utils/gpx'
import {
  computeHrSeries,
  computePaceSeries,
  defaultHrScale,
  defaultPaceScale,
  hasTrackHeartRate,
  hasTrackTiming,
  hrToColor,
  paceToColor,
} from '../../utils/gpxMetrics'
import type { GpxTrack } from '../../types'
import type { LayoutMode } from '../../hooks/useLayoutMode'
import MapRotationGroup from './MapRotationGroup'
import { getMapPointer } from '../../utils/mapPointer'

const LONG_PRESS_MS = 500

interface HeatRun {
  color: string
  /** Inclusive vertex index in the polyline being drawn. */
  start: number
  end: number
}

/** Consecutive vertices that share a quantized color, as one stroke each. */
function buildHeatRuns(
  vertexCount: number,
  colorAt: (vertexIndex: number) => string,
): HeatRun[] {
  if (vertexCount < 2) return []
  const runs: HeatRun[] = []
  let start = 0
  let color = colorAt(1)
  for (let i = 2; i < vertexCount; i++) {
    const next = colorAt(i)
    if (next !== color) {
      runs.push({ color, start, end: i - 1 })
      color = next
      start = i - 1
    }
  }
  runs.push({ color, start, end: vertexCount - 1 })
  return runs
}

/** Viewport-sized buffer so heat-map segments flatten before opacity is applied. */
let heatMapScratch: HTMLCanvasElement | null = null

function getHeatMapScratch(
  width: number,
  height: number,
): HTMLCanvasElement | null {
  if (width < 1 || height < 1) return null
  if (!heatMapScratch) {
    heatMapScratch = document.createElement('canvas')
  }
  if (heatMapScratch.width !== width || heatMapScratch.height !== height) {
    heatMapScratch.width = width
    heatMapScratch.height = height
  }
  return heatMapScratch
}

function Track({
  track,
  adjustMode,
  strokeWidth,
  pinRadius,
  isTouch,
  viewportScale,
}: {
  track: GpxTrack
  adjustMode: boolean
  strokeWidth: number
  pinRadius: number
  isTouch: boolean
  viewportScale: number
}) {
  const updateTrack = useAppStore((s) => s.updateTrack)
  /** Track geometry while a pin is being dragged; committed on release */
  const [dragGeometry, setDragGeometry] = useState<TrackGeometry | null>(null)
  const longPressTimerRef = useRef<number | null>(null)
  const longPressIndexRef = useRef<number | null>(null)
  const dragRafRef = useRef<number | null>(null)
  const pendingRef = useRef<TrackGeometry | null>(null)

  const geometry = dragGeometry ?? track
  const { points, anchors, aligned } = geometry
  const warped = useMemo(
    () => warpPoints(points, anchors, aligned),
    [points, anchors, aligned],
  )

  useEffect(() => {
    return () => {
      if (dragRafRef.current != null) {
        cancelAnimationFrame(dragRafRef.current)
      }
    }
  }, [])

  const paceMode =
    track.lineStyle === 'pace' && hasTrackTiming(track)
  const hrMode =
    track.lineStyle === 'hr' && hasTrackHeartRate(track)
  const heatMapMode = paceMode || hrMode

  const { samples: paceSamples } = useMemo(
    () => (paceMode ? computePaceSeries(track) : { samples: [] }),
    [paceMode, track],
  )

  const { samples: hrSamples } = useMemo(
    () => (hrMode ? computeHrSeries(track) : { samples: [] }),
    [hrMode, track],
  )

  const paceScale = useMemo(() => {
    if (!paceMode) return null
    if (
      track.paceScaleMin != null &&
      track.paceScaleMax != null &&
      track.paceScaleMin < track.paceScaleMax
    ) {
      return { min: track.paceScaleMin, max: track.paceScaleMax }
    }
    return defaultPaceScale(track)
  }, [paceMode, track])

  const hrScale = useMemo(() => {
    if (!hrMode) return null
    if (
      track.hrScaleMin != null &&
      track.hrScaleMax != null &&
      track.hrScaleMin < track.hrScaleMax
    ) {
      return { min: track.hrScaleMin, max: track.hrScaleMax }
    }
    return defaultHrScale(track)
  }, [hrMode, track])

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
    longPressIndexRef.current = null
  }

  const addAnchorAtPointer = (e: KonvaEventObject<MouseEvent | TouchEvent>) => {
    if (!adjustMode) return
    if ('button' in e.evt && e.evt.button !== 0) return
    const stage = e.target.getStage()
    const pos = stage ? getMapPointer(stage) : null
    if (!pos) return
    const vertex = nearestVertex(warped, pos).index
    // From the third pin on, edits are local: bake the overall alignment first
    const base = track.anchors.length >= 2 ? alignTrack(track) : track
    const source = {
      x: base.points[vertex * 2],
      y: base.points[vertex * 2 + 1],
    }
    const duplicate = base.anchors.some(
      (a) => a.source.x === source.x && a.source.y === source.y,
    )
    if (duplicate) return
    const target = { x: warped[vertex * 2], y: warped[vertex * 2 + 1] }
    updateTrack(track.id, {
      points: base.points,
      aligned: base.aligned,
      anchors: [...base.anchors, { source, target }],
    })
  }

  /** The track's geometry, ready for a pin to be moved or removed. */
  const editableGeometry = (): TrackGeometry =>
    track.anchors.length >= 3 ? alignTrack(track) : track

  const withPinAt = (
    base: TrackGeometry,
    index: number,
    e: KonvaEventObject<DragEvent>,
  ): TrackGeometry => ({
    points: base.points,
    aligned: base.aligned,
    anchors: base.anchors.map((a, i) =>
      i === index ? { ...a, target: { x: e.target.x(), y: e.target.y() } } : a,
    ),
  })

  const movePin = (index: number, e: KonvaEventObject<DragEvent>) => {
    pendingRef.current = withPinAt(
      pendingRef.current ?? editableGeometry(),
      index,
      e,
    )
    if (dragRafRef.current != null) return
    dragRafRef.current = requestAnimationFrame(() => {
      dragRafRef.current = null
      const pending = pendingRef.current
      if (pending) setDragGeometry(pending)
    })
  }

  const commitPin = (index: number, e: KonvaEventObject<DragEvent>) => {
    if (dragRafRef.current != null) {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = null
    }
    const next = withPinAt(
      pendingRef.current ?? editableGeometry(),
      index,
      e,
    )
    pendingRef.current = null
    setDragGeometry(null)
    updateTrack(track.id, {
      points: next.points,
      aligned: next.aligned,
      anchors: next.anchors,
    })
  }

  const removePin = (index: number) => {
    setDragGeometry(null)
    const base = editableGeometry()
    const remaining = base.anchors.filter((_, i) => i !== index)
    updateTrack(track.id, {
      points: base.points,
      // With no pins left, the next two set the overall alignment again
      aligned: remaining.length > 0 && base.aligned,
      anchors: remaining,
    })
  }

  const handlePinContextMenu = (
    index: number,
    e: KonvaEventObject<PointerEvent>,
  ) => {
    e.evt.preventDefault()
    if (!adjustMode) return
    removePin(index)
  }

  const startLongPress = (index: number) => {
    if (!isTouch || !adjustMode) return
    clearLongPress()
    longPressIndexRef.current = index
    longPressTimerRef.current = window.setTimeout(() => {
      removePin(index)
      longPressTimerRef.current = null
    }, LONG_PRESS_MS)
  }

  const hitRadius = isTouch ? Math.max(pinRadius, 20) : pinRadius
  const borderWidth = 2 / Math.max(viewportScale, 0.001)
  const outlineWidth = strokeWidth + borderWidth

  const heatRuns = useMemo(() => {
    if (!heatMapMode) return []
    const vertexCount = warped.length / 2
    return buildHeatRuns(vertexCount, (index) => {
      if (paceMode && paceScale) {
        return paceToColor(
          paceSamples[index]?.paceMinPerKm ?? null,
          paceScale.min,
          paceScale.max,
        )
      }
      if (hrMode && hrScale) {
        return hrToColor(
          hrSamples[index]?.hrBpm ?? null,
          hrScale.min,
          hrScale.max,
        )
      }
      return '#9ca3af'
    })
  }, [
    heatMapMode,
    warped,
    paceMode,
    paceScale,
    paceSamples,
    hrMode,
    hrScale,
    hrSamples,
  ])

  const heatSignature = useMemo(
    () => heatRuns.map((run) => `${run.color}:${run.end}`).join('|'),
    [heatRuns],
  )

  const paintRef = useRef({
    warped,
    heatRuns,
    outlineWidth,
    strokeWidth,
    opacity: track.opacity,
  })
  paintRef.current = {
    warped,
    heatRuns,
    outlineWidth,
    strokeWidth,
    opacity: track.opacity,
  }

  const drawHeatMapStroke = useCallback((context: Context) => {
    const ctx = context._context
    const scratch = getHeatMapScratch(ctx.canvas.width, ctx.canvas.height)
    const octx = scratch?.getContext('2d')
    if (!scratch || !octx) return

    const paint = paintRef.current
    const points = paint.warped
    const n = points.length / 2
    if (n < 2) return

    octx.setTransform(1, 0, 0, 1, 0, 0)
    octx.clearRect(0, 0, scratch.width, scratch.height)
    octx.setTransform(ctx.getTransform())
    octx.globalAlpha = 1
    octx.lineCap = 'round'
    octx.lineJoin = 'round'

    octx.lineWidth = paint.outlineWidth
    octx.strokeStyle = '#000000'
    octx.beginPath()
    octx.moveTo(points[0]!, points[1]!)
    for (let i = 1; i < n; i++) {
      octx.lineTo(points[i * 2]!, points[i * 2 + 1]!)
    }
    octx.stroke()

    octx.lineWidth = paint.strokeWidth
    for (const run of paint.heatRuns) {
      octx.strokeStyle = run.color
      octx.beginPath()
      octx.moveTo(points[run.start * 2]!, points[run.start * 2 + 1]!)
      for (let i = run.start + 1; i <= run.end; i++) {
        octx.lineTo(points[i * 2]!, points[i * 2 + 1]!)
      }
      octx.stroke()
    }

    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.globalAlpha = paint.opacity
    ctx.drawImage(scratch, 0, 0)
    ctx.restore()
  }, [])

  return (
    <Group>
      {heatMapMode ? (
        <>
          <Line
            points={warped}
            stroke="#000000"
            strokeWidth={outlineWidth}
            hitStrokeWidth={strokeWidth * 5}
            lineCap="round"
            lineJoin="round"
            opacity={0}
            listening={adjustMode}
            onClick={addAnchorAtPointer}
            onTap={addAnchorAtPointer}
          />
          <Shape
            sceneFunc={drawHeatMapStroke}
            strokeWidth={outlineWidth}
            fill={heatSignature}
            listening={false}
            perfectDrawEnabled={false}
          />
        </>
      ) : (
        <Line
          points={warped}
          stroke={track.color}
          strokeWidth={strokeWidth}
          hitStrokeWidth={strokeWidth * 5}
          lineCap="round"
          lineJoin="round"
          opacity={track.opacity}
          listening={adjustMode}
          onClick={addAnchorAtPointer}
          onTap={addAnchorAtPointer}
        />
      )}
      {adjustMode &&
        anchors.map((anchor, index) => (
          <Group
            // eslint-disable-next-line react/no-array-index-key
            key={index}
            x={anchor.target.x}
            y={anchor.target.y}
            draggable
            onDragStart={clearLongPress}
            onDragMove={(e) => movePin(index, e)}
            onDragEnd={(e) => commitPin(index, e)}
            onContextMenu={(e) => handlePinContextMenu(index, e)}
            onDblClick={() => removePin(index)}
            onDblTap={() => removePin(index)}
            onPointerDown={() => startLongPress(index)}
            onPointerUp={clearLongPress}
            onPointerLeave={clearLongPress}
          >
            <Circle
              radius={hitRadius}
              fill="#ffffff"
              stroke={track.color}
              strokeWidth={hitRadius * 0.45}
              shadowColor="#000000"
              shadowBlur={hitRadius * 0.6}
              shadowOpacity={0.35}
            />
            <Circle
              radius={hitRadius * 0.3}
              fill={track.color}
              listening={false}
            />
          </Group>
        ))}
    </Group>
  )
}

function GpxLayer({
  layoutMode,
}: {
  layoutMode: LayoutMode
}) {
  const tracks = useAppStore((s) => s.tracks)
  const mapImage = useAppStore((s) => s.mapImage)
  const activeTool = useAppStore((s) => s.activeTool)
  const viewportScale = useAppStore((s) => s.viewport.scale)

  const adjustMode = activeTool === 'gpx'
  const isTouch = layoutMode === 'touch'
  const pinRadius = (isTouch ? 11 : 9) / viewportScale

  return (
    <Layer>
      <MapRotationGroup>
        {tracks.map((track) => (
          <Track
            key={track.id}
            track={track}
            adjustMode={adjustMode}
            strokeWidth={resolveGpxStrokeWidth(track, mapImage)}
            pinRadius={pinRadius}
            isTouch={isTouch}
            viewportScale={viewportScale}
          />
        ))}
      </MapRotationGroup>
    </Layer>
  )
}

export default memo(GpxLayer)
