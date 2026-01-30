export function rsiInit(length) {
  return {
    length,
    prevClose: null,
    avgGain: null,
    avgLoss: null,
    value: null,
  }
}

export function rsiUpdate(state, close) {
  if (state.prevClose == null) {
    state.prevClose = close
    return state
  }
  const change = close - state.prevClose
  const gain = Math.max(change, 0)
  const loss = Math.max(-change, 0)

  if (state.avgGain == null || state.avgLoss == null) {
    // bootstrap using first diff
    state.avgGain = gain
    state.avgLoss = loss
  } else {
    const n = state.length
    state.avgGain = (state.avgGain * (n - 1) + gain) / n
    state.avgLoss = (state.avgLoss * (n - 1) + loss) / n
  }

  const rs = state.avgLoss === 0 ? 100 : state.avgGain / state.avgLoss
  state.value = 100 - (100 / (1 + rs))
  state.prevClose = close
  return state
}
