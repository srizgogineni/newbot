// utbot.js - UT Bot ATR Trailing Stop with Buy/Sell Signals and SL/TP calculation
// Enhanced version with signal tracking to prevent duplicates

/**
 * Calculate ATR (Average True Range)
 */
export function calculateATR(candles, period = 26) {
  const atr = new Array(candles.length).fill(0);
  
  if (candles.length < period + 1) return atr;
  
  // Calculate True Range
  const tr = new Array(candles.length).fill(0);
  for (let i = 1; i < candles.length; i++) {
    const hl = candles[i].high - candles[i].low;
    const hc = Math.abs(candles[i].high - candles[i-1].close);
    const lc = Math.abs(candles[i].low - candles[i-1].close);
    tr[i] = Math.max(hl, hc, lc);
  }
  
  // Calculate initial ATR
  let sum = 0;
  for (let i = 1; i <= period; i++) {
    sum += tr[i];
  }
  atr[period] = sum / period;
  
  // Calculate remaining ATR values using Wilder's smoothing
  for (let i = period + 1; i < candles.length; i++) {
    atr[i] = (atr[i-1] * (period - 1) + tr[i]) / period;
  }
  
  return atr;
}

/**
 * Calculate volatility-based SL and TP
 */
export function calculateSLTP(candles, atr, multiplier = 2, riskRewardRatio = 1.5) {
  const n = candles.length;
  const sl = new Array(n).fill(0);
  const tp = new Array(n).fill(0);
  const atrMultiplier = new Array(n).fill(0);
  
  for (let i = 0; i < n; i++) {
    atrMultiplier[i] = multiplier * (atr[i] || 0);
  }
  
  return { sl, tp, atrMultiplier };
}

/**
 * UT Bot - ATR Trailing Stop with Signals and SL/TP
 * @param {Array} candles - Array of {time, open, high, low, close, volume}
 * @param {Object} config - Configuration object
 */
export function calculateUTBot(candles, config = {}) {
  const {
    atrPeriod = 14,           // Reduced for 15s timeframe
    multiplier = 1.5,         // Tighter for scalping
    useHeikinAshi = false,
    slMultiplier = 1.2,       // Reduced from 2 for scalping
    rrRatio = 1.2,            // Lower RR for scalping
    useFixedRR = true,
    
    // Signal tracking - IMPORTANT FIX
    processedSignals = [],    // Track already processed signals
    lastSignalPrice = null,   // Last signal price to avoid duplicates
    signalCooldown = 10       // Minimum candles before new signal
  } = config;
  
  const n = candles.length;
  
  // Calculate ATR
  const atr = calculateATR(candles, atrPeriod);
  
  // Initialize arrays
  const trailingStop = new Array(n).fill(0);
  const position = new Array(n).fill(0);
  
  // Signal arrays
  const signals = {
    buy: new Array(n).fill(false),
    sell: new Array(n).fill(false),
    barbuy: new Array(n).fill(false),
    barsell: new Array(n).fill(false),
    above: new Array(n).fill(false),
    below: new Array(n).fill(false)
  };
  
  // SL/TP arrays
  const buySL = new Array(n).fill(0);
  const buyTP = new Array(n).fill(0);
  const sellSL = new Array(n).fill(0);
  const sellTP = new Array(n).fill(0);
  
  // Signal details
  const signalDetails = new Array(n).fill(null);
  
  // Initialize first value
  if (n > 0) {
    trailingStop[0] = candles[0].close - (multiplier * (atr[0] || 0));
  }
  
  // Track last valid signal index
  let lastValidSignalIndex = -signalCooldown;
  
  // Calculate trailing stop and signals
  for (let i = 1; i < n; i++) {
    const src = candles[i].close;
    const nLoss = multiplier * atr[i];
    const prevStop = trailingStop[i-1] || 0;
    
    // Calculate trailing stop
    let xATRTrailingStop = 0;
    
    if (src > prevStop && candles[i-1].close > prevStop) {
      xATRTrailingStop = Math.max(prevStop, src - nLoss);
    } else if (src < prevStop && candles[i-1].close < prevStop) {
      xATRTrailingStop = Math.min(prevStop, src + nLoss);
    } else if (src > prevStop) {
      xATRTrailingStop = src - nLoss;
    } else if (src < prevStop) {
      xATRTrailingStop = src + nLoss;
    } else {
      xATRTrailingStop = prevStop;
    }
    
    trailingStop[i] = xATRTrailingStop;
    
    // Determine position
    if (candles[i-1].close > prevStop && src < prevStop) {
      position[i] = -1; // Short
    } else if (candles[i-1].close < prevStop && src > prevStop) {
      position[i] = 1; // Long
    } else {
      position[i] = position[i-1] || 0;
    }
    
    // Simple EMA for crossover detection
    const k = 2 / 2;
    const ema1 = i === 1 ? candles[0].close : candles[i].close * k + candles[i-1].close * (1 - k);
    const prevEma = i === 1 ? candles[0].close : candles[i-1].close * k + (i > 1 ? candles[i-2].close : candles[0].close) * (1 - k);
    
    // Detect crossovers
    signals.above[i] = ema1 > trailingStop[i] && prevEma <= (trailingStop[i-1] || 0);
    signals.below[i] = trailingStop[i] > ema1 && (trailingStop[i-1] || 0) <= prevEma;
    
    // Generate buy/sell signals
    signals.buy[i] = signals.above[i];
    signals.sell[i] = signals.below[i];
    
    signals.barbuy[i] = src > trailingStop[i];
    signals.barsell[i] = src < trailingStop[i];
    
    // === IMPORTANT FIX: Check if we should generate a new signal ===
    const canGenerateSignal = (i - lastValidSignalIndex) >= signalCooldown;
    const isNewSignal = signals.buy[i] || signals.sell[i];
    
    // Calculate SL/TP for BUY signals - ONLY if new valid signal
    if (signals.buy[i] && canGenerateSignal) {
      const entryPrice = candles[i].close;
      const atrValue = atr[i] || atr[Math.max(0, i-1)] || 1;
      
      // Check if this is a duplicate of recent signal
      const isDuplicate = lastSignalPrice && 
                         Math.abs(entryPrice - lastSignalPrice) < (atrValue * 0.1);
      
      if (!isDuplicate) {
        // Calculate SL (below entry)
        buySL[i] = entryPrice - (atrValue * slMultiplier);
        
        // Calculate TP based on Risk/Reward ratio
        let tpPrice;
        if (useFixedRR) {
          const risk = entryPrice - buySL[i];
          tpPrice = entryPrice + (risk * rrRatio);
        } else {
          const lookback = Math.min(20, i);
          let recentHigh = entryPrice;
          for (let j = Math.max(0, i - lookback); j <= i; j++) {
            if (candles[j].high > recentHigh) {
              recentHigh = candles[j].high;
            }
          }
          tpPrice = recentHigh + (atrValue * 0.5);
        }
        
        buyTP[i] = tpPrice;
        
        signalDetails[i] = {
          type: 'BUY',
          entry: entryPrice,
          sl: buySL[i],
          tp: tpPrice,
          atr: atrValue,
          risk: entryPrice - buySL[i],
          reward: tpPrice - entryPrice,
          rrRatio: (tpPrice - entryPrice) / (entryPrice - buySL[i]),
          isNew: true,
          signalId: `${candles[i].time}_BUY_${entryPrice.toFixed(3)}`
        };
        
        lastValidSignalIndex = i;
      }
    }
    
    // Calculate SL/TP for SELL signals - ONLY if new valid signal
    if (signals.sell[i] && canGenerateSignal) {
      const entryPrice = candles[i].close;
      const atrValue = atr[i] || atr[Math.max(0, i-1)] || 1;
      
      // Check if this is a duplicate of recent signal
      const isDuplicate = lastSignalPrice && 
                         Math.abs(entryPrice - lastSignalPrice) < (atrValue * 0.1);
      
      if (!isDuplicate) {
        // Calculate SL (above entry)
        sellSL[i] = entryPrice + (atrValue * slMultiplier);
        
        // Calculate TP based on Risk/Reward ratio
        let tpPrice;
        if (useFixedRR) {
          const risk = sellSL[i] - entryPrice;
          tpPrice = entryPrice - (risk * rrRatio);
        } else {
          const lookback = Math.min(20, i);
          let recentLow = entryPrice;
          for (let j = Math.max(0, i - lookback); j <= i; j++) {
            if (candles[j].low < recentLow) {
              recentLow = candles[j].low;
            }
          }
          tpPrice = recentLow - (atrValue * 0.5);
        }
        
        sellTP[i] = tpPrice;
        
        signalDetails[i] = {
          type: 'SELL',
          entry: entryPrice,
          sl: sellSL[i],
          tp: tpPrice,
          atr: atrValue,
          risk: sellSL[i] - entryPrice,
          reward: entryPrice - tpPrice,
          rrRatio: (entryPrice - tpPrice) / (sellSL[i] - entryPrice),
          isNew: true,
          signalId: `${candles[i].time}_SELL_${entryPrice.toFixed(3)}`
        };
        
        lastValidSignalIndex = i;
      }
    }
  }
  
  return {
    trailingStop,
    position,
    signals,
    atr,
    buySL,
    buyTP,
    sellSL,
    sellTP,
    signalDetails,
    config
  };
}

/**
 * Initialize UT Bot state
 */
export function utbotInit(config = {}) {
  return {
    config: {
      atrPeriod: config.atrPeriod || 14,
      multiplier: config.multiplier || 1.5,
      useHeikinAshi: config.useHeikinAshi || false,
      slMultiplier: config.slMultiplier || 1.2,
      rrRatio: config.rrRatio || 1.2,
      useFixedRR: config.useFixedRR !== undefined ? config.useFixedRR : true,
      trailingEnabled: config.trailingEnabled !== undefined ? config.trailingEnabled : true,
      trailDistance: config.trailDistance || 1.0,
      // Signal tracking
      signalCooldown: config.signalCooldown || 10
    },
    candles: [],
    result: null,
    lastSignal: null,
    activePosition: null,
    history: [],
    // Track processed signals to avoid duplicates
    processedSignalIds: new Set(),
    lastSignalPrice: null
  };
}

/**
 * Update UT Bot with new candle
 */
export function utbotUpdate(state, candle) {
  // Add new candle
  state.candles.push(candle);
  
  // Keep only last 500 candles
  const maxCandles = 500;
  if (state.candles.length > maxCandles) {
    state.candles = state.candles.slice(-maxCandles);
  }
  
  // Recalculate if we have enough data
  if (state.candles.length >= state.config.atrPeriod + 5) {
    // Pass processed signals to calculation
    state.result = calculateUTBot(state.candles, {
      ...state.config,
      processedSignals: Array.from(state.processedSignalIds),
      lastSignalPrice: state.lastSignalPrice
    });
    
    // Check for new signals on the last candle
    const lastIndex = state.candles.length - 1;
    const lastSignal = state.result.signalDetails[lastIndex];
    
    if (lastSignal && lastSignal.isNew) {
      // Check if this signal was already processed
      const signalId = lastSignal.signalId;
      
      if (!state.processedSignalIds.has(signalId)) {
        // NEW SIGNAL - Add to history
        state.history.push({
          ...lastSignal,
          time: candle.time,
          candleIndex: lastIndex,
          status: 'PENDING',
          signalId: signalId
        });
        
        // Update last signal
        state.lastSignal = {
          ...lastSignal,
          time: candle.time,
          candleIndex: lastIndex,
          signalId: signalId
        };
        
        // Mark as processed
        state.processedSignalIds.add(signalId);
        state.lastSignalPrice = lastSignal.entry;
        
        console.log(`NEW ${lastSignal.type} SIGNAL DETECTED:`, {
          price: lastSignal.entry.toFixed(3),
          time: new Date(candle.time).toLocaleTimeString(),
          sl: lastSignal.sl.toFixed(3),
          tp: lastSignal.tp.toFixed(3),
          rr: `1:${lastSignal.rrRatio.toFixed(2)}`
        });
      } else {
        // Duplicate signal - ignore
        console.log(`Signal ${lastSignal.type} at ${lastSignal.entry.toFixed(3)} already processed`);
      }
    }
    
    // Update trailing SL for active position
    if (state.activePosition && state.config.trailingEnabled) {
      updateTrailingSL(state);
    }
  }
  
  return state;
}

/**
 * Update trailing stop loss for active position
 */
function updateTrailingSL(state) {
  if (!state.activePosition || !state.result) return;
  
  const lastIndex = state.candles.length - 1;
  const currentPrice = state.candles[lastIndex]?.close;
  const currentATR = state.result.atr[lastIndex] || 1;
  
  if (!currentPrice) return;
  
  const pos = state.activePosition;
  
  if (pos.type === 'BUY') {
    const trailDistance = currentATR * state.config.trailDistance;
    const newSL = currentPrice - trailDistance;
    
    if (newSL > pos.currentSL) {
      pos.currentSL = newSL;
      pos.lastUpdate = state.candles[lastIndex].time;
    }
  } else if (pos.type === 'SELL') {
    const trailDistance = currentATR * state.config.trailDistance;
    const newSL = currentPrice + trailDistance;
    
    if (newSL < pos.currentSL) {
      pos.currentSL = newSL;
      pos.lastUpdate = state.candles[lastIndex].time;
    }
  }
}

/**
 * Activate a signal (when user takes the trade)
 */
export function activateSignal(state, signalIndex = -1) {
  if (!state.history.length) return state;
  
  const idx = signalIndex >= 0 ? signalIndex : state.history.length - 1;
  
  if (idx >= 0 && idx < state.history.length) {
    const signal = state.history[idx];
    
    // Check if already active
    if (signal.status === 'ACTIVE') {
      console.log(`Signal ${signal.type} at ${signal.entry.toFixed(3)} already active`);
      return state;
    }
    
    // Mark signal as active
    state.history[idx].status = 'ACTIVE';
    
    // Set active position
    state.activePosition = {
      type: signal.type,
      entry: signal.entry,
      initialSL: signal.sl,
      currentSL: signal.sl,
      tp: signal.tp,
      activatedAt: Date.now(),
      signalIndex: idx,
      signalId: signal.signalId,
      lastUpdate: null
    };
    
    console.log(`✅ SIGNAL ACTIVATED: ${signal.type} at ${signal.entry.toFixed(3)}`);
  }
  
  return state;
}

/**
 * Close active position
 */
export function closePosition(state, closePrice = null) {
  if (!state.activePosition) return state;
  
  const pos = state.activePosition;
  const lastIndex = state.candles.length - 1;
  const currentPrice = closePrice || state.candles[lastIndex]?.close;
  
  if (!currentPrice) return state;
  
  // Calculate P&L
  let pnl = 0;
  if (pos.type === 'BUY') {
    pnl = (currentPrice - pos.entry) / pos.entry * 100;
  } else if (pos.type === 'SELL') {
    pnl = (pos.entry - currentPrice) / pos.entry * 100;
  }
  
  // Update signal history
  const signalIdx = pos.signalIndex;
  if (signalIdx >= 0 && signalIdx < state.history.length) {
    state.history[signalIdx].status = 'CLOSED';
    state.history[signalIdx].closePrice = currentPrice;
    state.history[signalIdx].pnl = pnl;
    state.history[signalIdx].closedAt = Date.now();
  }
  
  console.log(`📊 POSITION CLOSED: ${pos.type} P&L: ${pnl.toFixed(2)}%`);
  
  // Clear active position
  state.activePosition = null;
  
  // Clear processed signals after position closed (optional)
  // state.processedSignalIds.clear();
  
  return state;
}

/**
 * Get current UT Bot status
 */
export function getUTBotStatus(state) {
  if (!state.result || state.candles.length === 0) {
    return { 
      signal: null, 
      trailingStop: null, 
      position: null,
      atr: null,
      lastSignal: state.lastSignal,
      activePosition: state.activePosition,
      signalsHistory: state.history,
      hasNewSignal: false
    };
  }
  
  const lastIndex = state.candles.length - 1;
  const lastSignal = state.result.signalDetails[lastIndex];
  const hasNewSignal = lastSignal && lastSignal.isNew && 
                      !state.processedSignalIds.has(lastSignal.signalId);
  
  return {
    signal: state.result.signals.barbuy[lastIndex] ? 'LONG' : 
            state.result.signals.barsell[lastIndex] ? 'SHORT' : 'NEUTRAL',
    trailingStop: state.result.trailingStop[lastIndex],
    position: state.result.position[lastIndex],
    lastSignal: state.lastSignal,
    atr: state.result.atr[lastIndex],
    currentPrice: state.candles[lastIndex]?.close,
    activePosition: state.activePosition,
    signalsHistory: state.history,
    recentSignals: state.history.slice(-5),
    hasNewSignal: hasNewSignal,
    processedCount: state.processedSignalIds.size
  };
}

/**
 * Get all signals for plotting
 */
export function getUTBotSignals(state) {
  if (!state.result || !state.candles.length) {
    return { 
      buySignals: [], 
      sellSignals: [],
      slLevels: [],
      tpLevels: []
    };
  }
  
  const buySignals = [];
  const sellSignals = [];
  const slLevels = [];
  const tpLevels = [];
  
  for (let i = 0; i < state.candles.length; i++) {
    const candle = state.candles[i];
    const signal = state.result.signalDetails[i];
    
    if (signal && signal.isNew) {
      if (signal.type === 'BUY') {
        buySignals.push({
          time: candle.time,
          price: candle.low - (candle.high - candle.low) * 0.1,
          text: 'BUY',
          color: '#10B981',
          shape: 'arrowUp'
        });
        
        if (state.result.buySL[i] > 0) {
          slLevels.push({
            time: candle.time,
            price: state.result.buySL[i],
            color: '#EF4444',
            lineWidth: 1,
            lineStyle: 2,
            text: 'SL'
          });
        }
        
        if (state.result.buyTP[i] > 0) {
          tpLevels.push({
            time: candle.time,
            price: state.result.buyTP[i],
            color: '#10B981',
            lineWidth: 1,
            lineStyle: 2,
            text: 'TP'
          });
        }
      }
      
      if (signal.type === 'SELL') {
        sellSignals.push({
          time: candle.time,
          price: candle.high + (candle.high - candle.low) * 0.1,
          text: 'SELL',
          color: '#EF4444',
          shape: 'arrowDown'
        });
        
        if (state.result.sellSL[i] > 0) {
          slLevels.push({
            time: candle.time,
            price: state.result.sellSL[i],
            color: '#EF4444',
            lineWidth: 1,
            lineStyle: 2,
            text: 'SL'
          });
        }
        
        if (state.result.sellTP[i] > 0) {
          tpLevels.push({
            time: candle.time,
            price: state.result.sellTP[i],
            color: '#10B981',
            lineWidth: 1,
            lineStyle: 2,
            text: 'TP'
          });
        }
      }
    }
  }
  
  return { 
    buySignals, 
    sellSignals,
    slLevels,
    tpLevels
  };
}

/**
 * Get recommended SL/TP for current signal
 */
export function getCurrentSignalSLTP(state) {
  if (!state.lastSignal) return null;
  
  return {
    type: state.lastSignal.type,
    entry: state.lastSignal.entry,
    sl: state.lastSignal.sl,
    tp: state.lastSignal.tp,
    atr: state.lastSignal.atr,
    risk: state.lastSignal.risk,
    reward: state.lastSignal.reward,
    rrRatio: state.lastSignal.rrRatio,
    isNew: state.lastSignal.isNew,
    signalId: state.lastSignal.signalId
  };
}

/**
 * Calculate breakeven point for active position
 */
export function calculateBreakeven(state) {
  if (!state.activePosition) return null;
  
  const pos = state.activePosition;
  return {
    type: pos.type,
    entry: pos.entry,
    breakeven: pos.type === 'BUY' ? pos.entry : pos.entry,
    currentSL: pos.currentSL
  };
}

/**
 * Export position data for MT5 execution
 */
export function exportPositionForMT5(state) {
  if (!state.activePosition) return null;
  
  const pos = state.activePosition;
  
  return {
    symbol: 'XAUUSD',
    action: pos.type.toLowerCase(),
    volume: 0.1,
    sl: pos.currentSL,
    tp: pos.tp,
    comment: `UTBot_${pos.type}_${Date.now()}`
  };
}

/**
 * Clear signal history (for testing)
 */
export function clearSignals(state) {
  state.processedSignalIds.clear();
  state.lastSignalPrice = null;
  state.history = [];
  state.activePosition = null;
  state.lastSignal = null;
  console.log('Signal history cleared');
  return state;
}

/**
 * Get optimized config for 15s scalping
 */
export function getScalpingConfig() {
  return {
    atrPeriod: 10,
    multiplier: 1.5,
    slMultiplier: 1.2,
    rrRatio: 1.2,
    signalCooldown: 5,
    trailingEnabled: true,
    trailDistance: 1.0
  };
}

/**
 * Get trading recommendation
 */
export function getTradingRecommendation(state) {
  if (!state.result || state.candles.length < 20) {
    return { action: 'WAIT', reason: 'Insufficient data' };
  }
  
  const lastIndex = state.candles.length - 1;
  const lastSignal = state.result.signalDetails[lastIndex];
  
  if (lastSignal && lastSignal.isNew) {
    return {
      action: lastSignal.type,
      reason: `New ${lastSignal.type} signal detected`,
      confidence: 80
    };
  }
  
  return {
    action: 'WAIT',
    reason: 'No new signals detected',
    confidence: 50
  };
}

// Export everything
export default {
  calculateATR,
  calculateSLTP,
  calculateUTBot,
  utbotInit,
  utbotUpdate,
  activateSignal,
  closePosition,
  getUTBotStatus,
  getUTBotSignals,
  getCurrentSignalSLTP,
  calculateBreakeven,
  exportPositionForMT5,
  clearSignals,
  getScalpingConfig,
  getTradingRecommendation
};