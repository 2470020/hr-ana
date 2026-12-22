// @ts-nocheck
// soccer-hr-analysis の hp.cjs + hp-v2.cjs を移植（実験的な負荷スコア）
// Experimental load score. Each call represents one completed five-minute block.

const clamp = (value, max = 1) => Math.min(max, Math.max(0, value))
const finite = Number.isFinite

function baseInitial() {
  return { hp: 100, seconds: 0, consecutiveExcess: 0, incomplete: false }
}

function baseUpdate(state, block, reference) {
  if (!finite(state.hp) || state.hp < 0 || state.hp > 100 ||
      !Number.isInteger(state.seconds) || state.seconds !== block.start ||
      !Number.isInteger(state.consecutiveExcess) || state.consecutiveExcess < 0) {
    throw new Error('Invalid state or nonconsecutive block')
  }
  for (const key of ['speed', 'shake']) {
    if (!finite(reference[key]) || reference[key] <= 0) throw new Error('Invalid load reference')
  }
  const seconds = state.seconds + 300
  if (![block.speed, block.shake, block.stopShare].every(finite) ||
      block.speed < 0 || block.shake < 0 || block.stopShare < 0 || block.stopShare > 1) {
    return {state: {...state, seconds, incomplete:true, consecutiveExcess:0},
      status:'missing-motion', delta:0, cost:0, extra:0, recovery:0}
  }
  // Reference values are derived only from training sessions.
  const intensity = 0.6 * clamp(block.speed / reference.speed) +
                    0.4 * clamp(block.shake / reference.shake)
  const cost = 5 * intensity
  const paired = [block.startHR, block.endHR].every(v => finite(v) && v >= 30 && v <= 230)
  const comparable = paired && finite(block.expected)
  const forecastAvailable = paired && finite(block.forecast) && finite(block.beforeHR)
  const excess = comparable ? Math.max(0, block.endHR - block.expected) : 0
  const consecutiveExcess = excess > 15 ? state.consecutiveExcess + 1 : 0
  const extra = consecutiveExcess >= 2 ? 2 * clamp((excess - 15) / 30) : 0
  const drop = paired ? block.startHR - block.endHR : 0
  const predictedDrop = forecastAvailable ? block.beforeHR - block.forecast : null
  // A shortfall reduces recovery credit only. It cannot create a second penalty.
  const shortfall = forecastAvailable ? Math.max(0, predictedDrop - (block.beforeHR - block.endHR)) : null
  const discount = 1 - 0.5 * clamp(((shortfall ?? 0) - 20) / 30)
  const recovery = paired && block.stopShare >= 0.6
    ? 8 * block.stopShare * clamp(drop / 25) * discount : 0
  const hp = clamp(state.hp - cost - extra + recovery, 100)
  const status = !paired ? 'motion-only' : !comparable || !forecastAvailable ? 'partial' : 'complete'
  return {state:{hp,seconds,consecutiveExcess,incomplete:state.incomplete || status!=='complete'},
    status, delta:hp-state.hp, cost, extra, recovery, predictedDrop, shortfall}
}



// Experimental 5-minute load score. Reset state at the start of each recording.

const bounded = x => Math.max(0, Math.min(1, x))
const validHR = x => Number.isFinite(x) && x >= 30 && x <= 230

export function initialState() {
  return {...baseInitial(), maxHP:100, cumulativeCost:0, excess:0, estimatedBlocks:0}
}

export function update(state, block, reference) {
  if (![state.maxHP, state.cumulativeCost, state.excess].every(Number.isFinite) ||
      state.maxHP < state.hp || state.maxHP > 100 || state.cumulativeCost < 0 ||
      state.excess < 0 || !Number.isInteger(state.estimatedBlocks) || state.estimatedBlocks < 0) {
    throw new Error('Invalid HP state')
  }
  const previous = baseUpdate(state, block, reference)
  const decayed = state.excess * Math.SQRT1_2 // 10 minute half-life
  if (previous.status === 'missing-motion') {
    return {...previous, estimated:false, capLoss:0, state:{...previous.state, excess:decayed}}
  }
  const {cost,status} = previous
  const paired = validHR(block.startHR) && validHR(block.endHR)
  const comparable = paired && validHR(block.expected)
  const difference = comparable ? Math.max(0, block.endHR - block.expected - 12) : 0
  const excess = decayed + Math.min(30, difference)
  const extra = difference > 0 ? 2 * bounded((excess - 15) / 45) : 0
  const cumulativeCost = state.cumulativeCost + cost
  const maxHP = 100 - 30 * (1 - Math.exp(-cumulativeCost / 75))

  // Motion-only credit is provisional. Gate on independent position displacement.
  const estimated = !paired && Number.isFinite(block.distance) &&
    block.distance >= 0 && block.distance < 0.5 && block.stopShare >= 0.6 && cost < 1
  const credit = estimated ? 2 * block.stopShare * (1 - cost) : 0
  const recovery = paired ? previous.recovery : credit
  const raw = state.hp - cost - extra + recovery
  const hp = Math.min(maxHP, Math.max(0, raw))
  const capLoss = Math.max(0, raw - maxHP)
  return {
    ...previous, extra, recovery, estimated, capLoss, delta:hp-state.hp,
    state:{...previous.state, hp, maxHP, cumulativeCost, excess,
      estimatedBlocks:state.estimatedBlocks + Number(estimated), incomplete:state.incomplete || status !== 'complete'}
  }
}



