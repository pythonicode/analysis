import { describe, expect, it } from 'vitest'
import { alignTrack, warpPoints } from './warp'
import type { GpxAnchor } from '../types'

/** A closed, wiggly 800-vertex course: start and finish nearly coincide. */
const COUNT = 800
const course: number[] = []
for (let i = 0; i < COUNT; i++) {
  const a = (i / COUNT) * Math.PI * 2
  course.push(1000 + 800 * Math.cos(a), 800 + 500 * Math.sin(a) + 60 * Math.sin(a * 9))
}

const at = (points: number[], v: number) => ({ x: points[v * 2], y: points[v * 2 + 1] })
const pin = (v: number, dx = 0, dy = 0): GpxAnchor => ({
  source: at(course, v),
  target: { x: course[v * 2] + dx, y: course[v * 2 + 1] + dy },
})
const distance = (a: number[], b: number[], v: number) =>
  Math.hypot(a[v * 2] - b[v * 2], a[v * 2 + 1] - b[v * 2 + 1])
const maxDistance = (a: number[], b: number[]) =>
  Math.max(...Array.from({ length: COUNT }, (_, v) => distance(a, b, v)))

function expectOnTarget(warped: number[], anchor: GpxAnchor, v: number) {
  expect(warped[v * 2]).toBeCloseTo(anchor.target.x, 6)
  expect(warped[v * 2 + 1]).toBeCloseTo(anchor.target.y, 6)
}

describe('warpPoints', () => {
  it('translates with one pin', () => {
    const out = warpPoints(course, [pin(100, 30, -20)])
    expect(out[0]).toBeCloseTo(course[0] + 30)
    expect(out[1]).toBeCloseTo(course[1] - 20)
  })

  it('moves, rotates and scales the whole track with two pins', () => {
    // Targets are the sources rotated 90 degrees and doubled
    const turn = (p: { x: number; y: number }) => ({ x: -2 * p.y, y: 2 * p.x })
    const anchors = [0, 300].map((v) => ({ source: at(course, v), target: turn(at(course, v)) }))
    const out = warpPoints(course, anchors)
    for (const v of [50, 450, 700]) {
      expect(out[v * 2]).toBeCloseTo(turn(at(course, v)).x, 6)
      expect(out[v * 2 + 1]).toBeCloseTo(turn(at(course, v)).y, 6)
    }
  })

  it('puts every pinned vertex exactly on its target', () => {
    const pins = [pin(50, 10, 5), pin(200, -40, 15), pin(400, 25, 60), pin(650, -5, -30)]
    const out = warpPoints(course, pins)
    ;[50, 200, 400, 650].forEach((v, i) => expectOnTarget(out, pins[i], v))
  })

  it('only changes the track between the neighbouring pins', () => {
    const vertices = [0, 200, 400, 600]
    const still = warpPoints(course, vertices.map((v) => pin(v)), true)
    const moved = warpPoints(
      course,
      vertices.map((v) => (v === 200 ? pin(v, 80, 40) : pin(v))),
      true,
    )
    for (let v = 400; v < COUNT; v++) expect(distance(still, moved, v)).toBe(0)
    expect(distance(still, moved, 0)).toBe(0)
    expect(distance(still, moved, 200)).toBeCloseTo(Math.hypot(80, 40))
    expect(distance(still, moved, 300)).toBeGreaterThan(20)
  })

  it('does not move the track when a pin is added', () => {
    const pins = [pin(0, 5, 5), pin(400, 90, -30)]
    const before = warpPoints(course, pins, true)
    const added = { source: at(course, 170), target: at(before, 170) }
    const after = warpPoints(course, [...pins, added], true)
    expect(maxDistance(before, after)).toBeLessThan(1e-6)
  })

  it('stays calm when the first two pins nearly coincide on a loop', () => {
    // Start and finish are a few pixels apart; a similarity through them would spin the map
    const pins = [pin(0, 0, 0), pin(COUNT - 1, 25, 0)]
    const out = warpPoints(course, pins)
    expect(maxDistance(course, out)).toBeLessThanOrEqual(25 + 1e-6)
    expectOnTarget(out, pins[1], COUNT - 1)
  })
})

describe('alignTrack', () => {
  const anchors = [pin(100, 200, 50), pin(500, -100, 80), pin(700, 20, -60)]

  it('renders identically after baking the alignment into the points', () => {
    const before = warpPoints(course, anchors)
    const aligned = alignTrack({ points: course, anchors })
    expect(aligned.aligned).toBe(true)
    const after = warpPoints(aligned.points, aligned.anchors, aligned.aligned)
    expect(maxDistance(before, after)).toBeLessThan(1e-6)
  })

  it('leaves an already aligned track alone', () => {
    const track = { points: course, anchors, aligned: true }
    expect(alignTrack(track)).toBe(track)
  })
})
