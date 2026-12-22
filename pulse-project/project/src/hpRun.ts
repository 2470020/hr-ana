import type { Series } from './analysis'
import { initialState, update } from './hp'

const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN)
const part = (a: Float64Array, i: number, n: number) => Array.from(a.slice(i, i + n))
function block(s: Series, i: number) {
  const v = part(s.speed, i, 300), ok = v.filter(Number.isFinite)
  const d: number[] = []
  for (let k = i + 1; k < i + 300; k++) {
    const a = s.gps[k - 1], b = s.gps[k]
    if (a && b) d.push(111195 * Math.hypot(b[0] - a[0], (b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180)))
  }
  return {
    start: i, speed: ok.length >= 270 ? avg(ok) : NaN, shake: avg(part(s.plc, i, 300)),
    stopShare: ok.filter((x) => x < 0.5).length / (ok.length || 1), distance: d.length >= 270 ? avg(d) : null,
    startHR: avg(part(s.hr, i, 5)), endHR: avg(part(s.hr, i + 295, 5)), // 両端5秒に欠測があれば NaN
    beforeHR: null, forecast: null,
  }
}
const p90 = (a: number[]) => a.sort((x, y) => x - y)[Math.floor((a.length - 1) * 0.9)]
const blocks = (s: Series) => Array.from({ length: Math.floor(s.N / 300) }, (_, j) => block(s, j * 300))

// 基準値は対象以外の記録から求める。記録ごとにHP 100から開始
export function runHp(series: Series[], target: Series, expected: Record<string, number> = {}) {
  const train = series.filter((s) => s !== target).flatMap(blocks)
  const reference = { speed: p90(train.map((b) => b.speed).filter(Number.isFinite)), shake: p90(train.map((b) => b.shake).filter(Number.isFinite)) }
  if (!(reference.speed > 0 && reference.shake > 0)) return null
  let state = initialState()
  return blocks(target).map((b) => {
    const r = update(state, { ...b, expected: expected[`${target.name}:${b.start}`] ?? null }, reference)
    state = r.state
    return { label: `${b.start / 60}–${b.start / 60 + 5}分`, hp: state.hp as number, maxHP: state.maxHP as number, status: r.status as string }
  })
}
