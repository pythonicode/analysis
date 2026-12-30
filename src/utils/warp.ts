import type { GpxAnchor, GpxTrack, Point } from '../types'

/*
 * GPX pin adjustment.
 *
 * A warped vertex is  A(p) + d(s):
 *  - A is a similarity transform (move, rotate, uniform scale) used to line the
 *    whole track up with the map. It comes from the first pins.
 *  - d(s) is each pin's remaining offset, interpolated linearly by distance
 *    along the track. A pin therefore only affects the track up to its
 *    neighbouring pins (the ends of the track follow the first and last pin).
 *
 * Once a track has a third pin, A is baked into its points (`aligned`), so no
 * later pin edit can move anything beyond the neighbouring pins. Linear
 * interpolation also means that adding a pin never moves the track.
 */

/** The parts of a track that pin editing reads and writes. */
export type TrackGeometry = Pick<GpxTrack, 'points' | 'anchors' | 'aligned'>

/** Pins closer together than this fraction of the track's size cannot set rotation or scale. */
const MIN_SPREAD_FRACTION = 0.05

/** z -> (ar + i*ai) * z + (tx + i*ty) */
interface Similarity {
  ar: number
  ai: number
  tx: number
  ty: number
}

const IDENTITY: Similarity = { ar: 1, ai: 0, tx: 0, ty: 0 }

function applyTo(t: Similarity, x: number, y: number): Point {
  return { x: t.ar * x - t.ai * y + t.tx, y: t.ai * x + t.ar * y + t.ty }
}

function boundingDiagonal(points: number[]): number {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < points.length; i += 2) {
    minX = Math.min(minX, points[i])
    maxX = Math.max(maxX, points[i])
    minY = Math.min(minY, points[i + 1])
    maxY = Math.max(maxY, points[i + 1])
  }
  return Math.hypot(maxX - minX, maxY - minY) || 0
}

/**
 * Least-squares similarity from pin sources to targets. Exact for two pins.
 * Falls back to a pure translation for one pin, or when the pins sit so close
 * together (e.g. start and finish of a loop) that rotation and scale would be
 * wildly unstable.
 */
function fitSimilarity(points: number[], anchors: GpxAnchor[]): Similarity {
  const n = anchors.length
  let sx = 0
  let sy = 0
  let tx = 0
  let ty = 0
  for (const { source, target } of anchors) {
    sx += source.x / n
    sy += source.y / n
    tx += target.x / n
    ty += target.y / n
  }

  let denom = 0
  let re = 0
  let im = 0
  for (const { source, target } of anchors) {
    const ux = source.x - sx
    const uy = source.y - sy
    const vx = target.x - tx
    const vy = target.y - ty
    denom += ux * ux + uy * uy
    re += ux * vx + uy * vy
    im += ux * vy - uy * vx
  }

  const spread = Math.sqrt(denom / n)
  let ar = 1
  let ai = 0
  if (n > 1 && spread > boundingDiagonal(points) * MIN_SPREAD_FRACTION) {
    ar = re / denom
    ai = im / denom
    // Targets dragged onto one spot would collapse the track to a point
    if (Math.hypot(ar, ai) < 1e-3) {
      ar = 1
      ai = 0
    }
  }
  return { ar, ai, tx: tx - (ar * sx - ai * sy), ty: ty - (ai * sx + ar * sy) }
}

interface PinOffset {
  vertex: number
  dx: number
  dy: number
}

/** Each pin's vertex and what is left to correct after the transform, in track order. */
function pinOffsets(
  points: number[],
  anchors: GpxAnchor[],
  transform: Similarity,
): PinOffset[] {
  const byVertex = new Map<number, PinOffset>()
  for (const { source, target } of anchors) {
    const vertex = nearestVertex(points, source).index
    const moved = applyTo(transform, source.x, source.y)
    byVertex.set(vertex, {
      vertex,
      dx: target.x - moved.x,
      dy: target.y - moved.y,
    })
  }
  return [...byVertex.values()].sort((a, b) => a.vertex - b.vertex)
}

/** Distance along the polyline at every vertex. */
function arcLengths(points: number[]): number[] {
  const out = [0]
  for (let i = 2; i < points.length; i += 2) {
    out.push(
      out[out.length - 1] +
        Math.hypot(points[i] - points[i - 2], points[i + 1] - points[i - 1]),
    )
  }
  return out
}

/**
 * Warps a flattened polyline so that every pinned vertex lands on its target.
 * With two pins on an unaligned track this is a plain move/rotate/scale.
 */
export function warpPoints(
  points: number[],
  anchors: GpxAnchor[],
  aligned = false,
): number[] {
  if (anchors.length === 0) return points

  const transform = aligned ? IDENTITY : fitSimilarity(points, anchors)
  const pins = pinOffsets(points, anchors, transform)
  const lengths = arcLengths(points)

  const out = new Array<number>(points.length)
  let next = 0 // first pin at or after the current vertex
  for (let v = 0; v < points.length / 2; v++) {
    while (next < pins.length && pins[next].vertex < v) next++
    const after = pins[Math.min(next, pins.length - 1)]
    const before = pins[Math.max(0, next - 1)]
    const span = lengths[after.vertex] - lengths[before.vertex]
    const u =
      span > 0
        ? Math.min(1, Math.max(0, (lengths[v] - lengths[before.vertex]) / span))
        : 1
    const moved = applyTo(transform, points[v * 2], points[v * 2 + 1])
    out[v * 2] = moved.x + before.dx + (after.dx - before.dx) * u
    out[v * 2 + 1] = moved.y + before.dy + (after.dy - before.dy) * u
  }
  return out
}

/**
 * Bakes the current move/rotate/scale into the track so that later pin edits
 * are purely local. The rendered track does not change.
 */
export function alignTrack(track: TrackGeometry): TrackGeometry {
  if (track.aligned || track.anchors.length === 0) return track
  const transform = fitSimilarity(track.points, track.anchors)
  const points = new Array<number>(track.points.length)
  for (let i = 0; i < points.length; i += 2) {
    const p = applyTo(transform, track.points[i], track.points[i + 1])
    points[i] = p.x
    points[i + 1] = p.y
  }
  const anchors = track.anchors.map(({ source, target }) => ({
    source: applyTo(transform, source.x, source.y),
    target,
  }))
  return { points, anchors, aligned: true }
}

/** Index of the polyline vertex closest to `p`, with its coordinates. */
export function nearestVertex(
  points: number[],
  p: Point,
): { index: number; x: number; y: number } {
  let best = 0
  let bestDist = Infinity
  for (let i = 0; i < points.length; i += 2) {
    const d = (points[i] - p.x) ** 2 + (points[i + 1] - p.y) ** 2
    if (d < bestDist) {
      bestDist = d
      best = i / 2
    }
  }
  return { index: best, x: points[best * 2], y: points[best * 2 + 1] }
}
