// 5分区間の終点心拍の予測と、1記録ずつ学習から外す評価（soccer-hr-analysis の analysis/x345 を移植）
//   開始5秒の平均心拍と、終点5秒を除く295秒の運動から、終点5秒の平均心拍を推定する。
//   元コード: time-model / motion-only / history / gps-recovery / adaptive（.cjs）
// 研究用コードの移植のため、型はゆるく書いている。計算の順序は元コードと同じにしてある
// （乱数の引き方まで同じ。元コードと数値が一致することを確かめている）。
import type { Series } from './analysis'

/* eslint-disable @typescript-eslint/no-explicit-any */
type Obj = Record<string, any>
type Arr = ArrayLike<number> & { slice: (a?: number, b?: number) => any }

interface PS { name: string; N: number; speed: number[]; hr: number[]; pl: number[]; gps: ([number, number] | null)[] }
const A = (x: ArrayLike<number>) => Array.from(x)
export const toPS = (s: Series): PS => ({ name: s.name, N: s.N, speed: A(s.speed), hr: A(s.hr), pl: A(s.plc), gps: s.gps })

const mean = (a: ArrayLike<number>): number => { let t = 0; for (let i = 0; i < a.length; i++) t += a[i]; return t / a.length }
const sorted = (a: number[]) => a.slice().sort((x, y) => x - y)
const median = (a: number[]) => { const b = sorted(a); return (b[Math.floor(b.length / 2)] + b[Math.floor((b.length - 1) / 2)]) / 2 }
const valid = (a: Arr) => Array.prototype.every.call(a, Number.isFinite) as boolean

/* ---------- 運動の要約（time-model.cjs） ---------- */
function motion(v: number[], pl: number[]) {
  const n = v.length, a = new Float64Array(n), b = new Float64Array(n)
  const sm = v.map((_, i) => mean(v.slice(Math.max(0, i - 2), i + 1)))
  const sign = sm.map((x, i) => { const d = i ? x - sm[i - 1] : 0; return d >= 0.5 ? 1 : d <= -0.5 ? -1 : 0 })
  for (let i = 1; i < n;) {
    const k = sign[i]; let j = i + 1
    while (j < n && sign[j] === k) j++
    if (k) (k > 0 ? a : b).fill(Math.abs(sm[j - 1] - sm[i - 1]), i, j)
    i = j
  }
  return [a, b, pl, v.map((x) => Number(x < 0.5))] as ArrayLike<number>[]
}
function weighted(x: ArrayLike<number>, lag: number) {
  let total = 0
  for (let i = 0; i < x.length - lag; i++) total += x[i] * Math.exp(-(x.length - 1 - i - lag) / 30)
  return total
}

/* ---------- 開始心拍＋295秒の運動 → 特徴量（motion-only.cjs） ---------- */
function features(hr0: number, v: number[], p: number[]) {
  const row: Obj = { hr0 }
  motion(v, p).forEach((x, i) => { row['m' + i] = weighted(x, 0) })
  let rest = 0, run = 0, turns = 0
  for (let i = 0; i < v.length; i++) {
    if (v[i] < 0.5) { rest++; run = 0 } else { run++; rest = 0 }
    if (i && i >= 175 && (v[i] < 0.5) !== (v[i - 1] < 0.5)) turns++
  }
  Object.assign(row, { rest: Math.log1p(rest), run: Math.log1p(run), turns })
  for (const n of [15, 45, 120, 295]) {
    const z = v.slice(-n), a = p.slice(-n)
    row['v' + n] = Math.log1p(mean(z)); row['p' + n] = Math.log1p(mean(a))
    row['idle' + n] = mean(z.map((x) => +(x < 0.5))); row['active' + n] = mean(z.map((x) => +(x >= 2)))
    row['load' + n] = mean(z.map((x) => Math.min(6, x) ** 2)); row['diff' + n] = mean(z.map((x, i) => (i ? Math.abs(x - z[i - 1]) : 0)))
  }
  row.change = row.v45 - row.v295
  row.recovery = row.rest * row.v120
  row.startLoad = hr0 * row.v45
  return row
}
function extract(s: PS, i: number, scale: number): Obj | null {
  const start = s.hr.slice(i, i + 5), last = s.hr.slice(i + 295, i + 300)
  const v = s.speed.slice(i, i + 295).map((x) => x / scale)
  if (![start, last, v].every((a) => valid(a))) return null
  const x = features(mean(start), v, s.pl.slice(i, i + 295))
  return { id: s.name, x, y: mean(last), fixed: i % 300 === 0, start: i }
}

/* ---------- 決定木の集まり（中央値で統合） ---------- */
function forest(data: Obj[], keys: string[]) {
  let seed = 123
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296)
  function grow(a: Obj[], depth: number): any {
    let best: Obj | null = null
    if (a.length >= 12 && depth < 8) {
      for (let k = 0; k < 14; k++) {
        const key = keys[Math.floor(random() * keys.length)]
        const threshold = a[Math.floor(random() * a.length)].x[key]
        const left: Obj[] = [], right: Obj[] = []
        let l = 0, r = 0
        for (const z of a) if (z.x[key] < threshold) { left.push(z); l += z.y } else { right.push(z); r += z.y }
        if (Math.min(left.length, right.length) < 5) continue
        const gain = (l * l) / left.length + (r * r) / right.length
        if (!best || gain > best.gain) best = { key, threshold, left, right, gain }
      }
    }
    if (!best) return median(a.map((z) => z.y))
    return [best.key, best.threshold, grow(best.left, depth + 1), grow(best.right, depth + 1)]
  }
  return { kind: 'trees', trees: Array.from({ length: 48 }, () => grow(data, 0)) }
}
const treeEstimate = (model: Obj, x: Obj) => median(model.trees.map((node: any) => {
  while (Array.isArray(node)) node = node[x[node[0]] < node[1] ? 2 : 3]
  return node as number
}))
// 終点を直接推定する木と、変化量を推定する木の平均
function buildPair(d: Obj[]) {
  const keys = Object.keys(d[0].x)
  const a = forest(d, keys)
  const b = { kind: 'delta', model: forest(d.map((r) => ({ ...r, y: r.y - r.x.hr0 })), keys) }
  return { kind: 'pair', a, b }
}
function infer(m: Obj, x: Obj): number {
  if (m.kind === 'pair') return (infer(m.a, x) + infer(m.b, x)) / 2
  if (m.kind === 'delta') return x.hr0 + treeEstimate(m.model, x)
  return treeEstimate(m, x)
}

/* ---------- 区間より前の心拍履歴（history.cjs） ---------- */
const avg = (a: ArrayLike<number>) => mean(a)
function history(s: PS, end: number, scale: number) {
  const events: Obj[] = []
  let prev: number | null = null
  for (let t = 0; t + 5 <= end; t += 5) {
    const h = s.hr.slice(t, t + 5), now = valid(h) ? avg(h) : null
    if (now !== null && prev !== null) events.push({ start: t - 5, end: t + 5, rate: (100 * (now - prev)) / prev })
    prev = now
  }
  for (let i = 5; i + 10 <= end; i++) {
    if (!(s.speed[i] / scale < 0.5 && s.speed[i - 1] / scale >= 0.5)) continue
    const v = s.speed.slice(i, i + 10), before = s.hr.slice(i - 5, i), after = s.hr.slice(i + 5, i + 10)
    if (valid(before) && valid(after) && v.every((x) => x / scale < 0.5)) events.push({ start: i - 5, end: i + 10, drop: (avg(before) - avg(after)) / 10 })
  }
  const len = 900 // 直近15分
  let up = 0, down = 0, n = 0, rec = 0, w = 0
  for (const e of events) {
    if (e.start < end - len) continue
    if (e.rate !== undefined) { up += Math.max(e.rate, 0); down += Math.max(-e.rate, 0); n++ } else { rec += e.drop; w += 1 }
  }
  return { last15: { up: n ? up : null, down: n ? down : null, recover: w ? rec / w : null } }
}
function trainHist(d: Obj[], tag: string) {
  const fill: Obj = {}
  for (const k of Object.keys(d[0].hist[tag])) {
    const v = d.map((r) => r.hist[tag][k]).filter(Number.isFinite).sort((a: number, b: number) => a - b)
    fill[k] = v.length ? (v[Math.floor(v.length / 2)] + v[Math.floor((v.length - 1) / 2)]) / 2 : 0
  }
  const m: Obj = { tag, fill }
  m.pair = buildPair(d.map((r) => ({ ...r, x: inputs(m, r) })))
  return m
}
function inputs(m: Obj, r: Obj) {
  const x = { ...r.x }
  for (const k of Object.keys(m.fill)) x[k] = r.hist[m.tag][k] ?? m.fill[k]
  return x
}
const estimateHist = (m: Obj, r: Obj) => infer(m.pair, inputs(m, r))

/* ---------- 回帰（select-model.cjs の fit） ---------- */
function fit(d: Obj[], keys: string[]) {
  const n = d.length, y = mean(d.map((r) => r.dhr))
  const mu = keys.map((k) => mean(d.map((r) => r[k])))
  const sd = keys.map((k, j) => Math.sqrt(mean(d.map((r) => (r[k] - mu[j]) ** 2))) || 1)
  const z = d.map((r) => keys.map((k, j) => (r[k] - mu[j]) / sd[j]))
  const b = keys.map(() => 0), err = d.map((r) => r.dhr - y)
  for (let it = 0; it < 200; it++) {
    let max = 0
    for (let j = 0; j < b.length; j++) {
      let num = -n * b[j], den = n
      for (let i = 0; i < n; i++) { num += z[i][j] * err[i]; den += z[i][j] ** 2 }
      const step = num / den
      b[j] += step; max = Math.max(max, Math.abs(step))
      for (let i = 0; i < n; i++) err[i] -= step * z[i][j]
    }
    if (max < 1e-10) break
    if (it === 199) throw Error('回帰が収束しませんでした')
  }
  const coef = Object.fromEntries(keys.map((k, j) => [k, b[j] / sd[j]]))
  const intercept = y - keys.reduce((v, k, j) => v + coef[k] * mu[j], 0)
  return { keys, intercept, coef } as Obj
}

/* ---------- 休憩の判定と、毎秒更新の回復モデル（gps-recovery.cjs） ---------- */
function classify(s: PS, scale: number) {
  const gps: number[] = []
  for (let i = 0; i < s.N; i++) {
    let n = 0
    for (let k = i - 19; k <= i; k++) if (s.speed[k] / scale < 0.5) n++
    const flag = i >= 19 && n >= 15 && s.speed[i] / scale < 0.5
    const points = flag ? s.gps.slice(i - 19, i + 1).filter(Boolean) as [number, number][] : []
    const unknown = flag && points.length < 15
    if (!flag || unknown) { gps.push(0); continue }
    const lat = points.map((p) => p[0]), lon = points.map((p) => p[1])
    const width = (a: number[]) => Math.max(...a) - Math.min(...a)
    const dist = 111195 * Math.hypot(width(lat), width(lon) * Math.cos((mean(lat) * Math.PI) / 180))
    gps.push(+(dist <= 10))
  }
  return gps
}
function dynamics(v: number[], p: number[], hr0: number, rest: number[], tau: number[]) {
  const [pos, neg] = motion(v, p)
  let init = hr0
  const z: Obj = { v: 0, up: 0, down: 0, pl: 0, idle: 0, offset: 0, rv: 0, rpl: 0 }
  for (let i = 5; i < v.length; i++) {
    const a = Math.exp(-1 / (rest[i] ? (tau?.[i] ?? 55) : 35))
    init *= a
    const u: Obj = rest[i] ? { offset: 1, rv: v[i], rpl: p[i] } : { v: v[i], up: pos[i], down: neg[i], pl: p[i], idle: +(v[i] < 0.5) }
    for (const k in z) z[k] = a * z[k] + (1 - a) * (u[k] || 0)
  }
  return { z, init, weight: 1 - init / hr0 }
}
function regression(tr: Obj[], key: string) {
  const keys = Object.keys(tr[0][key].z)
  return fit(tr.map((r) => {
    const { z, init, weight } = r[key]
    return { ...Object.fromEntries(keys.map((k) => [k, z[k] / weight])), dhr: (r.y - init) / weight }
  }), keys)
}
const apply = (m: Obj, d: Obj) => d.init + m.intercept * d.weight + m.keys.reduce((v: number, k: string) => v + d.z[k] * m.coef[k], 0)

/* ---------- 可変回復モデル（adaptive.cjs） ---------- */
const configs = [[0, 0], [0.5, 0.5], [-0.5, 0.5], [0.5, -0.5], [-0.5, -0.5]]
const tau = (a: number, b: number, I: number, C: number) => 55 * Math.exp(a * I + b * C)
function loads(v: number[]) {
  const S = [0], pre: number[] = [], cum: number[] = []
  let t = 0
  for (let i = 0; i < v.length; i++) {
    if (v[i] >= 0.5 || !i || !(v[i - 1] < 0.5)) t = i
    const x = Number.isFinite(v[i]) ? Math.max(0, v[i]) : 0
    const change = Number.isFinite(v[i - 1]) ? Math.abs(x - v[i - 1]) : 0
    S.push(S[i] + x + change)
    const I = (S[t] - S[Math.max(0, t - 30)]) / Math.max(1, Math.min(30, t))
    pre.push(I / (I + 2)); cum.push(S[t] / (S[t] + 5000))
  }
  return { pre, cum }
}
function desc(v: number[], i: number) {
  const a = v.slice(i - 60, i)
  if (!valid(a)) return null
  return [mean(a), mean(a.slice(-15)), mean(a.map((x) => +(x < 0.5))), mean(a.map((x, j) => (j ? Math.abs(x - a[j - 1]) : 0)))]
}
function prepare(s: PS, scale: number): Obj[] {
  const v = s.speed.map((x) => x / scale), mask = classify(s, scale), { pre, cum } = loads(v), d: Obj[] = [], past: Obj[] = []
  for (let i = 0; i + 300 <= s.N; i += 30) {
    if (i >= 65) {
      const y = s.hr.slice(i - 5, i), x = desc(v, i - 5)
      if (valid(y) && x) past.push({ i, x, y: mean(y) })
    }
    const r = extract(s, i, scale)
    if (!r) continue
    r.hist = history(s, i, scale)
    const e = i + 295, u = v.slice(i, e), p = s.pl.slice(i, e), g = mask.slice(i, e)
    r.rest = mean(g.slice(-30)) >= 0.5
    r.recent = mean(g.slice(-90))
    r.I = pre[e - 1]; r.C = cum[e - 1]
    for (const [k, [a, b]] of configs.entries()) {
      const T = g.map((_, j) => tau(a, b, pre[i + j], cum[i + j]))
      r['dyn' + k] = dynamics(u, p, r.x.hr0, g, T)
      r['decay' + k] = g.reduce((sum, x, j) => sum * Math.exp(-1 / 45) + x / T[j], 0)
    }
    const x = desc(v, e) as number[]
    const near = past.map((z) => ({ y: z.y, dist: Math.abs(x[0] - z.x[0]) + Math.abs(x[1] - z.x[1]) + 2 * Math.abs(x[2] - z.x[2]) + Math.abs(x[3] - z.x[3]) + (i - z.i) / 3600 })).sort((a, b) => a.dist - b.dist).slice(0, 5)
    r.sim = near.length >= 3 ? median(near.map((z) => z.y)) : null
    r.compact = { hr0: r.x.hr0, elapsed: i, late: mean(u.slice(-60)), priorSpeed: mean(u.slice(-150, -60)), stopped: mean(u.slice(-60).map((x) => +(x < 0.5))), load: mean(p.slice(-60).map((x) => (Number.isFinite(x) ? x : 0))) }
    d.push(r)
  }
  return d
}
function select(tr: Obj[]) {
  return [1, 2, 3, 4].map((k) => {
    const err: number[] = []
    for (const id of new Set(tr.map((r) => r.id))) {
      const m = regression(tr.filter((r) => r.id !== id), 'dyn' + k)
      for (const r of tr) if (r.id === id && r.fixed && r.recent) err.push(Math.abs(apply(m, r['dyn' + k]) - r.y))
    }
    return { k, mae: err.length ? mean(err) : Infinity }
  }).sort((a, b) => a.mae - b.mae)[0].k
}
const add = (r: Obj, k: number) => ({ ...r, hist: { ...r.hist, adapt: { ...r.hist.last15, exposure: r['decay' + k], pre: r.I, cumulative: r.C, prior: r.sim } } })
function build(tr: Obj[]) {
  const k = select(tr)
  const m: Obj = { k, coefficients: configs[k], original: trainHist(tr, 'last15'), constant: regression(tr, 'dyn0'), dynamic: regression(tr, 'dyn' + k) }
  for (const state of [true, false]) {
    const group = tr.filter((r) => r.rest === state)
    const data = group.length >= 12 && new Set(group.map((r) => r.id)).size >= 2 ? group : tr
    m[String(state)] = trainHist(data, 'last15')
    m['new' + state] = trainHist(data.map((r) => add(r, k)), 'adapt')
  }
  m.compact = trainHist(tr.map((r) => ({ ...add(r, k), x: r.compact })), 'adapt')
  return m
}
function predict(m: Obj, r: Obj): Record<string, number> {
  const base = estimateHist(m.original, r), tree = estimateHist(m[String(r.rest)], r)
  const fixed = apply(m.constant, r.dyn0), dynamic = apply(m.dynamic, r['dyn' + m.k])
  const adapt = estimateHist(m['new' + r.rest], add(r, m.k))
  const play = r.sim === null ? tree : 0.75 * tree + 0.25 * r.sim
  const c = { ...add(r, m.k), x: r.compact }
  const direct = (model: Obj) => ({ ...model, pair: model.pair.a })
  return {
    base, tree, fixed, dynamic, adapt, compact: estimateHist(m.compact, c), direct: estimateHist(direct(m.compact), c),
    endpoint: estimateHist(direct(m['new' + r.rest]), add(r, m.k)), personal: r.rest ? tree : play,
    hybrid: r.rest ? 0.75 * tree + 0.25 * dynamic : play, split: r.rest ? dynamic : play,
  }
}

export const LABELS: Record<string, string> = {
  base: '過去15分の共通モデル', tree: '前回の状態別決定木', fixed: '固定時定数の毎秒更新', dynamic: '可変時定数の毎秒更新',
  adapt: '可変回復量・負荷・過去類似場面を加えた状態別決定木', personal: 'プレー時だけ過去類似場面を25%混合',
  hybrid: 'プレー時は類似場面、休憩時は可変更新を各25%混合', split: 'プレー時は類似場面25%、休憩時は可変更新のみ',
  compact: '負荷と履歴に運動要約・経過時間を加えた共通木', direct: '同じ共通木で終点のみ直接推定', endpoint: '可変回復の状態別決定木で終点のみ直接推定',
}
export const BASELINE = 'nochange' // 基準: 心拍は変わらない（開始心拍をそのまま終点とする）
const BASE_LABEL = '【基準】変化なし（開始心拍をそのまま使う）'

export interface PredRow { key: string; label: string; mae: number; macro: number; rmse: number; within10: number; over20: number; playMae: number; restMae: number }
export interface PredResult {
  records: string[]; windows: number; trainRows: number; restWindows: number; coefs: string[]
  expected: Record<string, number> // "記録名:開始秒" → その記録を学習から外した推定終点心拍
  rows: PredRow[]; perRecord: { name: string; n: number; mae: Record<string, number> }[]
}
export const MIN_RECORDS = 3
const tick = () => new Promise<void>((res) => setTimeout(res, 0))

// series はすでにm/sに直した速度を持つ。評価は「1記録ずつ学習から外す」。
export async function evaluatePrediction(series: Series[], onProgress: (msg: string) => void): Promise<PredResult | { err: string }> {
  const d: Obj[] = []
  if (new Set(series.map((s) => s.name)).size !== series.length) return { err: '同じ名前のファイルがあります。別の名前にしてください。' }
  // 元コードと同じくファイル名順（決定木は並び順で結果が変わる）
  const usable = series.filter((s) => s.hr.some(Number.isFinite)).sort((x, y) => (x.name < y.name ? -1 : 1))
  for (const [i, s] of usable.entries()) {
    onProgress(`特徴量を作成中 ${i + 1}/${usable.length}`); await tick()
    d.push(...prepare(toPS(s), 1))
  }
  const ids = [...new Set(d.filter((r) => r.fixed).map((r) => r.id as string))]
  if (ids.length < MIN_RECORDS) return { err: `評価できる記録が ${ids.length} 件です（${MIN_RECORDS}件以上必要）。1区間（5分）の両端5秒に心拍があり、全秒の速度がある区間を含む記録が必要です。` }
  const a: Obj[] = [], params: string[] = [], expected: Record<string, number> = {}
  for (const [i, id] of ids.entries()) {
    onProgress(`1記録ずつ除いて評価中 ${i + 1}/${ids.length}`); await tick()
    const m = build(d.filter((r) => r.id !== id)); params.push(m.coefficients.join('/'))
    for (const r of d.filter((r) => r.fixed && r.id === id)) {
      const p = predict(m, r)
      expected[`${id}:${r.start}`] = p.base
      p[BASELINE] = r.x.hr0
      a.push({ r, id, err: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, Math.abs(v - r.y)])) })
    }
  }
  const play = a.filter((x) => !x.r.rest), rest = a.filter((x) => x.r.rest)
  const mae = (z: Obj[], k: string) => (z.length ? mean(z.map((x) => x.err[k])) : NaN)
  const rows: PredRow[] = [BASELINE, ...Object.keys(LABELS)].map((k) => {
    const e = a.map((x) => x.err[k])
    if (!e.every(Number.isFinite)) throw Error('予測に失敗した区間があります')
    return { key: k, label: k === BASELINE ? BASE_LABEL : LABELS[k], mae: mean(e), macro: mean(ids.map((id) => mae(a.filter((x) => x.id === id), k))), rmse: Math.sqrt(mean(e.map((v) => v * v))), within10: e.filter((v) => v <= 10).length, over20: e.filter((v) => v >= 20).length, playMae: mae(play, k), restMae: mae(rest, k) }
  })
  return {
    records: ids, windows: a.length, trainRows: d.length, restWindows: rest.length, coefs: params, rows, expected,
    perRecord: ids.map((id) => ({ name: id, n: a.filter((x) => x.id === id).length, mae: Object.fromEntries([BASELINE, ...Object.keys(LABELS)].map((k) => [k, mae(a.filter((x) => x.id === id), k)])) })),
  }
}
