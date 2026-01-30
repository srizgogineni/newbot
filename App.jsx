import React, { useEffect, useRef, useState, useCallback } from 'react';
import { createChart, CrosshairMode, LineStyle } from 'lightweight-charts';
import { emaUpdate } from './indicators/ema';
import { rsiInit, rsiUpdate } from './indicators/rsi';
import {
  utbotInit,
  utbotUpdate,
  getUTBotStatus,
  getCurrentSignalSLTP,
  activateSignal,
  exportPositionForMT5
} from './indicators/utbot';

// ==========================================
// CONFIG & CONSTANTS
// ==========================================
const WS_URL = import.meta.env.VITE_WS_URL || 'ws://127.0.0.1:8080';

const TIME_FRAMES = [
  { id: '1s', label: '1S', ms: 1000, short: '1s' },
  { id: '5s', label: '5S', ms: 5000, short: '5s' },
  { id: '15s', label: '15S', ms: 15000, short: '15s' },
  { id: '30s', label: '30S', ms: 30000, short: '30s' },
  { id: '1m', label: '1M', ms: 60000, short: '1m' },
  { id: '5m', label: '5M', ms: 300000, short: '5m' },
];

const THEMES = {
  dark: {
    bg: '#0d1117',
    panel: '#161b22',
    panelBorder: '#30363d',
    inputBg: '#0d1117',
    textPrimary: '#e6edf3',
    textSecondary: '#8b949e',
    accent: '#58a6ff',
    green: '#2ea043',
    red: '#da3633',
    hover: '#1f242c',
    badgeBg: '#21262d',
    badgeText: '#c9d1d9',
    up: '#2ea043',
    down: '#da3633',
    grid: '#30363d',
    chartBg: '#0d1117',
  },
  light: {
    bg: '#f3f4f6',
    panel: '#ffffff',
    panelBorder: '#d1d5db',
    textPrimary: '#111827',
    textSecondary: '#4b5563',
    accent: '#0284c7',
    green: '#16a34a',
    red: '#dc2626',
    inputBg: '#f9fafb',
    hover: '#f3f4f6',
    badgeBg: '#e5e7eb',
    badgeText: '#1f2937',
    up: '#16a34a',
    down: '#dc2626',
    grid: '#d1d5db',
    chartBg: '#ffffff',
  }
};

const SYMBOLS = [
  { id: 'xauusd', name: 'XAUUSD-VIP', spread: 30, digits: 3, label: 'Gold', icon: '🥇', color: '#FFD700' },
  { id: 'btcusd', name: 'BTCUSD', spread: 50, digits: 2, label: 'Bitcoin', icon: '₿', color: '#F7931A' },
  { id: 'eurusd', name: 'EURUSD', spread: 12, digits: 5, label: 'Euro', icon: '€', color: '#0F9D58' },
  { id: 'gbpusd', name: 'GBPUSD', spread: 15, digits: 5, label: 'Pound', icon: '£', color: '#DB4437' },
  { id: 'usdjpy', name: 'USDJPY', spread: 10, digits: 3, label: 'Yen', icon: '¥', color: '#4285F4' },
];

const EMA_CONFIG = [
  { id: 'ema9', len: 9, color: '#58a6ff', visible: true, label: 'Fast' },
  { id: 'ema21', len: 21, color: '#da3633', visible: true, label: 'Medium' },
  { id: 'ema50', len: 50, color: '#2ea043', visible: true, label: 'Slow' },
  { id: 'ema200', len: 200, color: '#8b949e', visible: false, label: 'Trend' },
];

const QUICK_VOLUMES = [0.01, 0.05, 0.1, 0.25, 0.5, 1.0];

// Auto-trade configuration with partial close settings
const AUTO_TRADE_CONFIG = {
  maxTotalPositions: 10,
  maxSameDirection: 5,
  minSignalStrength: 0.7,
  requireTrendConfirmation: true,
  minVolume: 0.01,
  maxVolume: 1.0,
  riskPerTrade: 0.02,
  trailingEnabled: true,
  trailDistance: 1.5,
  tradeSessionOnly: true,
  allowedSessions: ['Tokyo', 'London', 'New York', 'Sydney'],
  cooldownAfterSignal: 30000,
  maxDailyTrades: 100,
  // Partial close configuration
  partialCloseEnabled: true,
  partialCloseLevels: [
    { progress: 0.5, closePercent: 0.25, description: '50% to TP: Close 25%' },
    { progress: 0.7, closePercent: 0.5, description: '70% to TP: Close 50%' },
  ],
  trailingAfterPartial: true,
  breakevenAt: 0.5,
  minProgressUpdate: 0.02,
};

const bucketMs = (t, p) => Math.floor(t / p) * p;

// ==========================================
// MAIN COMPONENT
// ==========================================
export default function AlphaTerminal() {
  // ==========================================
  // STATE HOOKS
  // ==========================================
  const [theme, setTheme] = useState(THEMES.light);
  const [isDarkMode, setIsDarkMode] = useState(false);
  const [currentTime, setCurrentTime] = useState(new Date());
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showVolumePanel, setShowVolumePanel] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [activeTimeframe, setActiveTimeframe] = useState(TIME_FRAMES[2]);
  const [activeSymbol, setActiveSymbol] = useState(SYMBOLS[0]);
  const [oneClickTrading, setOneClickTrading] = useState(true);
  const [tradeSounds, setTradeSounds] = useState(true);
  const [activeTab, setActiveTab] = useState('trading');
  const [connectionStatus, setConnectionStatus] = useState('disconnected');
  const [isChartLoading, setIsChartLoading] = useState(false);
  const [autoTrade, setAutoTrade] = useState(true);
  const [showUTBot, setShowUTBot] = useState(true);
  const [autoTradeStats, setAutoTradeStats] = useState({
    totalTrades: 0,
    todayTrades: 0,
    winRate: 0,
    dailyLimit: AUTO_TRADE_CONFIG.maxDailyTrades,
    lastTradeTime: null,
    cooldownActive: false
  });

  const handleTabSwitch = useCallback((tab) => {
    setActiveTab(tab);

    // Request data when switching to performance/history tabs
    if (ws.current?.readyState === WebSocket.OPEN) {
      if (tab === 'performance') {
        safeSend({
          type: 'get_performance'
        });
      } else if (tab === 'history') {
        safeSend({
          type: 'get_closed_positions',
          limit: 50
        });
      }
    }
  }, []);

  // Performance stats state
  const [performanceStats, setPerformanceStats] = useState({
    hourly: { profit: 0, trades: 0, win_rate: 0 },
    daily: { profit: 0, trades: 0, win_rate: 0 },
    weekly: { profit: 0, trades: 0, win_rate: 0 },
    monthly: { profit: 0, trades: 0, win_rate: 0 },
    session_wise: {
      tokyo: { profit: 0, trades: 0, win_rate: 0 },
      london: { profit: 0, trades: 0, win_rate: 0 },
      newyork: { profit: 0, trades: 0, win_rate: 0 },
      sydney: { profit: 0, trades: 0, win_rate: 0 }
    },
    symbol_wise: {},
    overall: {
      total_trades: 0,
      winning_trades: 0,
      losing_trades: 0,
      win_rate: 0,
      total_profit: 0,
      avg_win: 0,
      avg_loss: 0,
      profit_factor: 0,
      max_drawdown: 0,
      best_trade: 0,
      worst_trade: 0
    }
  });

  // Closed positions state
  const [closedPositions, setClosedPositions] = useState([]);

  // ==========================================
  // REF HOOKS
  // ==========================================
  const chartAreaRef = useRef(null);
  const chartContainerRef = useRef(null);
  const chart = useRef(null);
  const series = useRef({
    candles: null,
    ema: {},
    volume: null,
    utStop: null,
    buySignals: null,
    sellSignals: null,
    slLevels: null,
    tpLevels: null
  });

  const ws = useRef(null);
  const pendingRequests = useRef(new Set());

  function safeSend(payload) {
    if (!ws.current || ws.current.readyState !== WebSocket.OPEN) {
      console.warn('[WS SEND BLOCKED]', payload.type);
      return false;
    }

    const requestId = payload.request_id || `${payload.type}_${Date.now()}`;

    // Prevent duplicate requests
    if (pendingRequests.current.has(requestId)) {
      console.log(`[WS] Skipping duplicate request: ${requestId}`);
      return false;
    }

    pendingRequests.current.add(requestId);

    // Clean up old requests
    if (pendingRequests.current.size > 100) {
      const oldest = Array.from(pendingRequests.current).slice(0, 50);
      oldest.forEach(id => pendingRequests.current.delete(id));
    }

    ws.current.send(JSON.stringify(payload));
    return true;
  }

  // ================================
  // TRAILING RATE LIMITERS
  // ================================
  const lastTrailingRef = useRef({});
  const lastRequestRef = useRef({});

  function canSendTrailing(posId, newSL) {
    const now = Date.now();
    const last = lastTrailingRef.current[posId];

    if (!last) {
      lastTrailingRef.current[posId] = { time: now, sl: newSL };
      return true;
    }

    if (now - last.time < 3000) return false;
    if (Math.abs(newSL - last.sl) < 0.2) return false;

    lastTrailingRef.current[posId] = { time: now, sl: newSL };
    return true;
  }

  // Rate limiting for all requests
  function canSendRequest(type, key) {
    const now = Date.now();
    const last = lastRequestRef.current[type] || {};

    if (type === 'trailing_stop_update') {
      return canSendTrailing(key, null);
    }

    // General rate limiting
    if (now - (last.time || 0) < 100) {
      return false;
    }

    lastRequestRef.current[type] = { time: now, key };
    return true;
  }

  // ================================
  // PARTIAL CLOSE REFS
  // ================================
  const partialCloseHistory = useRef(new Map());
  const lastProgressUpdate = useRef(new Map());

  // ================================
  // TRAILING STOP → SERVER
  // ================================
  const sendTrailingStopUpdate = useCallback((positionId, newSL, currentPrice, symbol) => {
    if (!ws.current || ws.current.readyState !== WebSocket.OPEN) return;

    if (!canSendRequest('trailing_stop_update', positionId)) {
      return;
    }

    safeSend({
      type: 'trailing_stop_update',
      position_id: positionId,
      new_sl: Number(newSL),
      current_price: Number(currentPrice),
      symbol,
      timestamp: Date.now(),
      request_id: `trailing_${positionId}_${Date.now()}`
    });
  }, []);

  // ================================
  // PARTIAL CLOSE FUNCTIONS
  // ================================
  const calculateProfitProgress = useCallback((position) => {
    if (!position || !position.entry || !position.tp || !position.market) return 0;

    const entry = position.entry;
    const tp = position.tp;
    const current = position.market;

    if (position.side === 'BUY') {
      if (tp <= entry) return 0;
      const totalDistance = tp - entry;
      const currentProgress = current - entry;
      return Math.max(0, Math.min(1, currentProgress / totalDistance));
    } else if (position.side === 'SELL') {
      if (tp >= entry) return 0;
      const totalDistance = entry - tp;
      const currentProgress = entry - current;
      return Math.max(0, Math.min(1, currentProgress / totalDistance));
    }

    return 0;
  }, []);

  const calculateLossProgress = useCallback((position) => {
    if (!position || !position.entry || !position.sl || !position.market) return 0;

    const entry = position.entry;
    const sl = position.sl;
    const current = position.market;

    if (position.side === 'BUY') {
      if (sl >= entry) return 0;
      const totalDistance = entry - sl;
      const currentLoss = entry - current;
      return Math.max(0, Math.min(1, currentLoss / totalDistance));
    } else if (position.side === 'SELL') {
      if (sl <= entry) return 0;
      const totalDistance = sl - entry;
      const currentLoss = current - entry;
      return Math.max(0, Math.min(1, currentLoss / totalDistance));
    }

    return 0;
  }, []);

  const executePartialClose = useCallback((positionId, closePercent, reason) => {
    if (!ws.current || ws.current.readyState !== WebSocket.OPEN) {
      console.warn('[Partial Close] WS not connected');
      return false;
    }

    const position = positionsRef.current.find(p => p.ticket === positionId);
    if (!position) {
      console.warn('[Partial Close] Position not found:', positionId);
      return false;
    }

    if (!canSendRequest('order_modify', positionId)) {
      console.log('[Partial Close] Rate limited');
      return false;
    }

    const volumeToClose = position.volume * closePercent;
    const remainingVolume = position.volume - volumeToClose;

    if (!partialCloseHistory.current.has(positionId)) {
      partialCloseHistory.current.set(positionId, {
        closedPercent: 0,
        levels: new Set(),
        originalVolume: position.volume
      });
    }

    const history = partialCloseHistory.current.get(positionId);
    history.closedPercent += closePercent;
    history.levels.add(reason);

    const payload = {
      type: 'order_modify',
      id: positionId,
      volume: parseFloat(remainingVolume.toFixed(2)),
      comment: `partial_close_${reason}_${closePercent}`,
      timestamp: Date.now(),
      request_id: `partial_${Date.now()}_${positionId}`
    };

    console.log(`📤 Partial Close ${closePercent * 100}% of position ${positionId}:`, {
      originalVolume: position.volume,
      closingVolume: volumeToClose,
      remainingVolume: remainingVolume,
      progress: calculateProfitProgress(position),
      reason: reason,
      payload: payload
    });

    const success = safeSend(payload);

    if (success && tradeSounds) {
      const audio = new Audio('https://assets.mixkit.co/sfx/preview/mixkit-correct-answer-tone-2870.mp3');
      audio.volume = 0.2;
      audio.play().catch(() => { });
    }

    return success;
  }, [tradeSounds, calculateProfitProgress]);

  const moveToBreakeven = useCallback((positionId) => {
    if (!ws.current || ws.current.readyState !== WebSocket.OPEN) return;

    const position = positionsRef.current.find(p => p.ticket === positionId);
    if (!position) return;

    if (!canSendRequest('order_modify', `breakeven_${positionId}`)) {
      return;
    }

    const shouldMove = position.side === 'BUY'
      ? (position.sl < position.entry)
      : (position.sl > position.entry);

    if (shouldMove && AUTO_TRADE_CONFIG.trailingAfterPartial) {
      safeSend({
        type: 'order_modify',
        id: positionId,
        sl: position.entry,
        comment: 'breakeven_after_partial',
        timestamp: Date.now(),
        request_id: `breakeven_${positionId}_${Date.now()}`
      });

      console.log(`📤 Moved position ${positionId} to breakeven at ${position.entry}`);
    }
  }, []);

  const checkPartialCloseOpportunities = useCallback(() => {
    if (!AUTO_TRADE_CONFIG.partialCloseEnabled) return;

    const livePositions = positionsRef.current || [];

    livePositions.forEach(position => {
      const progress = calculateProfitProgress(position);

      if (progress > 0 && progress < 1) {
        const positionId = position.ticket;
        const lastProgress = lastProgressUpdate.current.get(positionId);

        if (lastProgress &&
          Math.abs(progress - lastProgress.progress) < AUTO_TRADE_CONFIG.minProgressUpdate) {
          return;
        }

        lastProgressUpdate.current.set(positionId, {
          progress: progress,
          time: Date.now()
        });

        AUTO_TRADE_CONFIG.partialCloseLevels.forEach(level => {
          const history = partialCloseHistory.current.get(positionId) || {
            closedPercent: 0,
            levels: new Set(),
            originalVolume: position.volume
          };

          const levelKey = `progress_${level.progress}`;
          if (progress >= level.progress &&
            !history.levels.has(levelKey) &&
            history.closedPercent < 0.95) {

            console.log(`✅ Partial close triggered for position ${positionId}:`, {
              progress: (progress * 100).toFixed(1) + '%',
              level: level.description,
              closePercent: level.closePercent * 100 + '%',
              currentVolume: position.volume
            });

            executePartialClose(positionId, level.closePercent, levelKey);

            if (progress >= AUTO_TRADE_CONFIG.breakevenAt && !history.levels.has('breakeven_moved')) {
              moveToBreakeven(positionId);
              history.levels.add('breakeven_moved');
            }
          }
        });
      }
    });
  }, [executePartialClose, moveToBreakeven, calculateProfitProgress]);

  const historyReady = useRef(false);
  const reconnectTimeout = useRef(null);
  const reconnectAttempts = useRef(0);
  const maxReconnectAttempts = 5;

  const isSwitching = useRef(false);
  const pendingHistory = useRef(null);

  const processedSignals = useRef(new Map());
  const signalCooldown = useRef(null);

  // ==========================================
  // COMPONENT STATE
  // ==========================================
  const state = useRef({
    bucketMs: null,
    bar: null,
    ema: {},
    rsi: rsiInit(14),
    volume: 0,
    utbot: utbotInit({
      multiplier: 2,
      atrPeriod: 26,
      slMultiplier: 2,
      rrRatio: 1.5,
      trailingEnabled: true
    })
  });

  // FIXED: Initialize with 0 values
  const [currentTick, setCurrentTick] = useState({
    bid: 0,
    ask: 0,
    spread: 0
  });

  // Debug currentTick updates
  useEffect(() => {
    // console.log('🔄 currentTick updated:', {
    //   bid: currentTick.bid,
    //   ask: currentTick.ask,
    //   spread: currentTick.spread,
    //   time: new Date().toISOString()
    // });
  }, [currentTick]);

  const [marketStatus, setMarketStatus] = useState({
    trend: 'bullish',
    volatility: 'medium',
    session: 'London',
    volume: 'High'
  });

  const [signals, setSignals] = useState({
    buy: [],
    sell: [],
    lastBuy: null,
    lastSell: null,
    activeSignal: null,
    signalHistory: [],
    pendingSignal: null
  });

  const [legend, setLegend] = useState({
    o: 0,
    h: 0,
    l: 0,
    c: 0,
    emas: {},
    rsi: 0,
    change: 0,
    vwap: 0,
    atr: 0,
    utStop: null,
    utSignal: null,
    utPosition: null,
    currentSignal: null
  });

  const [account, setAccount] = useState({
    equity: 10045.23,
    balance: 10000.00,
    margin: 245.67,
    freeMargin: 9799.33,
    profit: 45.23,
    leverage: 100,
    marginLevel: 420.5
  });

  const [positions, setPositions] = useState([]);
  const positionsRef = useRef([]);

  const [quickOrder, setQuickOrder] = useState({
    volume: 0.1,
    slPips: 20,
    tpPips: 30,
    slPrice: 0,
    tpPrice: 0,
    riskPercent: 1,
    lotMode: 'fixed'
  });

  // ==========================================
  // PERFORMANCE TRACKING FUNCTIONS
  // ==========================================
  const updatePerformanceStats = useCallback((newClosedPosition) => {
    if (!newClosedPosition) return;

    setClosedPositions(prev => {
      const updated = [newClosedPosition, ...prev].slice(0, 100);
      return updated;
    });

    // Request updated performance stats from server
    if (ws.current?.readyState === WebSocket.OPEN) {
      setTimeout(() => {
        safeSend({ type: 'get_performance' });
      }, 500);
    }
  }, []);

  // Performance data getter function
  const getPerformanceValue = useCallback((data, path, defaultValue = 0) => {
    if (!data) return defaultValue;

    const keys = path.split('.');
    let current = data;

    for (const key of keys) {
      if (current === undefined || current === null || typeof current !== 'object') {
        return defaultValue;
      }
      current = current[key];
    }

    // Handle NaN and Infinity
    if (current === 'NaN' || current === 'Infinity' || current === '-Infinity') {
      return defaultValue;
    }

    if (typeof current === 'string') {
      // Try to parse as number
      const num = parseFloat(current);
      return isNaN(num) ? defaultValue : num;
    }

    return current !== undefined && current !== null ? current : defaultValue;
  }, []);

  // ==========================================
  // POSITION MANAGEMENT
  // ==========================================
  const getPositionStats = useCallback(() => {
    const livePositions = positionsRef.current || [];

    const totalPositions = livePositions.length;
    const buyPositions = livePositions.filter(p => p.side === 'BUY').length;
    const sellPositions = livePositions.filter(p => p.side === 'SELL').length;

    const totalVolume = livePositions.reduce((s, p) => s + (p.volume || 0), 0);
    const buyVolume = livePositions
      .filter(p => p.side === 'BUY')
      .reduce((s, p) => s + (p.volume || 0), 0);
    const sellVolume = livePositions
      .filter(p => p.side === 'SELL')
      .reduce((s, p) => s + (p.volume || 0), 0);

    return {
      total: totalPositions,
      buy: buyPositions,
      sell: sellPositions,
      totalVolume,
      buyVolume,
      sellVolume,
      atLimit: totalPositions >= AUTO_TRADE_CONFIG.maxTotalPositions,
      buyAtLimit: buyPositions >= AUTO_TRADE_CONFIG.maxSameDirection,
      sellAtLimit: sellPositions >= AUTO_TRADE_CONFIG.maxSameDirection
    };
  }, []);

  // FIXED: canOpenPosition function
  const canOpenPosition = useCallback((direction) => {
    if (!ws.current || ws.current.readyState !== WebSocket.OPEN) {
      console.log('❌ WebSocket not connected');
      return false;
    }

    // Get current positions directly from the ref
    const currentPositions = positionsRef.current || [];

    const totalPositions = currentPositions.length;
    const buyPositions = currentPositions.filter(p => p.side === 'BUY').length;
    const sellPositions = currentPositions.filter(p => p.side === 'SELL').length;

    // console.log('🔍 Position check:', {
    //   direction,
    //   total: totalPositions,
    //   buy: buyPositions,
    //   sell: sellPositions,
    //   maxTotal: AUTO_TRADE_CONFIG.maxTotalPositions,
    //   maxSameDir: AUTO_TRADE_CONFIG.maxSameDirection,
    //   positions: currentPositions.map(p => ({ ticket: p.ticket, side: p.side }))
    // });

    if (totalPositions >= AUTO_TRADE_CONFIG.maxTotalPositions) {
      //console.log('❌ Position limit reached:', totalPositions, '/', AUTO_TRADE_CONFIG.maxTotalPositions);
      return false;
    }

    if (direction === 'BUY' && buyPositions >= AUTO_TRADE_CONFIG.maxSameDirection) {
      //console.log('❌ Buy position limit reached:', buyPositions, '/', AUTO_TRADE_CONFIG.maxSameDirection);
      return false;
    }

    if (direction === 'SELL' && sellPositions >= AUTO_TRADE_CONFIG.maxSameDirection) {
      //console.log('❌ Sell position limit reached:', sellPositions, '/', AUTO_TRADE_CONFIG.maxSameDirection);
      return false;
    }

    // Use currentTick.bid directly (not from dependency)
    const currentBid = currentTick.bid;
    const requiredMargin = quickOrder.volume * currentBid * (1 / account.leverage || 100);
    if (account.freeMargin < requiredMargin * 2) {
      console.log('❌ Insufficient margin:', account.freeMargin.toFixed(2), '<', requiredMargin.toFixed(2) * 2);
      return false;
    }

    if (autoTradeStats.todayTrades >= autoTradeStats.dailyLimit) {
      //console.log('❌ Daily trade limit reached:', autoTradeStats.todayTrades, '/', autoTradeStats.dailyLimit);
      return false;
    }

    if (autoTradeStats.cooldownActive) {
      //console.log('❌ Cooldown active');
      return false;
    }

    //console.log('✅ Position check passed for', direction);
    return true;
  }, [quickOrder.volume, account.freeMargin, account.leverage, autoTradeStats.todayTrades, autoTradeStats.dailyLimit, autoTradeStats.cooldownActive]);

  const isSignalValid = useCallback((signalType, bid, ask, ema9Value, rsiValue, session) => {
    const signalPrice = signalType === 'BUY' ? ask : bid;

    console.log('🔍 isSignalValid check:', {
      signalType,
      signalPrice,
      bid,
      ask,
      ema9: ema9Value || 0
    });

    // Trend confirmation with EMA
    if (signalType === 'BUY') {
      if (signalPrice < ((ema9Value || 0) + 0.1)) {
        console.log('❌ Signal invalid: Price below EMA9 + 0.1');
        return false;
      }
    }

    if (signalType === 'SELL') {
      if (signalPrice > ((ema9Value || 0) - 0.1)) {
        console.log('❌ Signal invalid: Price above EMA9 - 0.1');
        return false;
      }
    }

    // RSI filter
    if (rsiValue) {
      if (signalType === 'BUY' && rsiValue > 70) {
        console.log('❌ Signal invalid: RSI > 70 for BUY');
        return false;
      }
      if (signalType === 'SELL' && rsiValue < 30) {
        console.log('❌ Signal invalid: RSI < 30 for SELL');
        return false;
      }
    }

    // Session filter
    if (AUTO_TRADE_CONFIG.tradeSessionOnly) {
      if (!AUTO_TRADE_CONFIG.allowedSessions.includes(session)) {
        console.log('❌ Signal invalid: Not in allowed session:', session);
        return false;
      }
    }

    // Volatility filter
    if (marketStatus.volatility === 'high' && AUTO_TRADE_CONFIG.riskPerTrade > 0.01) {
      console.log('❌ Signal invalid: High volatility, risk too high');
      return false;
    }

    console.log('✅ Signal is valid for', signalType);
    return true;
  }, [marketStatus.volatility]); // Minimal dependencies
  // ==========================================
  // WEBSOCKET MANAGEMENT
  // ==========================================
  const connectWebSocket = useCallback(() => {
    if (ws.current?.readyState === WebSocket.OPEN) {
      console.log('WebSocket already connected');
      return;
    }

    console.log('Connecting to WebSocket...');
    setConnectionStatus('connecting');

    try {
      const socket = new WebSocket(WS_URL);
      ws.current = socket;

      socket.onopen = () => {
        console.log('Alpha Terminal connected');
        setConnectionStatus('connected');
        reconnectAttempts.current = 0;

        socket.send(JSON.stringify({
          type: 'subscribe',
          symbol: activeSymbol.name,
          pulse_ms: activeTimeframe.ms
        }));

        // Request initial data
        socket.send(JSON.stringify({
          type: 'get_positions',
          request_id: 'initial_positions'
        }));

        socket.send(JSON.stringify({
          type: 'get_performance'
        }));

        socket.send(JSON.stringify({
          type: 'get_closed_positions',
          limit: 50
        }));
      };

      socket.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);

          // Clear pending request if response received
          if (msg.request_id) {
            pendingRequests.current.delete(msg.request_id);
          }

          // FIXED: Handle tick messages FIRST
          if (msg.type === 'tick') {
            // console.log('🎯 Received tick:', {
            //   bid: msg.bid,
            //   ask: msg.ask,
            //   symbol: msg.symbol,
            //   time: new Date(msg.t).toISOString()
            // });

            // Update currentTick immediately
            setCurrentTick({
              bid: msg.bid,
              ask: msg.ask,
              spread: Math.abs(msg.ask - msg.bid)
            });

            // Also call handleTick for chart updates
            handleTick(msg);
            return;
          }

          // Handle other message types
          if (msg.type === 'performance_summary') {
            setPerformanceStats(msg.data || {});
          }

          if (msg.type === 'closed_positions') {
            setClosedPositions(msg.data || []);
          }

          if (msg.type === 'performance_update') {
            setPerformanceStats(prev => ({
              ...prev,
              ...msg.data
            }));
          }

          if (msg.type === 'history') {
            if (isSwitching.current) {
              pendingHistory.current = msg.bars;
              applyBufferedHistory();
            } else {
              handleHistory(msg.bars);
            }
          }

          if (msg.type === 'account_update') {
            setAccount(msg.data);
          }

          if (msg.type === 'positions_update') {
            //console.log('📋 Positions update received:', msg.data?.length || 0, 'positions');

            const formattedPositions = (msg.data || []).map(pos => ({
              id: pos.ticket,
              ticket: pos.ticket,
              account: 'Main',
              symbol: pos.symbol,
              side: pos.side || (pos.type === 'buy' ? 'BUY' : 'SELL'),
              volume: pos.volume,
              entry: pos.openPrice || pos.price_open || pos.entry,
              market: pos.price_current || pos.currentPrice,
              sl: pos.sl,
              tp: pos.tp,
              pnl: pos.profit,
              source: 'broker'
            }));

            //console.log('📋 Formatted positions:', formattedPositions);
            setPositions(formattedPositions);
            positionsRef.current = formattedPositions;

            // Clean up partial close history for closed positions
            const currentTickets = new Set(formattedPositions.map(p => p.ticket));
            for (const [ticket] of partialCloseHistory.current) {
              if (!currentTickets.has(ticket)) {
                partialCloseHistory.current.delete(ticket);
                lastProgressUpdate.current.delete(ticket);
              }
            }
          }

          if (msg.type === 'market_status') {
            setMarketStatus({
              trend: msg.trend,
              volatility: msg.volatility,
              session: msg.session,
              volume: 'High'
            });
          }

          if (msg.type === 'order_result') {
            if (msg.status === 'success') {
              setAutoTradeStats(prev => ({
                ...prev,
                totalTrades: prev.totalTrades + 1,
                todayTrades: prev.todayTrades + 1,
                lastTradeTime: Date.now()
              }));

              setAutoTradeStats(prev => ({ ...prev, cooldownActive: true }));
              setTimeout(() => {
                setAutoTradeStats(prev => ({ ...prev, cooldownActive: false }));
              }, AUTO_TRADE_CONFIG.cooldownAfterSignal);
            }
          }

          if (msg.type === 'close_result') {
            console.log('Close result:', msg);
            if (msg.status === 'success') {
              if (msg.closed_position) {
                const closedPos = {
                  ticket: msg.closed_position.ticket,
                  symbol: msg.closed_position.symbol,
                  side: msg.closed_position.type === 'buy' ? 'BUY' : 'SELL',
                  type: msg.closed_position.type,
                  volume: msg.closed_position.volume,
                  open_price: msg.closed_position.open_price,
                  close_price: msg.closed_position.close_price,
                  sl: msg.closed_position.sl,
                  tp: msg.closed_position.tp,
                  profit: msg.closed_position.profit,
                  pnl: msg.closed_position.profit,
                  open_time: msg.closed_position.open_time,
                  close_time: msg.closed_position.close_time,
                  closeTime: Date.now(),
                  duration_seconds: msg.closed_position.duration_seconds,
                  comment: msg.closed_position.comment
                };

                updatePerformanceStats(closedPos);

                if (ws.current?.readyState === WebSocket.OPEN) {
                  setTimeout(() => {
                    safeSend({ type: 'get_performance' });
                    safeSend({ type: 'get_closed_positions', limit: 50 });
                  }, 1000);
                }
              }
            }
          }

          if (msg.type === 'modify_result') {
            console.log('Modify result:', msg);
          }

        } catch (error) {
          console.error('WebSocket message error:', error, ev.data);
        }
      };

      socket.onerror = (error) => {
        console.error('WebSocket error:', error);
        setConnectionStatus('error');
      };

      socket.onclose = (event) => {
        console.log('WebSocket disconnected:', event.code, event.reason);
        setConnectionStatus('disconnected');

        if (event.code !== 1000 && reconnectAttempts.current < maxReconnectAttempts) {
          reconnectAttempts.current += 1;
          const delay = Math.min(3000 * reconnectAttempts.current, 10000);

          console.log(`Reconnecting in ${delay}ms (attempt ${reconnectAttempts.current}/${maxReconnectAttempts})`);

          reconnectTimeout.current = setTimeout(() => {
            connectWebSocket();
          }, delay);
        }
      };
    } catch (error) {
      console.error('Failed to create WebSocket:', error);
      setConnectionStatus('error');
    }
  }, [activeSymbol.name, activeTimeframe.ms, updatePerformanceStats]);

  const disconnectWebSocket = useCallback(() => {
    if (reconnectTimeout.current) {
      clearTimeout(reconnectTimeout.current);
      reconnectTimeout.current = null;
    }

    if (ws.current) {
      if (ws.current.readyState === WebSocket.OPEN) {
        ws.current.close(1000, 'Component unmounting');
      }
      ws.current = null;
    }
  }, []);

  // ==========================================
  // CHART SWITCHING
  // ==========================================
  const switchChart = useCallback((newSymbol = null, newTimeframe = null) => {
    const symbolToUse = newSymbol || activeSymbol;
    const timeframeToUse = newTimeframe || activeTimeframe;

    if (symbolToUse.name === activeSymbol.name &&
      timeframeToUse.id === activeTimeframe.id) {
      return;
    }

    isSwitching.current = true;
    historyReady.current = false;
    pendingHistory.current = null;
    setIsChartLoading(true);

    state.current = {
      bucketMs: null,
      bar: null,
      ema: {},
      rsi: rsiInit(14),
      volume: 0,
      utbot: utbotInit({
        multiplier: 2,
        atrPeriod: 26,
        slMultiplier: 2,
        rrRatio: 1.5,
        trailingEnabled: true
      })
    };

    processedSignals.current = new Map();
    partialCloseHistory.current.clear();
    lastProgressUpdate.current.clear();

    setSignals({
      buy: [],
      sell: [],
      lastBuy: null,
      lastSell: null,
      activeSignal: null,
      signalHistory: [],
      pendingSignal: null
    });

    setLegend(prev => ({
      ...prev,
      utStop: null,
      utSignal: null,
      utPosition: null,
      currentSignal: null
    }));

    if (signalCooldown.current) {
      clearTimeout(signalCooldown.current);
      signalCooldown.current = null;
    }

    setAutoTradeStats(prev => ({
      ...prev,
      cooldownActive: false
    }));

    if (newSymbol) setActiveSymbol(newSymbol);
    if (newTimeframe) setActiveTimeframe(timeframeToUse);

    if (ws.current?.readyState === WebSocket.OPEN) {
      safeSend({
        type: 'subscribe',
        symbol: symbolToUse.name,
        pulse_ms: timeframeToUse.ms
      });
    }

    requestAnimationFrame(() => {
      if (series.current.candles) {
        series.current.candles.setData([]);
      }
      Object.values(series.current.ema).forEach(s => s?.setData([]));
      series.current.volume?.setData([]);
      if (series.current.utStop) {
        series.current.utStop.setData([]);
      }
      if (series.current.buySignals) {
        series.current.buySignals.setData([]);
      }
      if (series.current.sellSignals) {
        series.current.sellSignals.setData([]);
      }
    });
  }, [activeSymbol, activeTimeframe]);

  const applyBufferedHistory = useCallback(() => {
    const bars = pendingHistory.current;
    if (!bars || !chart.current) return;

    requestAnimationFrame(() => {
      const timeScale = chart.current.timeScale();
      const visibleRange = timeScale.getVisibleLogicalRange();

      const emaData = {};
      EMA_CONFIG.forEach(c => emaData[c.len] = []);
      let rsiState = rsiInit(14);
      const volumeData = [];

      bars.forEach(bar => {
        EMA_CONFIG.forEach(c => {
          state.current.ema[c.len] = emaUpdate(state.current.ema[c.len], bar.close, c.len);
          emaData[c.len].push({ time: bar.time, value: state.current.ema[c.len] });
        });
        rsiUpdate(rsiState, bar.close);
        if (showVolumePanel && bar.volume) {
          volumeData.push({
            time: bar.time,
            value: bar.volume,
            color: bar.close >= bar.open ? theme.up + '80' : theme.down + '80'
          });
        }
      });

      if (series.current.candles) {
        series.current.candles.setData(bars);
      }
      EMA_CONFIG.forEach(c => {
        if (series.current.ema[c.len]) series.current.ema[c.len].setData(emaData[c.len]);
      });
      if (showVolumePanel && series.current.volume) {
        series.current.volume.setData(volumeData);
      }

      const lastBar = bars.at(-1);
      state.current.bar = { ...lastBar };
      state.current.bucketMs = bucketMs(lastBar.time * 1000, activeTimeframe.ms);
      state.current.rsi = rsiState;

      setLegend({
        o: lastBar.open,
        h: lastBar.high,
        l: lastBar.low,
        c: lastBar.close,
        change: ((lastBar.close - lastBar.open) / lastBar.open * 100),
        emas: state.current.ema,
        rsi: rsiState.value
      });

      if (visibleRange) {
        setTimeout(() => {
          timeScale.setVisibleLogicalRange(visibleRange);
        }, 10);
      } else {
        timeScale.fitContent();
      }

      historyReady.current = true;
      isSwitching.current = false;
      pendingHistory.current = null;
      setIsChartLoading(false);
    });
  }, [activeTimeframe.ms, theme, showVolumePanel]);

  // ==========================================
  // EFFECTS
  // ==========================================
  useEffect(() => {
    connectWebSocket();

    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);

    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const timeToMidnight = nextMidnight.getTime() - now.getTime();

    const dailyResetTimer = setTimeout(() => {
      setAutoTradeStats(prev => ({ ...prev, todayTrades: 0 }));
    }, timeToMidnight);

    return () => {
      clearInterval(timer);
      clearTimeout(dailyResetTimer);
      disconnectWebSocket();
    };
  }, []);

  useEffect(() => {
    if (!isSwitching.current && ws.current?.readyState === WebSocket.OPEN) {
      switchChart();
    }
  }, [activeSymbol, activeTimeframe, switchChart]);

  // ==========================================
  // CHART INITIALIZATION
  // ==========================================
  useEffect(() => {
    chart.current = createChart(chartContainerRef.current, {
      layout: {
        background: { color: theme.chartBg },
        textColor: theme.textPrimary,
        fontFamily: "'JetBrains Mono', monospace",
        fontSize: 11
      },
      grid: {
        vertLines: { color: theme.grid + '40', style: LineStyle.SparseDotted },
        horzLines: { color: theme.grid + '40', style: LineStyle.SparseDotted }
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: theme.accent + '80', width: 1, style: LineStyle.Dashed },
        horzLine: { color: theme.accent + '80', width: 1, style: LineStyle.Dashed }
      },
      rightPriceScale: {
        borderColor: theme.grid + '40',
        scaleMargins: { top: showVolumePanel ? 0.1 : 0.05, bottom: 0.05 }
      },
      leftPriceScale: { visible: false },
      timeScale: {
        borderColor: theme.grid + '40',
        timeVisible: true,
        secondsVisible: activeTimeframe.ms < 60000,
        rightOffset: 2,
        barSpacing: 6,
        minBarSpacing: 1,
        fixLeftEdge: false,
        fixRightEdge: false,
        rightBarStaysOnScroll: false,
        lockVisibleTimeRangeOnResize: false,
        shiftVisibleRangeOnNewBar: false
      },
      watermark: {
        color: 'rgba(100, 100, 100, 0.03)',
        visible: true,
        text: `${activeSymbol.name}`,
        fontSize: 32,
        fontFamily: "'Inter', sans-serif",
        fontStyle: 'italic'
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true
      },
      handleScale: {
        axisPressedMouseMove: true,
        mouseWheel: true,
        pinch: true
      }
    });

    if (showVolumePanel) {
      series.current.volume = chart.current.addHistogramSeries({
        priceFormat: { type: 'volume' },
        priceScaleId: 'volume',
        color: theme.textSecondary + '60',
      });
      chart.current.priceScale('volume').applyOptions({
        scaleMargins: { top: 0.85, bottom: 0 },
      });
    }

    series.current.candles = chart.current.addCandlestickSeries({
      upColor: theme.up,
      downColor: theme.down,
      borderUpColor: theme.up + '80',
      borderDownColor: theme.down + '80',
      wickUpColor: theme.up + '80',
      wickDownColor: theme.down + '80',
      priceFormat: { minMove: activeSymbol.digits === 5 ? 0.00001 : 0.001 }
    });

    series.current.utStop = chart.current.addLineSeries({
      color: '#F59E0B',
      lineWidth: 1.5,
      lineStyle: LineStyle.Dashed,
      crosshairMarkerVisible: true,
      lastValueVisible: true,
      priceLineVisible: false,
      priceScaleId: 'right',
      title: 'Stop'
    });

    series.current.buySignals = chart.current.addLineSeries({
      color: '#10B981',
      lineWidth: 0,
      crosshairMarkerVisible: false,
      lastValueVisible: false,
      priceLineVisible: false,
      priceScaleId: 'right'
    });

    series.current.sellSignals = chart.current.addLineSeries({
      color: '#EF4444',
      lineWidth: 0,
      crosshairMarkerVisible: false,
      lastValueVisible: false,
      priceLineVisible: false,
      priceScaleId: 'right'
    });

    EMA_CONFIG.forEach(c => {
      if (c.visible) {
        series.current.ema[c.len] = chart.current.addLineSeries({
          color: c.color,
          lineWidth: 1.2,
          crosshairMarkerVisible: false,
          lastValueVisible: false,
          priceLineVisible: false,
          lineStyle: c.len === 200 ? LineStyle.Dashed : LineStyle.Solid
        });
      }
    });

    chart.current.subscribeCrosshairMove(param => {
      if (param.time) {
        const candle = param.seriesData.get(series.current.candles);
        const emaValues = {};
        EMA_CONFIG.forEach(c => {
          if (series.current.ema[c.len]) {
            const v = param.seriesData.get(series.current.ema[c.len]);
            if (v) emaValues[c.len] = v.value;
          }
        });
        if (candle) {
          const change = ((candle.close - candle.open) / candle.open * 100);
          setLegend(prev => ({
            ...prev,
            o: candle.open,
            h: candle.high,
            l: candle.low,
            c: candle.close,
            change,
            emas: emaValues
          }));
        }
      }
    });

    const handleResize = () => {
      if (chartAreaRef.current && chart.current) {
        const { clientWidth, clientHeight } = chartAreaRef.current;
        const chartWidth = clientWidth;
        const chartHeight = clientHeight;
        chart.current.resize(chartWidth, chartHeight);
      }
    };

    const ro = new ResizeObserver(handleResize);
    if (chartAreaRef.current) ro.observe(chartAreaRef.current);

    return () => {
      ro.disconnect();
      if (chart.current) {
        chart.current.remove();
        chart.current = null;
      }
    };
  }, [theme, showVolumePanel]);

  // ==========================================
  // DATA HANDLERS
  // ==========================================
  const handleHistory = useCallback((bars) => {
    const emaData = {};
    EMA_CONFIG.forEach(c => emaData[c.len] = []);
    let rsiState = rsiInit(14);
    const volumeData = [];

    state.current.utbot = utbotInit({
      multiplier: 2,
      atrPeriod: 26,
      slMultiplier: 2,
      rrRatio: 1.5,
      trailingEnabled: true
    });

    bars.forEach(bar => {
      EMA_CONFIG.forEach(c => {
        state.current.ema[c.len] = emaUpdate(state.current.ema[c.len], bar.close, c.len);
        emaData[c.len].push({ time: bar.time, value: state.current.ema[c.len] });
      });
      rsiUpdate(rsiState, bar.close);
      if (showVolumePanel && bar.volume) {
        volumeData.push({
          time: bar.time,
          value: bar.volume,
          color: bar.close >= bar.open ? theme.up + '80' : theme.down + '80'
        });
      }

      const candle = {
        time: bar.time,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume || 1
      };
      utbotUpdate(state.current.utbot, candle);
    });

    series.current.candles.setData(bars);
    EMA_CONFIG.forEach(c => {
      if (series.current.ema[c.len]) series.current.ema[c.len].setData(emaData[c.len]);
    });
    if (showVolumePanel && series.current.volume) {
      series.current.volume.setData(volumeData);
    }

    const lastBar = bars.at(-1);
    state.current.bar = { ...lastBar };
    state.current.bucketMs = bucketMs(lastBar.time * 1000, activeTimeframe.ms);
    state.current.rsi = rsiState;
    historyReady.current = true;

    setLegend({
      o: lastBar.open,
      h: lastBar.high,
      l: lastBar.low,
      c: lastBar.close,
      change: ((lastBar.close - lastBar.open) / lastBar.open * 100),
      emas: state.current.ema,
      rsi: rsiState.value
    });

    if (state.current.utbot.result && state.current.utbot.candles.length > 0) {
      const utStopData = [];
      const buySignalData = [];
      const sellSignalData = [];

      for (let i = 0; i < state.current.utbot.candles.length; i++) {
        const candle = state.current.utbot.candles[i];
        const stop = state.current.utbot.result.trailingStop[i];

        if (stop !== undefined && stop > 0) {
          utStopData.push({
            time: candle.time,
            value: stop
          });
        }

        if (state.current.utbot.result.signals.buy[i]) {
          buySignalData.push({
            time: candle.time,
            value: candle.low - (candle.high - candle.low) * 0.1
          });
        }

        if (state.current.utbot.result.signals.sell[i]) {
          sellSignalData.push({
            time: candle.time,
            value: candle.high + (candle.high - candle.low) * 0.1
          });
        }
      }

      if (series.current.utStop) {
        series.current.utStop.setData(utStopData);
      }

      if (series.current.buySignals && buySignalData.length > 0) {
        series.current.buySignals.setData(buySignalData);
      }

      if (series.current.sellSignals && sellSignalData.length > 0) {
        series.current.sellSignals.setData(sellSignalData);
      }

      const utStatus = getUTBotStatus(state.current.utbot);

      setLegend(prev => ({
        ...prev,
        utStop: utStatus.trailingStop,
        utSignal: utStatus.signal,
        utPosition: utStatus.position
      }));
    }

    requestAnimationFrame(() => {
      chart.current?.timeScale().fitContent();
    });
  }, [activeTimeframe.ms, theme, showVolumePanel]);

  // FIXED: handleTick function
  const handleTick = useCallback((msg) => {
    // Always update currentTick first (already done in WebSocket handler)
    // console.log('📈 Processing tick for chart:', {
    //   bid: msg.bid,
    //   ask: msg.ask,
    //   time: msg.t
    // });

    // Only return early for chart-specific logic
    if (!historyReady.current || isSwitching.current) {
      console.log('⏸️ Skipping chart update (history not ready or switching)');
      return;
    }

    const price = msg.last > 0 ? msg.last : (msg.bid + msg.ask) / 2;
    const bMs = bucketMs(msg.t, activeTimeframe.ms);
    const time = Math.floor(bMs / 1000);

    if (state.current.bucketMs !== null && bMs < state.current.bucketMs) return;

    if (state.current.bucketMs !== null && bMs !== state.current.bucketMs) {
      const closedBar = state.current.bar;
      EMA_CONFIG.forEach(c => {
        state.current.ema[c.len] = emaUpdate(state.current.ema[c.len], closedBar.close, c.len);
        if (series.current.ema[c.len]) {
          series.current.ema[c.len].update({ time: closedBar.time, value: state.current.ema[c.len] });
        }
      });
      rsiUpdate(state.current.rsi, closedBar.close);

      state.current.bucketMs = bMs;
      state.current.bar = { time, open: price, high: price, low: price, close: price, volume: 1 };
    } else {
      state.current.bar.high = Math.max(state.current.bar.high, price);
      state.current.bar.low = Math.min(state.current.bar.low, price);
      state.current.bar.close = price;
      state.current.bar.volume = (state.current.bar.volume || 0) + 1;
    }

    if (series.current.candles) {
      series.current.candles.update(state.current.bar);
    }
    if (showVolumePanel && series.current.volume) {
      series.current.volume.update({
        time: state.current.bar.time,
        value: state.current.bar.volume,
        color: price >= state.current.bar.open ? theme.up + '80' : theme.down + '80'
      });
    }

    setLegend(prev => ({
      ...prev,
      o: state.current.bar.open,
      h: state.current.bar.high,
      l: state.current.bar.low,
      c: state.current.bar.close,
      change: ((state.current.bar.close - state.current.bar.open) / state.current.bar.open * 100),
      rsi: state.current.rsi.value
    }));

    if (state.current.bar) {
      const candle = {
        time: state.current.bar.time,
        open: state.current.bar.open,
        high: state.current.bar.high,
        low: state.current.bar.low,
        close: state.current.bar.close,
        volume: state.current.bar.volume || 1
      };

      utbotUpdate(state.current.utbot, candle);

      if (AUTO_TRADE_CONFIG.partialCloseEnabled) {
        checkPartialCloseOpportunities();
      }

      const utStatus = getUTBotStatus(state.current.utbot);
      const newSL = utStatus?.trailingStop;

      if (
        !Number.isFinite(newSL) ||
        !ws.current ||
        ws.current.readyState !== WebSocket.OPEN
      ) {
        return;
      }

      const livePositions = positionsRef.current;

      livePositions
        .filter(pos =>
          pos.ticket &&
          pos.ticket !== 123456 &&
          pos.symbol === activeSymbol.name &&
          Number.isFinite(pos.sl) &&
          pos.sl > 0 &&
          pos.source === 'broker'
        )
        .forEach(pos => {
          if (pos.side === 'BUY') {
            if (newSL <= pos.sl || newSL < pos.entry || pos.pnl < 0) return;

            sendTrailingStopUpdate(
              pos.ticket,
              newSL,
              currentTick.bid,
              pos.symbol
            );
          }

          if (pos.side === 'SELL') {
            if (newSL >= pos.sl || newSL > pos.entry || pos.pnl < 0) return;

            sendTrailingStopUpdate(
              pos.ticket,
              newSL,
              currentTick.ask,
              pos.symbol
            );
          }
        });

      if (series.current.utStop && utStatus.trailingStop) {
        series.current.utStop.update({
          time: state.current.bar.time,
          value: utStatus.trailingStop
        });
      }

      if (utStatus.lastSignal && state.current.bar.time) {
        const lastSignal = utStatus.lastSignal;

        if (!lastSignal || !lastSignal.type || !lastSignal.entry) {
          setLegend(prev => ({
            ...prev,
            utStop: utStatus.trailingStop,
            utSignal: utStatus.signal,
            utPosition: utStatus.position
          }));
          return;
        }

        const signalType = lastSignal.type;
        const signalPrice = lastSignal.entry;
        const signalTime = state.current.bar.time;

        if (!processedSignals.current || typeof processedSignals.current.get !== 'function') {
          processedSignals.current = new Map();
        }

        const signalKey = `${signalType}_${signalPrice.toFixed(3)}_${signalTime}`;

        if (processedSignals.current.has(signalKey)) {
          setLegend(prev => ({
            ...prev,
            utStop: utStatus.trailingStop,
            utSignal: utStatus.signal,
            utPosition: utStatus.position
          }));
          return;
        }

        const lastProcessedTime = processedSignals.current.get(signalType + '_time');
        if (lastProcessedTime && (signalTime - lastProcessedTime < 10)) {
          setLegend(prev => ({
            ...prev,
            utStop: utStatus.trailingStop,
            utSignal: utStatus.signal,
            utPosition: utStatus.position
          }));
          return;
        }

        processedSignals.current.set(signalKey, {
          time: signalTime,
          price: signalPrice
        });

        processedSignals.current.set(signalType + '_time', signalTime);

        // Clean up old signals
        if (processedSignals.current.size > 50) {
          const now = Date.now() / 1000;
          for (const [key, value] of processedSignals.current.entries()) {
            if (typeof value === 'number' && now - value > 300) {
              processedSignals.current.delete(key);
            } else if (typeof value === 'object' && now - value.time > 600) {
              processedSignals.current.delete(key);
            }
          }
        }

        console.log(`🤖 Bot ${signalType} signal at ${signalPrice.toFixed(5)}`);

        setSignals(prev => {
          const newSignalHistory = [...prev.signalHistory, {
            type: signalType,
            price: signalPrice,
            time: signalTime,
            symbol: activeSymbol.name,
            timestamp: Date.now(),
            sl: lastSignal.sl,
            tp: lastSignal.tp,
            risk: lastSignal.risk,
            reward: lastSignal.reward
          }].slice(-20);

          return {
            ...prev,
            activeSignal: signalType,
            [`last${signalType}`]: {
              time: signalTime,
              price: signalPrice,
              timestamp: Date.now(),
              sl: lastSignal.sl,
              tp: lastSignal.tp
            },
            signalHistory: newSignalHistory,
            pendingSignal: {
              type: signalType,
              price: signalPrice,
              time: signalTime,
              sl: lastSignal.sl,
              tp: lastSignal.tp
            }
          };
        });

        setLegend(prev => ({
          ...prev,
          currentSignal: {
            type: signalType,
            price: signalPrice,
            time: signalTime,
            sl: lastSignal.sl,
            tp: lastSignal.tp
          },
          utStop: utStatus.trailingStop,
          utSignal: utStatus.signal,
          utPosition: utStatus.position
        }));

        if (tradeSounds) {
          const audio = new Audio(signalType === 'BUY'
            ? 'https://assets.mixkit.co/sfx/preview/mixkit-winning-chimes-2015.mp3'
            : 'https://assets.mixkit.co/sfx/preview/mixkit-warning-alarm-buzzer-1250.mp3'
          );
          audio.volume = 0.3;
          audio.play().catch(() => { });
        }

        if (autoTrade && ws.current?.readyState === WebSocket.OPEN) {
          console.log('✅ Auto-trade: Basic conditions met');
          console.log('📋 Current positions from ref:', positionsRef.current.length);
          console.log('📋 Current positions from state:', positions.length);
          // Get all values at the time of checking
          const currentBid = currentTick.bid;
          const currentAsk = currentTick.ask;
          const currentEma9 = state.current.ema[9] || 0;
          const currentRsi = legend.rsi;
          const currentSession = marketStatus.session;

          console.log('📊 Current values for validation:', {
            currentBid,
            currentAsk,
            currentEma9,
            currentRsi,
            currentSession
          });
          if (canOpenPosition(signalType) && isSignalValid(signalType, currentBid, currentAsk, currentEma9, currentRsi, currentSession)) {
            console.log('✅ Auto-trade: All validation checks passed');

            if (!lastSignal.sl || !lastSignal.tp) {
              console.error('❌ Auto-trade: Bot signal missing SL/TP:', lastSignal);
              return;
            }

            const getPipValue = (symbol) => {
              const symbolName = symbol.toUpperCase();
              if (symbolName.includes('XAU') || symbolName.includes('GOLD')) {
                return 0.01;
              } else if (symbolName.includes('BTC') || symbolName.includes('ETH')) {
                return 1;
              } else {
                const symbolConfig = SYMBOLS.find(s => s.name.toUpperCase() === symbolName) || SYMBOLS[0];
                if (symbolConfig.digits === 3) return 0.001;
                if (symbolConfig.digits === 2) return 0.01;
                return 0.0001;
              }
            };

            const pipValue = getPipValue(activeSymbol.name);
            const slDistancePips = Math.abs(signalPrice - lastSignal.sl) / pipValue;
            const tpDistancePips = Math.abs(signalPrice - lastSignal.tp) / pipValue;

            const minSlPips = 15;
            const minTpPips = 20;

            console.log('📏 Distance validation:', {
              slDistancePips: slDistancePips.toFixed(1),
              tpDistancePips: tpDistancePips.toFixed(1),
              minSlPips: minSlPips,
              minTpPips: minTpPips,
              pipValue: pipValue
            });

            if (slDistancePips < minSlPips) {
              console.error(`❌ Auto-trade: SL distance too small: ${slDistancePips.toFixed(1)} pips, minimum: ${minSlPips} pips`);
              return;
            }

            if (tpDistancePips < minTpPips) {
              console.error(`❌ Auto-trade: TP distance too small: ${tpDistancePips.toFixed(1)} pips, minimum: ${minTpPips} pips`);
              return;
            }

            if (signalType === 'BUY') {
              if (lastSignal.sl >= signalPrice) {
                console.error('❌ Auto-trade: Invalid SL for BUY: SL must be below entry price');
                return;
              }
              if (lastSignal.tp <= signalPrice) {
                console.error('❌ Auto-trade: Invalid TP for BUY: TP must be above entry price');
                return;
              }
            } else if (signalType === 'SELL') {
              if (lastSignal.sl <= signalPrice) {
                console.error('❌ Auto-trade: Invalid SL for SELL: SL must be above entry price');
                return;
              }
              if (lastSignal.tp >= signalPrice) {
                console.error('❌ Auto-trade: Invalid TP for SELL: TP must be below entry price');
                return;
              }
            }

            const riskAmount = account.balance * AUTO_TRADE_CONFIG.riskPerTrade;
            const stopDistance = Math.abs(signalPrice - lastSignal.sl);

            let volume = AUTO_TRADE_CONFIG.minVolume;
            if (stopDistance > 0 && !isNaN(stopDistance)) {
              const riskPerPip = riskAmount / slDistancePips;
              volume = riskPerPip / 10;
            }

            volume = Math.min(
              Math.max(volume, AUTO_TRADE_CONFIG.minVolume),
              AUTO_TRADE_CONFIG.maxVolume
            );

            console.log('💰 Position sizing:', {
              riskAmount: riskAmount.toFixed(2),
              stopDistance: stopDistance.toFixed(4),
              slDistancePips: slDistancePips.toFixed(1),
              calculatedVolume: volume.toFixed(3),
              finalVolume: parseFloat(volume.toFixed(2))
            });

            const payload = {
              type: 'order_send',
              symbol: activeSymbol.name,
              action: signalType.toLowerCase(),
              volume: parseFloat(volume.toFixed(2)),
              sl: lastSignal.sl || 0,
              tp: lastSignal.tp || 0,
              timestamp: Date.now(),
              request_id: `auto_${Date.now()}_${signalType.toLowerCase()}`
            };

            console.log('📤 AUTO-TRADE ORDER SENDING:', payload);
            const success = safeSend(payload);

            if (success) {
              console.log(`✅ AUTO-TRADE EXECUTED: ${signalType} ${volume.toFixed(2)} ${activeSymbol.name}`);
              console.log(`   Entry: ${signalPrice.toFixed(3)}, SL: ${lastSignal.sl?.toFixed(3)}, TP: ${lastSignal.tp?.toFixed(3)}`);
              console.log(`   Distances: SL=${slDistancePips.toFixed(1)}pips, TP=${tpDistancePips.toFixed(1)}pips`);

              activateSignal(state.current.utbot);
            }
          } else {
            console.log('❌ Auto-trade skipped:', {
              canOpenPosition: canOpenPosition(signalType),
              isSignalValid: isSignalValid(signalType),
              positionsCount: positionsRef.current.length
            });
          }
        } else {
          console.log('❌ Auto-trade not triggered:', {
            autoTrade: autoTrade,
            wsReady: ws.current?.readyState === WebSocket.OPEN
          });
        }
      } else {
        setLegend(prev => ({
          ...prev,
          utStop: utStatus.trailingStop,
          utSignal: utStatus.signal,
          utPosition: utStatus.position
        }));
      }
    }
  }, [activeTimeframe.ms, theme, showVolumePanel, tradeSounds, autoTrade, activeSymbol, canOpenPosition, isSignalValid, account, checkPartialCloseOpportunities, sendTrailingStopUpdate]);

  // ==========================================
  // TRADING FUNCTIONS
  // ==========================================
  const placeOrder = useCallback((type) => {
    if (!ws.current || ws.current.readyState !== WebSocket.OPEN) {
      console.error('WebSocket not connected');
      alert('WebSocket not connected');
      return;
    }

    // Use currentTick directly
    const price = type === 'buy' ? currentTick.ask : currentTick.bid;
    console.log('💰 Order price:', price, 'from currentTick:', currentTick);

    if (!canOpenPosition(type.toUpperCase())) {
      alert(`Cannot open ${type} position: Position limit reached`);
      return;
    }

    if (!canSendRequest('order_send', `order_${type}`)) {
      alert('Please wait before sending another order');
      return;
    }

    const getPipValue = (symbol) => {
      const symbolName = symbol.toUpperCase();

      if (symbolName.includes('XAU') || symbolName.includes('GOLD')) {
        return 0.01;
      } else if (symbolName.includes('BTC') || symbolName.includes('ETH')) {
        return 1;
      } else {
        const symbolConfig = SYMBOLS.find(s => s.name.toUpperCase() === symbolName) || SYMBOLS[0];
        if (symbolConfig.digits === 3) {
          return 0.001;
        } else if (symbolConfig.digits === 2) {
          return 0.01;
        } else {
          return 0.0001;
        }
      }
    };
    const pipValue = getPipValue(activeSymbol.name);
    let sl = 0;
    let tp = 0;

    const minPips = 15;
    const effectiveSlPips = Math.max(quickOrder.slPips, minPips);
    const effectiveTpPips = Math.max(quickOrder.tpPips, minPips * 1.5);

    if (effectiveSlPips > 0) {
      const slDistance = effectiveSlPips * pipValue;
      sl = type === 'buy' ? price - slDistance : price + slDistance;
    }

    if (effectiveTpPips > 0) {
      const tpDistance = effectiveTpPips * pipValue;
      tp = type === 'buy' ? price + tpDistance : price - tpDistance;
    }

    if (sl > 0) {
      const minDistance = minPips * pipValue;
      const actualDistance = Math.abs(price - sl);
      if (actualDistance < minDistance) {
        alert(`SL distance (${(actualDistance / pipValue).toFixed(1)} pips) is too small. Minimum: ${minPips} pips for Exness broker.`);
        return;
      }
    }

    if (tp > 0) {
      const minDistance = (minPips * 1.5) * pipValue;
      const actualDistance = Math.abs(price - tp);
      if (actualDistance < minDistance) {
        alert(`TP distance (${(actualDistance / pipValue).toFixed(1)} pips) is too small. Minimum: ${minPips * 1.5} pips for Exness broker.`);
        return;
      }
    }

    const formatPrice = (value) => {
      if (value === 0) return 0;
      const symbolConfig = SYMBOLS.find(s => s.name === activeSymbol.name) || SYMBOLS[0];
      return parseFloat(value.toFixed(symbolConfig.digits));
    };

    const payload = {
      type: 'order_send',
      symbol: activeSymbol.name,
      action: type,
      volume: parseFloat(quickOrder.volume),
      sl: formatPrice(sl),
      tp: formatPrice(tp),
      comment: `Manual ${type} ${activeTimeframe.label}`,
      timestamp: Date.now(),
      request_id: `manual_${Date.now()}_${type}`
    };

    console.log('📤 Manual Order Details:', payload);
    console.log(`Distance check: SL=${((Math.abs(price - sl)) / pipValue).toFixed(1)} pips, TP=${((Math.abs(price - tp)) / pipValue).toFixed(1)} pips`);

    const success = safeSend(payload);

    if (success && tradeSounds) {
      const audio = new Audio('https://assets.mixkit.co/sfx/preview/mixkit-unlock-game-notification-253.mp3');
      audio.volume = 0.3;
      audio.play().catch(() => { });
    }
  }, [currentTick, quickOrder, activeSymbol, activeTimeframe, tradeSounds, canOpenPosition]);

  const closePosition = useCallback((id) => {
    if (!ws.current || ws.current.readyState !== WebSocket.OPEN) {
      alert('WebSocket not connected');
      return;
    }

    if (!canSendRequest('order_close', `close_${id}`)) {
      alert('Please wait before closing another position');
      return;
    }

    const payload = {
      type: 'order_close',
      id: id,
      timestamp: Date.now(),
      request_id: `close_${id}_${Date.now()}`
    };

    console.log('📤 Closing position:', payload);
    safeSend(payload);
  }, []);

  const closeAllPositions = useCallback(() => {
    if (!window.confirm('Close all positions?')) return;

    if (!ws.current || ws.current.readyState !== WebSocket.OPEN) {
      alert('WebSocket not connected');
      return;
    }

    if (!canSendRequest('close_all', 'close_all')) {
      alert('Please wait before closing all positions');
      return;
    }

    const payload = {
      type: 'close_all',
      timestamp: Date.now(),
      request_id: `close_all_${Date.now()}`
    };

    console.log('📤 Closing all positions');
    safeSend(payload);
  }, []);

  const closePartialPosition = useCallback((positionId, percent) => {
    if (!window.confirm(`Close ${percent * 100}% of this position?`)) return;

    executePartialClose(positionId, percent, 'manual_close');
  }, [executePartialClose]);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen();
      setIsFullscreen(true);
    } else {
      document.exitFullscreen();
      setIsFullscreen(false);
    }
  }, []);

  // ==========================================
  // UTILITY FUNCTIONS
  // ==========================================
  const formatPrice = useCallback((price, symbolName = null) => {
    if (price === undefined || price === null || isNaN(price) || price === 0) return '--';
    const symbol = symbolName ?
      SYMBOLS.find(s => s.name === symbolName) || SYMBOLS[0] :
      activeSymbol;
    return Number(price).toFixed(symbol.digits || 2);
  }, [activeSymbol]);

  const formatNumber = useCallback((num) => {
    if (num === undefined || num === null || num === 'NaN' || num === 'Infinity') return '--';
    if (typeof num === 'string') {
      if (num === 'Infinity') return '∞';
      if (num === '-Infinity') return '-∞';
      if (num === 'NaN') return '--';
      // Try to parse as number
      const parsed = parseFloat(num);
      if (isNaN(parsed)) return num;
      num = parsed;
    }

    if (Math.abs(num) < 0.01 && num !== 0) {
      return num.toExponential(2);
    }

    if (Math.abs(num) >= 1000) {
      return new Intl.NumberFormat('en-US', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 0
      }).format(num);
    }

    return new Intl.NumberFormat('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(num);
  }, []);

  const formatTime = useCallback((date) => {
    if (!date) return '--:--:--';
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }, []);

  const formatChange = useCallback((change) => {
    if (change === undefined || change === null || isNaN(change)) return '--%';
    return `${change >= 0 ? '+' : ''}${Number(change).toFixed(2)}%`;
  }, []);

  const toggleTheme = useCallback(() => {
    setIsDarkMode(!isDarkMode);
    setTheme(isDarkMode ? THEMES.light : THEMES.dark);
  }, [isDarkMode]);

  const reconnectWebSocket = useCallback(() => {
    disconnectWebSocket();
    reconnectAttempts.current = 0;
    connectWebSocket();
  }, [disconnectWebSocket, connectWebSocket]);

  const zoomIn = useCallback(() => {
    if (chart.current) {
      const timeScale = chart.current.timeScale();
      const logicalRange = timeScale.getVisibleLogicalRange();
      if (logicalRange) {
        const newRange = {
          from: logicalRange.from + 10,
          to: logicalRange.to - 10
        };
        timeScale.setVisibleLogicalRange(newRange);
      }
    }
  }, []);

  const zoomOut = useCallback(() => {
    if (chart.current) {
      const timeScale = chart.current.timeScale();
      const logicalRange = timeScale.getVisibleLogicalRange();
      if (logicalRange) {
        const newRange = {
          from: logicalRange.from - 10,
          to: logicalRange.to + 10
        };
        timeScale.setVisibleLogicalRange(newRange);
      }
    }
  }, []);

  const scrollLeft = useCallback(() => {
    if (chart.current) {
      const timeScale = chart.current.timeScale();
      const logicalRange = timeScale.getVisibleLogicalRange();
      if (logicalRange) {
        const newRange = {
          from: logicalRange.from - 20,
          to: logicalRange.to - 20
        };
        timeScale.setVisibleLogicalRange(newRange);
      }
    }
  }, []);

  const scrollRight = useCallback(() => {
    if (chart.current) {
      const timeScale = chart.current.timeScale();
      const logicalRange = timeScale.getVisibleLogicalRange();
      if (logicalRange) {
        const newRange = {
          from: logicalRange.from + 20,
          to: logicalRange.to + 20
        };
        timeScale.setVisibleLogicalRange(newRange);
      }
    }
  }, []);

  const resetZoom = useCallback(() => {
    if (chart.current) {
      chart.current.timeScale().fitContent();
    }
  }, []);

  const scrollToNow = useCallback(() => {
    if (chart.current) {
      const timeScale = chart.current.timeScale();
      const logicalRange = timeScale.getVisibleLogicalRange();
      if (logicalRange) {
        const barsCount = timeScale.width() / 6;
        const newRange = {
          from: -barsCount - 10,
          to: -10
        };
        timeScale.setVisibleLogicalRange(newRange);
      }
    }
  }, []);

  // Debug function
  const debugTick = useCallback(() => {
    console.log('🔍 currentTick debug:', {
      currentTick,
      time: new Date().toISOString()
    });
    console.log('🔍 positions debug:', {
      positionsState: positions,
      positionsRef: positionsRef.current,
      positionsCount: positions.length,
      positionsRefCount: positionsRef.current.length
    });
  }, [currentTick, positions]);

  // ==========================================
  // RENDER
  // ==========================================
  const candleColor = legend.c >= legend.o ? theme.up : theme.down;
  const changeValue = currentTick.bid > 0 ? ((currentTick.bid - 2100.00) / 2100.00 * 100) : 0;
  const pnlColor = account.profit >= 0 ? theme.up : theme.down;
  const totalEquity = account.equity || 0;
  const totalPnl = totalEquity - (account.balance || 0);
  const pnlPercent = account.balance > 0 ? (totalPnl / account.balance * 100) : 0;
  const positionStats = getPositionStats();
  const connectionColor = {
    connected: theme.up,
    connecting: '#f59e0b',
    disconnected: theme.down,
    error: theme.down
  }[connectionStatus] || theme.textSecondary;

  return (
    <div className="alpha-terminal" style={{
      backgroundColor: theme.bg,
      color: theme.textPrimary,
      height: '100vh',
      overflow: 'hidden',
      fontFamily: "'Inter', sans-serif",
      fontSize: '13px'
    }}>
      {/* TOP NAV */}
      <nav className="top-nav" style={{
        backgroundColor: theme.panel,
        borderBottom: `1px solid ${theme.panelBorder}`,
        padding: '0 20px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        height: '48px',
        flexShrink: 0
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <button
            className="menu-btn"
            onClick={() => { }}
            style={{
              width: '32px',
              height: '32px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: theme.bg,
              border: `1px solid ${theme.panelBorder}`,
              borderRadius: '6px',
              color: theme.textPrimary,
              cursor: 'pointer'
            }}
          >
            ☰
          </button>

          <span style={{
            fontFamily: "'JetBrains Mono', monospace",
            fontWeight: 'bold',
            color: theme.accent,
            fontSize: '14px'
          }}>
            ALPHA<span style={{ color: theme.textPrimary }}> TERMINAL</span>
          </span>

          <span style={{
            fontFamily: "'JetBrains Mono', monospace",
            fontSize: '10px',
            padding: '2px 8px',
            backgroundColor: 'rgba(0,0,0,0.3)',
            border: `1px solid ${theme.panelBorder}`,
            borderRadius: '10px',
            color: theme.textPrimary
          }}>
            LIVE
          </span>

          <div style={{
            marginLeft: '20px',
            display: 'flex',
            alignItems: 'center',
            gap: '12px'
          }}>
            <div className="symbol-display" style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '2px'
            }}>
              <div className="symbol-name" style={{
                fontFamily: "'JetBrains Mono', monospace",
                fontWeight: '600',
                fontSize: '14px',
                color: activeSymbol.color
              }}>
                {activeSymbol.name}
              </div>
              <div className="symbol-spread" style={{
                fontSize: '11px',
                color: theme.textSecondary
              }}>
                Spread: <span className="spread-value" style={{ fontFamily: "'JetBrains Mono', monospace" }}>
                  {currentTick.spread > 0 ? currentTick.spread.toFixed(activeSymbol.digits) : '--'}
                </span>
              </div>
            </div>

            <div className="timeframe-buttons" style={{ display: 'flex', gap: '4px' }}>
              {TIME_FRAMES.map(tf => (
                <button
                  key={tf.id}
                  className={`timeframe-btn ${activeTimeframe.label === tf.label ? 'active' : ''}`}
                  onClick={() => switchChart(null, tf)}
                  disabled={isChartLoading}
                  style={{
                    padding: '4px 8px',
                    background: activeTimeframe.label === tf.label ? theme.accent : theme.bg,
                    border: `1px solid ${activeTimeframe.label === tf.label ? theme.accent : theme.panelBorder}`,
                    borderRadius: '4px',
                    color: activeTimeframe.label === tf.label ? 'white' : theme.textSecondary,
                    fontSize: '11px',
                    fontFamily: "'JetBrains Mono', monospace",
                    cursor: isChartLoading ? 'not-allowed' : 'pointer',
                    transition: 'all 0.2s'
                  }}
                >
                  {tf.short}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
          <div className="price-display" style={{
            display: 'flex',
            alignItems: 'center',
            gap: '12px'
          }}>
            <div className="price" style={{
              fontFamily: "'JetBrains Mono', monospace",
              fontSize: '16px',
              fontWeight: '600',
              color: candleColor
            }}>
              {currentTick.bid > 0 ? formatPrice(currentTick.bid) : '--'}
            </div>
            <div className="price-change" style={{
              fontFamily: "'JetBrains Mono', monospace",
              fontSize: '12px',
              fontWeight: '500',
              padding: '2px 8px',
              background: 'rgba(100,100,100,0.1)',
              borderRadius: '4px',
              color: changeValue >= 0 ? theme.up : theme.down
            }}>
              {formatChange(changeValue)}
            </div>
          </div>

          <div style={{
            fontFamily: "'JetBrains Mono', monospace",
            fontSize: '11px',
            color: theme.textSecondary
          }}>
            {formatTime(currentTime)}
          </div>

          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              onClick={debugTick}
              style={{
                padding: '4px 8px',
                background: theme.accent,
                border: 'none',
                borderRadius: '4px',
                color: 'white',
                fontSize: '11px',
                cursor: 'pointer'
              }}
            >
              🔍 Debug
            </button>

            <button
              onClick={toggleTheme}
              style={{
                fontSize: '11px',
                padding: '6px 12px',
                backgroundColor: 'transparent',
                color: theme.textSecondary,
                border: `1px solid ${theme.panelBorder}`,
                borderRadius: '6px',
                cursor: 'pointer',
                transition: 'all 0.2s'
              }}
            >
              THEME
            </button>

            <button
              className="action-btn"
              onClick={() => setShowSettings(true)}
              style={{
                width: '32px',
                height: '32px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: theme.bg,
                border: `1px solid ${theme.panelBorder}`,
                borderRadius: '6px',
                color: theme.textPrimary,
                cursor: 'pointer'
              }}
            >
              ⚙️
            </button>

            <button
              className="action-btn"
              onClick={toggleFullscreen}
              style={{
                width: '32px',
                height: '32px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: theme.bg,
                border: `1px solid ${theme.panelBorder}`,
                borderRadius: '6px',
                color: theme.textPrimary,
                cursor: 'pointer'
              }}
            >
              {isFullscreen ? '🗗' : '🗖'}
            </button>
          </div>
        </div>
      </nav>

      {/* MAIN CONTENT */}
      <div className="main-content" style={{
        display: 'grid',
        gridTemplateColumns: '320px 1fr 320px',
        height: 'calc(100vh - 48px)',
        overflow: 'hidden'
      }}>
        {isChartLoading && (
          <div style={{
            position: 'fixed',
            top: '88px',
            left: '320px',
            right: '320px',
            bottom: '32px',
            backgroundColor: 'rgba(0,0,0,0.1)',
            backdropFilter: 'blur(1px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 2000,
            pointerEvents: 'none'
          }}>
            <div style={{
              width: '160px',
              height: '8px',
              background: 'linear-gradient(90deg, #888 25%, #ccc 37%, #888 63%)',
              backgroundSize: '400% 100%',
              animation: 'shimmer 1.2s infinite',
              borderRadius: '6px'
            }} />
          </div>
        )}

        {/* LEFT SIDEBAR - POSITIONS */}
        <aside className="sidebar" style={{
          backgroundColor: theme.bg,
          borderRight: `1px solid ${theme.panelBorder}`,
          overflowY: 'auto',
          padding: '15px',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px'
        }}>
          <div className="positions-header" style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: '8px'
          }}>
            <div style={{ fontWeight: '600', fontSize: '14px' }}>Active Positions</div>
            <button
              className="close-all-btn"
              onClick={closeAllPositions}
              disabled={positions.length === 0}
              style={{
                padding: '4px 8px',
                background: positions.length > 0 ? `${theme.down}15` : theme.panel,
                border: `1px solid ${positions.length > 0 ? theme.down : theme.panelBorder}`,
                borderRadius: '3px',
                color: positions.length > 0 ? theme.down : theme.textSecondary,
                fontSize: '10px',
                fontWeight: '600',
                cursor: positions.length > 0 ? 'pointer' : 'not-allowed',
                opacity: positions.length > 0 ? 1 : 0.5
              }}
            >
              Close All
            </button>
          </div>

          <div className="positions-list" style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            maxHeight: 'calc(100vh - 200px)',
            overflowY: 'auto'
          }}>
            {positions.map(pos => {
              const progress = calculateProfitProgress(pos);
              const history = partialCloseHistory.current.get(pos.ticket);
              const closedPercent = history ? history.closedPercent * 100 : 0;

              return (
                <div key={pos.id} className="position-item" style={{
                  background: theme.panel,
                  border: `1px solid ${theme.panelBorder}`,
                  borderRadius: '6px',
                  padding: '12px'
                }}>
                  <div className="position-header" style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '8px'
                  }}>
                    <div className="position-symbol" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span className={`position-type ${pos.side}`} style={{
                        fontSize: '9px',
                        fontWeight: '800',
                        padding: '2px 6px',
                        borderRadius: '3px',
                        background: pos.side === 'BUY' ? theme.up + '20' : theme.down + '20',
                        color: pos.side === 'BUY' ? theme.up : theme.down
                      }}>
                        {pos.side}
                      </span>
                      <span style={{ fontWeight: '600', fontSize: '12px' }}>{pos.symbol}</span>
                    </div>
                    <div style={{ display: 'flex', gap: '4px' }}>
                      {closedPercent > 0 && (
                        <span style={{
                          fontSize: '9px',
                          padding: '1px 4px',
                          background: theme.accent + '20',
                          color: theme.accent,
                          borderRadius: '2px'
                        }}>
                          -{closedPercent.toFixed(0)}%
                        </span>
                      )}
                      <button
                        className="close-position"
                        onClick={() => closePosition(pos.id)}
                        style={{
                          width: '20px',
                          height: '20px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          background: 'none',
                          border: `1px solid ${theme.panelBorder}`,
                          borderRadius: '3px',
                          color: theme.textSecondary,
                          cursor: 'pointer',
                          fontSize: '10px'
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  </div>

                  <div className="position-progress" style={{
                    marginBottom: '8px',
                    fontSize: '10px'
                  }}>
                    <div style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      marginBottom: '4px'
                    }}>
                      <span style={{ color: theme.textSecondary }}>
                        {pos.pnl >= 0 ? 'Progress to TP:' : 'Progress to SL:'}
                      </span>
                      <span style={{
                        fontFamily: "'JetBrains Mono', monospace",
                        fontWeight: '600',
                        color: pos.pnl >= 0 ?
                          (progress > 0.5 ? theme.up : progress > 0.3 ? '#f59e0b' : theme.textPrimary) :
                          theme.down
                      }}>
                        {pos.pnl >= 0 ?
                          `${(progress * 100).toFixed(1)}%` :
                          `${(calculateLossProgress(pos) * 100).toFixed(1)}%`}
                      </span>
                    </div>

                    <div style={{
                      height: '6px',
                      background: theme.panelBorder,
                      borderRadius: '3px',
                      overflow: 'hidden',
                      marginBottom: '8px'
                    }}>
                      <div style={{
                        width: `${pos.pnl >= 0 ? (progress * 100) : (calculateLossProgress(pos) * 100)}%`,
                        height: '100%',
                        background: pos.pnl >= 0 ?
                          `linear-gradient(90deg, ${theme.accent}, ${theme.up})` :
                          `linear-gradient(90deg, ${theme.down}, #ff6b6b)`,
                        transition: 'width 0.3s ease'
                      }} />
                    </div>
                  </div>

                  <div className="position-details" style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(2, 1fr)',
                    gap: '8px',
                    fontSize: '11px'
                  }}>
                    <div className="detail">
                      <div className="label" style={{ color: theme.textSecondary, fontSize: '9px' }}>Entry</div>
                      <div className="value" style={{ fontFamily: "'JetBrains Mono', monospace" }}>
                        {formatPrice(pos.entry, pos.symbol)}
                      </div>
                    </div>
                    <div className="detail">
                      <div className="label" style={{ color: theme.textSecondary, fontSize: '9px' }}>Current</div>
                      <div className="value" style={{ fontFamily: "'JetBrains Mono', monospace" }}>
                        {formatPrice(pos.market, pos.symbol)}
                      </div>
                    </div>
                    <div className="detail">
                      <div className="label" style={{ color: theme.textSecondary, fontSize: '9px' }}>Volume</div>
                      <div className="value" style={{ fontFamily: "'JetBrains Mono', monospace" }}>{pos.volume}</div>
                    </div>
                    <div className="detail">
                      <div className="label" style={{ color: theme.textSecondary, fontSize: '9px' }}>P&L</div>
                      <div className="value" style={{
                        fontFamily: "'JetBrains Mono', monospace",
                        fontWeight: '600',
                        color: pos.pnl >= 0 ? theme.up : theme.down
                      }}>
                        ${formatNumber(pos.pnl)}
                      </div>
                    </div>
                  </div>

                  {/* Partial Close Quick Buttons */}
                  {progress > 0.3 && progress < 0.9 && AUTO_TRADE_CONFIG.partialCloseEnabled && (
                    <div style={{
                      marginTop: '8px',
                      paddingTop: '8px',
                      borderTop: `1px dashed ${theme.panelBorder}40`,
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: '4px'
                    }}>
                      <button
                        onClick={() => closePartialPosition(pos.ticket, 0.25)}
                        style={{
                          flex: 1,
                          padding: '3px 6px',
                          background: theme.accent + '15',
                          border: `1px solid ${theme.accent}30`,
                          borderRadius: '3px',
                          color: theme.accent,
                          fontSize: '9px',
                          cursor: 'pointer',
                          fontWeight: '600'
                        }}
                      >
                        25%
                      </button>
                      <button
                        onClick={() => closePartialPosition(pos.ticket, 0.5)}
                        style={{
                          flex: 1,
                          padding: '3px 6px',
                          background: theme.accent + '15',
                          border: `1px solid ${theme.accent}30`,
                          borderRadius: '3px',
                          color: theme.accent,
                          fontSize: '9px',
                          cursor: 'pointer',
                          fontWeight: '600'
                        }}
                      >
                        50%
                      </button>
                      <button
                        onClick={() => closePartialPosition(pos.ticket, 0.75)}
                        style={{
                          flex: 1,
                          padding: '3px 6px',
                          background: theme.accent + '15',
                          border: `1px solid ${theme.accent}30`,
                          borderRadius: '3px',
                          color: theme.accent,
                          fontSize: '9px',
                          cursor: 'pointer',
                          fontWeight: '600'
                        }}
                      >
                        75%
                      </button>
                    </div>
                  )}
                </div>
              );
            })}

            {positions.length === 0 && (
              <div className="empty-positions" style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '40px 20px',
                gap: '12px',
                color: theme.textSecondary
              }}>
                <div style={{ fontSize: '24px', opacity: 0.5 }}>📊</div>
                <div style={{ fontSize: '12px' }}>No active positions</div>
              </div>
            )}
          </div>
        </aside>

        {/* MAIN CHART AREA */}
        <main style={{
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          backgroundColor: theme.panel,
          position: 'relative'
        }}>
          <div className="chart-toolbar" style={{
            height: '40px',
            background: theme.bg,
            borderBottom: `1px solid ${theme.panelBorder}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 16px',
            flexShrink: 0
          }}>
            <div className="chart-info" style={{ display: 'flex', alignItems: 'center', gap: '24px' }}>
              <div className="price-display-large" style={{ display: 'flex', alignItems: 'baseline', gap: '12px' }}>
                <span className="price" style={{
                  fontFamily: "'JetBrains Mono', monospace",
                  fontSize: '16px',
                  fontWeight: '600',
                  color: candleColor
                }}>
                  {currentTick.bid > 0 ? formatPrice(currentTick.bid) : '--'}
                </span>
                <span className="change" style={{
                  fontFamily: "'JetBrains Mono', monospace",
                  fontSize: '12px',
                  fontWeight: '500',
                  padding: '2px 8px',
                  background: 'rgba(100,100,100,0.1)',
                  borderRadius: '4px',
                  color: legend.change >= 0 ? theme.up : theme.down
                }}>
                  {formatChange(legend.change)}
                </span>
              </div>
              <div className="ohlc-data" style={{
                display: 'flex',
                gap: '16px',
                fontSize: '11px',
                color: theme.textSecondary,
                fontFamily: "'JetBrains Mono', monospace"
              }}>
                <span>O: {formatPrice(legend.o)}</span>
                <span>H: {formatPrice(legend.h)}</span>
                <span>L: {formatPrice(legend.l)}</span>
                <span>C: {formatPrice(legend.c)}</span>
              </div>
            </div>

            <div className="chart-controls" style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
              <div style={{ display: 'flex', gap: '2px' }}>
                <button
                  className="control-btn"
                  onClick={zoomOut}
                  style={{
                    width: '24px',
                    height: '24px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: theme.bg,
                    border: `1px solid ${theme.panelBorder}`,
                    borderRadius: '4px 0 0 4px',
                    color: theme.textPrimary,
                    cursor: 'pointer',
                    fontSize: '12px'
                  }}
                >
                  -
                </button>
                <button
                  className="control-btn"
                  onClick={zoomIn}
                  style={{
                    width: '24px',
                    height: '24px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: theme.bg,
                    border: `1px solid ${theme.panelBorder}`,
                    borderLeft: 'none',
                    borderRadius: '0 4px 4px 0',
                    color: theme.textPrimary,
                    cursor: 'pointer',
                    fontSize: '12px'
                  }}
                >
                  +
                </button>
              </div>

              <div style={{ display: 'flex', gap: '2px', marginLeft: '4px' }}>
                <button
                  className="control-btn"
                  onClick={scrollLeft}
                  style={{
                    width: '24px',
                    height: '24px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: theme.bg,
                    border: `1px solid ${theme.panelBorder}`,
                    borderRadius: '4px 0 0 4px',
                    color: theme.textPrimary,
                    cursor: 'pointer',
                    fontSize: '12px'
                  }}
                >
                  ←
                </button>
                <button
                  className="control-btn"
                  onClick={scrollRight}
                  style={{
                    width: '24px',
                    height: '24px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: theme.bg,
                    border: `1px solid ${theme.panelBorder}`,
                    borderLeft: 'none',
                    borderRadius: '0 4px 4px 0',
                    color: theme.textPrimary,
                    cursor: 'pointer',
                    fontSize: '12px'
                  }}
                >
                  →
                </button>
              </div>

              <button
                className="control-btn"
                onClick={resetZoom}
                style={{
                  width: '24px',
                  height: '24px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: theme.bg,
                  border: `1px solid ${theme.panelBorder}`,
                  borderRadius: '4px',
                  color: theme.textPrimary,
                  cursor: 'pointer',
                  fontSize: '12px',
                  marginLeft: '4px'
                }}
                title="Reset Zoom"
              >
                ↕
              </button>

              <button
                className="control-btn"
                onClick={scrollToNow}
                style={{
                  width: '24px',
                  height: '24px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: theme.bg,
                  border: `1px solid ${theme.panelBorder}`,
                  borderRadius: '4px',
                  color: theme.textPrimary,
                  cursor: 'pointer',
                  fontSize: '12px',
                  marginLeft: '4px'
                }}
                title="Scroll to Now"
              >
                ⏰
              </button>

              <button
                className="control-btn"
                onClick={() => setShowVolumePanel(!showVolumePanel)}
                style={{
                  width: '24px',
                  height: '24px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: theme.bg,
                  border: `1px solid ${theme.panelBorder}`,
                  borderRadius: '4px',
                  color: theme.textPrimary,
                  cursor: 'pointer',
                  fontSize: '12px',
                  marginLeft: '4px'
                }}
              >
                📊
              </button>

              <button
                className="control-btn"
                onClick={() => setShowUTBot(!showUTBot)}
                style={{
                  width: '24px',
                  height: '24px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: showUTBot ? theme.accent : theme.bg,
                  border: `1px solid ${showUTBot ? theme.accent : theme.panelBorder}`,
                  borderRadius: '4px',
                  color: showUTBot ? 'white' : theme.textPrimary,
                  cursor: 'pointer',
                  fontSize: '12px',
                  marginLeft: '4px'
                }}
              >
                🤖
              </button>

              <button
                className="control-btn"
                onClick={debugTick}
                style={{
                  width: '24px',
                  height: '24px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: theme.bg,
                  border: `1px solid ${theme.panelBorder}`,
                  borderRadius: '4px',
                  color: theme.textPrimary,
                  cursor: 'pointer',
                  fontSize: '12px',
                  marginLeft: '4px'
                }}
              >
                🔍
              </button>

              <button
                className="control-btn"
                onClick={() => window.location.reload()}
                style={{
                  width: '24px',
                  height: '24px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: theme.bg,
                  border: `1px solid ${theme.panelBorder}`,
                  borderRadius: '4px',
                  color: theme.textPrimary,
                  cursor: 'pointer',
                  fontSize: '12px',
                  marginLeft: '4px'
                }}
              >
                ↻
              </button>
            </div>
          </div>

          <div className="indicators-overlay" style={{
            position: 'absolute',
            top: '45px',
            left: '10px',
            zIndex: 100,
            display: 'flex',
            gap: '16px',
            background: `${theme.panel}cc`,
            backdropFilter: 'blur(10px)',
            border: `1px solid ${theme.panelBorder}`,
            borderRadius: '6px',
            padding: '6px 12px',
            fontSize: '11px'
          }}>
            {EMA_CONFIG.filter(e => e.visible).map(e => (
              <div key={e.id} className="indicator" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span className="indicator-dot" style={{
                  width: '8px',
                  height: '8px',
                  borderRadius: '50%',
                  backgroundColor: e.color
                }} />
                <span className="indicator-name" style={{ color: theme.textSecondary, fontWeight: '500' }}>
                  EMA{e.len}
                </span>
                <span className="indicator-value" style={{
                  fontFamily: "'JetBrains Mono', monospace",
                  fontWeight: '600',
                  minWidth: '40px'
                }}>
                  {legend.emas[e.len] ? formatPrice(legend.emas[e.len]) : '--'}
                </span>
              </div>
            ))}
            {showUTBot && legend.utStop && (
              <>
                <div className="indicator" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span className="indicator-dot" style={{
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    backgroundColor: '#F59E0B'
                  }} />
                  <span className="indicator-name" style={{ color: theme.textSecondary, fontWeight: '500' }}>
                    Stop
                  </span>
                  <span className="indicator-value" style={{
                    fontFamily: "'JetBrains Mono', monospace",
                    fontWeight: '600',
                    minWidth: '40px'
                  }}>
                    {formatPrice(legend.utStop)}
                  </span>
                </div>
                <div className="indicator" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span className="indicator-dot" style={{
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    backgroundColor: legend.utSignal === 'LONG' ? theme.up :
                      legend.utSignal === 'SHORT' ? theme.down : theme.textSecondary
                  }} />
                  <span className="indicator-name" style={{ color: theme.textSecondary, fontWeight: '500' }}>
                    Signal
                  </span>
                  <span className="indicator-value" style={{
                    fontFamily: "'JetBrains Mono', monospace",
                    fontWeight: '600',
                    minWidth: '40px',
                    color: legend.utSignal === 'LONG' ? theme.up :
                      legend.utSignal === 'SHORT' ? theme.down : theme.textSecondary
                  }}>
                    {legend.utSignal || '--'}
                  </span>
                </div>
              </>
            )}
          </div>

          <div className="chart-area" ref={chartAreaRef} style={{ flex: 1, minHeight: 0, position: 'relative' }}>
            <div className="chart-container" style={{
              display: 'flex',
              flexDirection: 'column',
              height: '100%'
            }}>
              <div ref={chartContainerRef} className="main-chart" style={{
                flex: 1,
                minHeight: 0,
                opacity: isChartLoading ? 0.6 : 1,
                transition: 'opacity 180ms ease'
              }} />
            </div>
          </div>

          <div className="status-bar" style={{
            height: '32px',
            background: theme.bg,
            borderTop: `1px solid ${theme.panelBorder}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '24px',
            padding: '0 16px',
            flexShrink: 0,
            fontSize: '11px'
          }}>
            <div className="status-item" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span className="label" style={{ color: theme.textSecondary }}>Session:</span>
              <span className="value">{marketStatus.session}</span>
            </div>
            <div className="status-item" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span className="label" style={{ color: theme.textSecondary }}>Volatility:</span>
              <span className="value">{marketStatus.volatility}</span>
            </div>
            <div className="status-item" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span className="label" style={{ color: theme.textSecondary }}>Connection:</span>
              <span className="value" style={{ color: connectionColor, textTransform: 'capitalize' }}>
                ● {connectionStatus}
              </span>
            </div>
            <div className="status-item" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span className="label" style={{ color: theme.textSecondary }}> Bot:</span>
              <span className="value" style={{
                color: legend.utSignal === 'LONG' ? theme.up :
                  legend.utSignal === 'SHORT' ? theme.down : theme.textSecondary
              }}>
                {legend.utSignal || '--'}
              </span>
            </div>
            <div className="status-item" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span className="label" style={{ color: theme.textSecondary }}>Positions:</span>
              <span className="value" style={{
                color: positionStats.atLimit ? theme.down : theme.up
              }}>
                {positionStats.total}/{AUTO_TRADE_CONFIG.maxTotalPositions}
              </span>
            </div>
          </div>
        </main>

        {/* RIGHT SIDEBAR - PERFORMANCE & TRADING */}
        <aside className="trading-panel" style={{
          backgroundColor: theme.bg,
          borderLeft: `1px solid ${theme.panelBorder}`,
          overflowY: 'auto',
          padding: '15px',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px'
        }}>
          <div className="nav-tabs" style={{
            display: 'flex',
            padding: '4px',
            background: theme.panel,
            border: `1px solid ${theme.panelBorder}`,
            borderRadius: '6px',
            marginBottom: '8px'
          }}>
            <button
              className={`nav-tab ${activeTab === 'trading' ? 'active' : ''}`}
              onClick={() => handleTabSwitch('trading')}
              style={{
                flex: 1,
                padding: '6px',
                background: activeTab === 'trading' ? theme.accent : 'transparent',
                border: 'none',
                borderRadius: '4px',
                color: activeTab === 'trading' ? 'white' : theme.textSecondary,
                fontSize: '11px',
                fontWeight: '600',
                cursor: 'pointer',
                transition: 'all 0.2s'
              }}
            >
              Trading
            </button>
            <button
              className={`nav-tab ${activeTab === 'performance' ? 'active' : ''}`}
              onClick={() => handleTabSwitch('performance')}
              style={{
                flex: 1,
                padding: '6px',
                background: activeTab === 'performance' ? theme.accent : 'transparent',
                border: 'none',
                borderRadius: '4px',
                color: activeTab === 'performance' ? 'white' : theme.textSecondary,
                fontSize: '11px',
                fontWeight: '600',
                cursor: 'pointer',
                transition: 'all 0.2s'
              }}
            >
              Performance
            </button>
            <button
              className={`nav-tab ${activeTab === 'history' ? 'active' : ''}`}
              onClick={() => handleTabSwitch('history')}
              style={{
                flex: 1,
                padding: '6px',
                background: activeTab === 'history' ? theme.accent : 'transparent',
                border: 'none',
                borderRadius: '4px',
                color: activeTab === 'history' ? 'white' : theme.textSecondary,
                fontSize: '11px',
                fontWeight: '600',
                cursor: 'pointer',
                transition: 'all 0.2s'
              }}
            >
              History
            </button>
          </div>

          <div className="trading-content" style={{ flex: 1, overflowY: 'auto' }}>
            {activeTab === 'trading' ? (
              <>
                <div className="stats-bar" style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr 1fr',
                  gap: '8px',
                  marginBottom: '12px'
                }}>
                  <div className="stat-box" style={{
                    backgroundColor: theme.panel,
                    border: `1px solid ${theme.panelBorder}`,
                    padding: '10px 12px',
                    borderRadius: '6px'
                  }}>
                    <div className="stat-label" style={{
                      fontSize: '9px',
                      textTransform: 'uppercase',
                      letterSpacing: '0.5px',
                      color: theme.textSecondary,
                      fontWeight: '600',
                      marginBottom: '4px'
                    }}>
                      Equity
                    </div>
                    <div className="stat-value" style={{
                      fontSize: '16px',
                      fontWeight: '700',
                      fontFamily: "'JetBrains Mono', monospace"
                    }}>
                      ${formatNumber(totalEquity)}
                    </div>
                  </div>

                  <div className="stat-box" style={{
                    backgroundColor: theme.panel,
                    border: `1px solid ${theme.panelBorder}`,
                    padding: '10px 12px',
                    borderRadius: '6px'
                  }}>
                    <div className="stat-label" style={{
                      fontSize: '9px',
                      textTransform: 'uppercase',
                      letterSpacing: '0.5px',
                      color: theme.textSecondary,
                      fontWeight: '600',
                      marginBottom: '4px'
                    }}>
                      Net P&L
                    </div>
                    <div className="stat-value" style={{
                      fontSize: '16px',
                      fontWeight: '700',
                      fontFamily: "'JetBrains Mono', monospace",
                      color: totalPnl >= 0 ? theme.up : theme.down
                    }}>
                      ${formatNumber(totalPnl)}
                    </div>
                  </div>
                </div>

                <div className="signal-status" style={{
                  marginBottom: '12px',
                  padding: '12px',
                  background: theme.panel,
                  border: `1px solid ${theme.panelBorder}`,
                  borderRadius: '6px'
                }}>
                  <div style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '8px'
                  }}>
                    <span style={{ fontSize: '11px', fontWeight: '600' }}>Bot Status</span>
                    <span style={{
                      fontSize: '10px',
                      padding: '2px 8px',
                      background: legend.utSignal === 'LONG' ? `${theme.up}20` :
                        legend.utSignal === 'SHORT' ? `${theme.down}20` :
                          `${theme.textSecondary}20`,
                      color: legend.utSignal === 'LONG' ? theme.up :
                        legend.utSignal === 'SHORT' ? theme.down :
                          theme.textSecondary,
                      borderRadius: '10px',
                      fontWeight: '600'
                    }}>
                      {legend.utSignal || 'NEUTRAL'}
                    </span>
                  </div>

                  <div style={{
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr',
                    gap: '8px',
                    fontSize: '10px'
                  }}>
                    <div>
                      <div style={{ color: theme.textSecondary }}>Trailing Stop</div>
                      <div style={{
                        fontFamily: "'JetBrains Mono', monospace",
                        fontWeight: '600'
                      }}>
                        {legend.utStop ? formatPrice(legend.utStop) : '--'}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: theme.textSecondary }}>Distance</div>
                      <div style={{
                        fontFamily: "'JetBrains Mono', monospace",
                        fontWeight: '600',
                        color: currentTick.bid > (legend.utStop || 0) ? theme.up : theme.down
                      }}>
                        {legend.utStop && currentTick.bid > 0 ?
                          `${Math.abs(((currentTick.bid - legend.utStop) / legend.utStop * 10000).toFixed(1))} pips` :
                          '--'
                        }
                      </div>
                    </div>
                  </div>

                  <div style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginTop: '12px',
                    paddingTop: '12px',
                    borderTop: `1px solid ${theme.panelBorder}40`
                  }}>
                    <div>
                      <span style={{ fontSize: '11px' }}>Auto-trade</span>
                      <div style={{ fontSize: '9px', color: theme.textSecondary }}>
                        {autoTradeStats.todayTrades}/{autoTradeStats.dailyLimit} today
                      </div>
                    </div>
                    <div
                      className={`toggle ${autoTrade ? 'active' : ''}`}
                      onClick={() => setAutoTrade(!autoTrade)}
                      style={{
                        width: '36px',
                        height: '20px',
                        background: autoTrade ? theme.accent : theme.panelBorder,
                        borderRadius: '10px',
                        position: 'relative',
                        cursor: 'pointer',
                        transition: 'all 0.2s'
                      }}
                    >
                      <div className="toggle-handle" style={{
                        position: 'absolute',
                        top: '2px',
                        left: autoTrade ? '18px' : '2px',
                        width: '16px',
                        height: '16px',
                        background: 'white',
                        borderRadius: '50%',
                        transition: 'transform 0.2s'
                      }} />
                    </div>
                  </div>
                </div>

                <div style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: '12px'
                }}>
                  <span style={{ fontSize: '11px', fontWeight: '600' }}>One-Click Trading</span>
                  <div
                    className={`toggle ${oneClickTrading ? 'active' : ''}`}
                    onClick={() => setOneClickTrading(!oneClickTrading)}
                    style={{
                      width: '36px',
                      height: '20px',
                      background: oneClickTrading ? theme.accent : theme.panelBorder,
                      borderRadius: '10px',
                      position: 'relative',
                      cursor: 'pointer',
                      transition: 'all 0.2s'
                    }}
                  >
                    <div className="toggle-handle" style={{
                      position: 'absolute',
                      top: '2px',
                      left: oneClickTrading ? '18px' : '2px',
                      width: '16px',
                      height: '16px',
                      background: 'white',
                      borderRadius: '50%',
                      transition: 'transform 0.2s'
                    }} />
                  </div>
                </div>

                <div className="order-buttons" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '16px' }}>
                  <button
                    className="order-btn-sell"
                    onClick={() => oneClickTrading && placeOrder('sell')}
                    onMouseDown={() => !oneClickTrading && placeOrder('sell')}
                    disabled={!canOpenPosition('SELL')}
                    style={{
                      padding: '12px',
                      background: !canOpenPosition('SELL') ? theme.panelBorder : `${theme.down}15`,
                      border: `1px solid ${!canOpenPosition('SELL') ? theme.panelBorder : theme.down}30`,
                      borderRadius: '6px',
                      color: !canOpenPosition('SELL') ? theme.textSecondary : theme.down,
                      fontWeight: '700',
                      fontSize: '13px',
                      cursor: canOpenPosition('SELL') ? 'pointer' : 'not-allowed',
                      transition: 'all 0.2s',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      opacity: canOpenPosition('SELL') ? 1 : 0.6
                    }}
                  >
                    ↓ SELL
                    <div style={{
                      fontSize: '11px',
                      fontFamily: "'JetBrains Mono', monospace",
                      marginTop: '4px'
                    }}>
                      {currentTick.bid > 0 ? formatPrice(currentTick.bid) : '--'}
                    </div>
                    {!canOpenPosition('SELL') && (
                      <div style={{
                        fontSize: '9px',
                        color: theme.textSecondary,
                        marginTop: '2px'
                      }}>
                        Limit: {positionStats.sell}/{AUTO_TRADE_CONFIG.maxSameDirection}
                      </div>
                    )}
                  </button>

                  <button
                    className="order-btn-buy"
                    onClick={() => oneClickTrading && placeOrder('buy')}
                    onMouseDown={() => !oneClickTrading && placeOrder('buy')}
                    disabled={!canOpenPosition('BUY')}
                    style={{
                      padding: '12px',
                      background: !canOpenPosition('BUY') ? theme.panelBorder : `${theme.up}15`,
                      border: `1px solid ${!canOpenPosition('BUY') ? theme.panelBorder : theme.up}30`,
                      borderRadius: '6px',
                      color: !canOpenPosition('BUY') ? theme.textSecondary : theme.up,
                      fontWeight: '700',
                      fontSize: '13px',
                      cursor: canOpenPosition('BUY') ? 'pointer' : 'not-allowed',
                      transition: 'all 0.2s',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      opacity: canOpenPosition('BUY') ? 1 : 0.6
                    }}
                  >
                    ↑ BUY
                    <div style={{
                      fontSize: '11px',
                      fontFamily: "'JetBrains Mono', monospace",
                      marginTop: '4px'
                    }}>
                      {currentTick.ask > 0 ? formatPrice(currentTick.ask) : '--'}
                    </div>
                    {!canOpenPosition('BUY') && (
                      <div style={{
                        fontSize: '9px',
                        color: theme.textSecondary,
                        marginTop: '2px'
                      }}>
                        Limit: {positionStats.buy}/{AUTO_TRADE_CONFIG.maxSameDirection}
                      </div>
                    )}
                  </button>
                </div>

                <div className="volume-control" style={{ marginBottom: '16px' }}>
                  <div className="volume-header" style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '8px'
                  }}>
                    <span className="label" style={{ fontSize: '11px', fontWeight: '600' }}>Volume</span>
                    <span className="value" style={{
                      fontFamily: "'JetBrains Mono', monospace",
                      fontSize: '13px',
                      fontWeight: '600',
                      color: theme.accent
                    }}>
                      {quickOrder.volume}
                    </span>
                  </div>
                  <div className="volume-buttons" style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(3, 1fr)',
                    gap: '4px',
                    marginBottom: '8px'
                  }}>
                    {QUICK_VOLUMES.map(vol => (
                      <button
                        key={`vol-${vol}`}
                        className={`volume-btn ${quickOrder.volume === vol ? 'active' : ''}`}
                        onClick={() => setQuickOrder({ ...quickOrder, volume: vol })}
                        style={{
                          padding: '6px',
                          background: quickOrder.volume === vol ? theme.accent : theme.panel,
                          border: `1px solid ${quickOrder.volume === vol ? theme.accent : theme.panelBorder}`,
                          borderRadius: '4px',
                          color: quickOrder.volume === vol ? 'white' : theme.textPrimary,
                          fontSize: '11px',
                          cursor: 'pointer',
                          transition: 'all 0.2s'
                        }}
                      >
                        {vol}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="risk-management" style={{ marginBottom: '16px' }}>
                  <div className="risk-header" style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '8px'
                  }}>
                    <span className="label" style={{ fontSize: '11px', fontWeight: '600' }}>Risk</span>
                    <span className="risk-value" style={{
                      fontFamily: "'JetBrains Mono', monospace",
                      fontSize: '11px',
                      fontWeight: '600',
                      color: theme.accent
                    }}>
                      {quickOrder.riskPercent}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min="0.1"
                    max="5"
                    step="0.1"
                    value={quickOrder.riskPercent}
                    onChange={e => setQuickOrder({ ...quickOrder, riskPercent: parseFloat(e.target.value) })}
                    style={{
                      width: '100%',
                      height: '4px',
                      background: theme.panelBorder,
                      borderRadius: '2px',
                      outline: 'none',
                      WebkitAppearance: 'none',
                      cursor: 'pointer'
                    }}
                  />
                  <div className="risk-amount" style={{
                    fontSize: '10px',
                    color: theme.textSecondary,
                    textAlign: 'center',
                    marginTop: '4px'
                  }}>
                    Risk: <span style={{
                      color: theme.accent,
                      fontFamily: "'JetBrains Mono', monospace",
                      fontWeight: '600'
                    }}>
                      ${(account.balance * (quickOrder.riskPercent / 100)).toFixed(2)}
                    </span>
                  </div>
                </div>
              </>
            ) : activeTab === 'performance' ? (
              <div className="performance-panel">
                <div style={{ marginBottom: '16px' }}>
                  <div style={{ fontSize: '12px', fontWeight: '600', marginBottom: '8px' }}>Performance Summary</div>
                  <div className="performance-stats" style={{
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr',
                    gap: '8px'
                  }}>
                    <div className="stat-box" style={{
                      backgroundColor: theme.panel,
                      border: `1px solid ${theme.panelBorder}`,
                      padding: '10px',
                      borderRadius: '6px'
                    }}>
                      <div style={{ fontSize: '9px', color: theme.textSecondary, marginBottom: '4px' }}>Hourly P&L</div>
                      <div style={{
                        fontSize: '14px',
                        fontWeight: '700',
                        fontFamily: "'JetBrains Mono', monospace",
                        color: (getPerformanceValue(performanceStats, 'hourly.profit', 0) >= 0 ? theme.up : theme.down)
                      }}>
                        ${formatNumber(getPerformanceValue(performanceStats, 'hourly.profit', 0))}
                      </div>
                      <div style={{ fontSize: '8px', color: theme.textSecondary, marginTop: '2px' }}>
                        {getPerformanceValue(performanceStats, 'hourly.trades', 0)} trades • {formatNumber(getPerformanceValue(performanceStats, 'hourly.win_rate', 0))}% win
                      </div>
                    </div>
                    <div className="stat-box" style={{
                      backgroundColor: theme.panel,
                      border: `1px solid ${theme.panelBorder}`,
                      padding: '10px',
                      borderRadius: '6px'
                    }}>
                      <div style={{ fontSize: '9px', color: theme.textSecondary, marginBottom: '4px' }}>Daily P&L</div>
                      <div style={{
                        fontSize: '14px',
                        fontWeight: '700',
                        fontFamily: "'JetBrains Mono', monospace",
                        color: (getPerformanceValue(performanceStats, 'daily.profit', 0) >= 0 ? theme.up : theme.down)
                      }}>
                        ${formatNumber(getPerformanceValue(performanceStats, 'daily.profit', 0))}
                      </div>
                      <div style={{ fontSize: '8px', color: theme.textSecondary, marginTop: '2px' }}>
                        {getPerformanceValue(performanceStats, 'daily.trades', 0)} trades • {formatNumber(getPerformanceValue(performanceStats, 'daily.win_rate', 0))}% win
                      </div>
                    </div>
                  </div>
                </div>

                <div style={{ marginBottom: '16px' }}>
                  <div style={{ fontSize: '12px', fontWeight: '600', marginBottom: '8px' }}>Session Performance</div>
                  <div className="session-stats" style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px'
                  }}>
                    {['tokyo', 'london', 'newyork', 'sydney'].map(session => {
                      const sessionData = performanceStats.session_wise?.[session] || {};
                      return (
                        <div key={session} style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '8px',
                          background: theme.panel,
                          border: `1px solid ${theme.panelBorder}`,
                          borderRadius: '4px',
                          fontSize: '10px'
                        }}>
                          <span style={{ textTransform: 'capitalize' }}>{session}</span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                            <span style={{
                              fontFamily: "'JetBrains Mono', monospace",
                              fontWeight: '600',
                              color: (sessionData.profit >= 0 ? theme.up : theme.down)
                            }}>
                              ${formatNumber(sessionData.profit || 0)}
                            </span>
                            <span style={{ color: theme.textSecondary }}>
                              {sessionData.trades || 0} trades
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div style={{ marginBottom: '16px' }}>
                  <div style={{ fontSize: '12px', fontWeight: '600', marginBottom: '8px' }}>Overall Stats</div>
                  <div className="overall-stats" style={{
                    backgroundColor: theme.panel,
                    border: `1px solid ${theme.panelBorder}`,
                    borderRadius: '6px',
                    padding: '12px',
                    fontSize: '10px'
                  }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                      <div>
                        <div style={{ color: theme.textSecondary, marginBottom: '2px' }}>Total Trades</div>
                        <div style={{ fontFamily: "'JetBrains Mono', monospace", fontWeight: '600' }}>
                          {getPerformanceValue(performanceStats, 'overall.total_trades', 0)}
                        </div>
                      </div>
                      <div>
                        <div style={{ color: theme.textSecondary, marginBottom: '2px' }}>Win Rate</div>
                        <div style={{
                          fontFamily: "'JetBrains Mono', monospace",
                          fontWeight: '600',
                          color: (getPerformanceValue(performanceStats, 'overall.win_rate', 0) > 50 ? theme.up :
                            getPerformanceValue(performanceStats, 'overall.win_rate', 0) > 40 ? '#f59e0b' : theme.down)
                        }}>
                          {formatNumber(getPerformanceValue(performanceStats, 'overall.win_rate', 0))}%
                        </div>
                      </div>
                      <div>
                        <div style={{ color: theme.textSecondary, marginBottom: '2px' }}>Total Profit</div>
                        <div style={{
                          fontFamily: "'JetBrains Mono', monospace",
                          fontWeight: '600',
                          color: (getPerformanceValue(performanceStats, 'overall.total_profit', 0) >= 0 ? theme.up : theme.down)
                        }}>
                          ${formatNumber(getPerformanceValue(performanceStats, 'overall.total_profit', 0))}
                        </div>
                      </div>
                      <div>
                        <div style={{ color: theme.textSecondary, marginBottom: '2px' }}>Profit Factor</div>
                        <div style={{
                          fontFamily: "'JetBrains Mono', monospace",
                          fontWeight: '600',
                          color: (getPerformanceValue(performanceStats, 'overall.profit_factor', 0) > 2 ? theme.up :
                            getPerformanceValue(performanceStats, 'overall.profit_factor', 0) > 1 ? '#f59e0b' : theme.down)
                        }}>
                          {formatNumber(getPerformanceValue(performanceStats, 'overall.profit_factor', 0))}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="history-panel">
                <div style={{ marginBottom: '16px' }}>
                  <div style={{ fontSize: '12px', fontWeight: '600', marginBottom: '8px' }}>Closed Positions</div>
                  <div className="closed-positions-list" style={{
                    maxHeight: '400px',
                    overflowY: 'auto',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px'
                  }}>
                    {closedPositions.slice(0, 20).map((pos, idx) => {
                      const side = pos.side || (pos.type === 'buy' ? 'BUY' : 'SELL');
                      const profit = pos.profit || pos.pnl || 0;
                      const volume = pos.volume || 0;
                      const closeTime = pos.closeTime || pos.close_time || Date.now();

                      return (
                        <div key={idx} style={{
                          padding: '8px',
                          background: theme.panel,
                          border: `1px solid ${theme.panelBorder}`,
                          borderRadius: '4px',
                          fontSize: '10px'
                        }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <span style={{
                                padding: '1px 4px',
                                background: side === 'BUY' ? theme.up + '20' : theme.down + '20',
                                color: side === 'BUY' ? theme.up : theme.down,
                                borderRadius: '2px',
                                fontSize: '8px',
                                fontWeight: '600'
                              }}>
                                {side}
                              </span>
                              <span>{pos.symbol}</span>
                            </div>
                            <span style={{
                              fontFamily: "'JetBrains Mono', monospace",
                              fontWeight: '600',
                              color: profit >= 0 ? theme.up : theme.down
                            }}>
                              ${formatNumber(profit)}
                            </span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '8px', color: theme.textSecondary }}>
                            <span>Vol: {volume}</span>
                            <span>{new Date(closeTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                          </div>
                        </div>
                      );
                    })}
                    {closedPositions.length === 0 && (
                      <div style={{
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: '40px 20px',
                        color: theme.textSecondary
                      }}>
                        <div style={{ fontSize: '24px', opacity: 0.5 }}>📊</div>
                        <div style={{ fontSize: '11px', marginTop: '8px' }}>No closed positions yet</div>
                      </div>
                    )}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '12px', fontWeight: '600', marginBottom: '8px' }}>Recent Signals</div>
                  <div className="signal-history" style={{
                    backgroundColor: theme.panel,
                    border: `1px solid ${theme.panelBorder}`,
                    borderRadius: '6px',
                    padding: '12px',
                    maxHeight: '200px',
                    overflowY: 'auto'
                  }}>
                    {signals.signalHistory.slice().reverse().map((signal, idx) => (
                      <div key={idx} style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '4px 0',
                        fontSize: '10px',
                        borderBottom: idx < signals.signalHistory.length - 1 ? `1px solid ${theme.panelBorder}40` : 'none'
                      }}>
                        <span style={{
                          color: signal.type === 'BUY' ? theme.up : theme.down,
                          fontWeight: '600'
                        }}>
                          {signal.type}
                        </span>
                        <span style={{
                          fontFamily: "'JetBrains Mono', monospace"
                        }}>
                          {formatPrice(signal.price, signal.symbol)}
                        </span>
                        <span style={{ fontSize: '8px', color: theme.textSecondary }}>
                          {new Date(signal.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      </div>
                    ))}
                    {signals.signalHistory.length === 0 && (
                      <div style={{ textAlign: 'center', padding: '20px', color: theme.textSecondary, fontSize: '10px' }}>
                        No signals yet
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* SETTINGS MODAL */}
      {showSettings && (
        <div className="settings-modal" style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000
        }}>
          <div className="modal-overlay" onClick={() => setShowSettings(false)} style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: 'rgba(0,0,0,0.7)',
            cursor: 'pointer'
          }} />
          <div className="modal-content" style={{
            position: 'relative',
            background: theme.panel,
            border: `1px solid ${theme.panelBorder}`,
            borderRadius: '8px',
            width: '90%',
            maxWidth: '400px',
            maxHeight: '80vh',
            overflow: 'hidden',
            zIndex: 1001
          }}>
            <div className="modal-header" style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              padding: '16px 20px',
              borderBottom: `1px solid ${theme.panelBorder}`
            }}>
              <div style={{ fontWeight: '600', fontSize: '14px' }}>Settings</div>
              <button className="modal-close" onClick={() => setShowSettings(false)} style={{
                background: 'none',
                border: 'none',
                color: theme.textPrimary,
                cursor: 'pointer',
                fontSize: '16px'
              }}>
                ✕
              </button>
            </div>
            <div className="modal-body" style={{ padding: '20px', overflowY: 'auto', maxHeight: 'calc(80vh - 57px)' }}>
              <div className="settings-section" style={{ marginBottom: '20px' }}>
                <div style={{ fontWeight: '600', fontSize: '13px', marginBottom: '12px' }}>Chart Settings</div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0',
                  borderBottom: `1px solid ${theme.panelBorder}40`
                }}>
                  <div style={{ fontSize: '12px' }}>Show Volume Panel</div>
                  <input
                    type="checkbox"
                    checked={showVolumePanel}
                    onChange={(e) => setShowVolumePanel(e.target.checked)}
                    style={{ transform: 'scale(1.2)' }}
                  />
                </div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0',
                  borderBottom: `1px solid ${theme.panelBorder}40`
                }}>
                  <div style={{ fontSize: '12px' }}>Show  Bot</div>
                  <input
                    type="checkbox"
                    checked={showUTBot}
                    onChange={(e) => setShowUTBot(e.target.checked)}
                    style={{ transform: 'scale(1.2)' }}
                  />
                </div>
              </div>

              <div className="settings-section" style={{ marginBottom: '20px' }}>
                <div style={{ fontWeight: '600', fontSize: '13px', marginBottom: '12px' }}>Trading Settings</div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0',
                  borderBottom: `1px solid ${theme.panelBorder}40`
                }}>
                  <div style={{ fontSize: '12px' }}>Default Volume</div>
                  <input
                    type="number"
                    value={quickOrder.volume}
                    onChange={(e) => setQuickOrder({ ...quickOrder, volume: parseFloat(e.target.value) || 0.01 })}
                    step="0.01"
                    min="0.01"
                    style={{
                      width: '80px',
                      background: theme.inputBg,
                      border: `1px solid ${theme.panelBorder}`,
                      borderRadius: '4px',
                      color: theme.textPrimary,
                      padding: '4px 8px',
                      fontSize: '12px',
                      fontFamily: "'JetBrains Mono', monospace"
                    }}
                  />
                </div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0',
                  borderBottom: `1px solid ${theme.panelBorder}40`
                }}>
                  <div style={{ fontSize: '12px' }}>One-Click Trading</div>
                  <input
                    type="checkbox"
                    checked={oneClickTrading}
                    onChange={e => setOneClickTrading(e.target.checked)}
                    style={{ transform: 'scale(1.2)' }}
                  />
                </div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0',
                  borderBottom: `1px solid ${theme.panelBorder}40`
                }}>
                  <div style={{ fontSize: '12px' }}>Auto-trade Signals</div>
                  <input
                    type="checkbox"
                    checked={autoTrade}
                    onChange={e => setAutoTrade(e.target.checked)}
                    style={{ transform: 'scale(1.2)' }}
                  />
                </div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0'
                }}>
                  <div style={{ fontSize: '12px' }}>Trade Sounds</div>
                  <input
                    type="checkbox"
                    checked={tradeSounds}
                    onChange={e => setTradeSounds(e.target.checked)}
                    style={{ transform: 'scale(1.2)' }}
                  />
                </div>
              </div>

              <div className="settings-section" style={{ marginBottom: '20px' }}>
                <div style={{ fontWeight: '600', fontSize: '13px', marginBottom: '12px' }}>Auto-trade Limits</div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0',
                  borderBottom: `1px solid ${theme.panelBorder}40`
                }}>
                  <div style={{ fontSize: '12px' }}>Max Total Positions</div>
                  <input
                    type="number"
                    value={AUTO_TRADE_CONFIG.maxTotalPositions}
                    onChange={(e) => {
                      AUTO_TRADE_CONFIG.maxTotalPositions = parseInt(e.target.value) || 5;
                    }}
                    min="1"
                    max="20"
                    style={{
                      width: '80px',
                      background: theme.inputBg,
                      border: `1px solid ${theme.panelBorder}`,
                      borderRadius: '4px',
                      color: theme.textPrimary,
                      padding: '4px 8px',
                      fontSize: '12px',
                      fontFamily: "'JetBrains Mono', monospace"
                    }}
                  />
                </div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0',
                  borderBottom: `1px solid ${theme.panelBorder}40`
                }}>
                  <div style={{ fontSize: '12px' }}>Max Same Direction</div>
                  <input
                    type="number"
                    value={AUTO_TRADE_CONFIG.maxSameDirection}
                    onChange={(e) => {
                      AUTO_TRADE_CONFIG.maxSameDirection = parseInt(e.target.value) || 2;
                    }}
                    min="1"
                    max="10"
                    style={{
                      width: '80px',
                      background: theme.inputBg,
                      border: `1px solid ${theme.panelBorder}`,
                      borderRadius: '4px',
                      color: theme.textPrimary,
                      padding: '4px 8px',
                      fontSize: '12px',
                      fontFamily: "'JetBrains Mono', monospace"
                    }}
                  />
                </div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0'
                }}>
                  <div style={{ fontSize: '12px' }}>Risk Per Trade (%)</div>
                  <input
                    type="number"
                    value={AUTO_TRADE_CONFIG.riskPerTrade * 100}
                    onChange={(e) => {
                      AUTO_TRADE_CONFIG.riskPerTrade = (parseFloat(e.target.value) || 2) / 100;
                    }}
                    min="0.1"
                    max="10"
                    step="0.1"
                    style={{
                      width: '80px',
                      background: theme.inputBg,
                      border: `1px solid ${theme.panelBorder}`,
                      borderRadius: '4px',
                      color: theme.textPrimary,
                      padding: '4px 8px',
                      fontSize: '12px',
                      fontFamily: "'JetBrains Mono', monospace"
                    }}
                  />
                </div>
              </div>

              <div className="settings-section" style={{ marginBottom: '20px' }}>
                <div style={{ fontWeight: '600', fontSize: '13px', marginBottom: '12px' }}>Partial Close Settings</div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0',
                  borderBottom: `1px solid ${theme.panelBorder}40`
                }}>
                  <div style={{ fontSize: '12px' }}>Enable Partial Closing</div>
                  <input
                    type="checkbox"
                    checked={AUTO_TRADE_CONFIG.partialCloseEnabled}
                    onChange={(e) => {
                      AUTO_TRADE_CONFIG.partialCloseEnabled = e.target.checked;
                    }}
                    style={{ transform: 'scale(1.2)' }}
                  />
                </div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0',
                  borderBottom: `1px solid ${theme.panelBorder}40`
                }}>
                  <div style={{ fontSize: '12px' }}>Move to Breakeven at 50%</div>
                  <input
                    type="checkbox"
                    checked={AUTO_TRADE_CONFIG.trailingAfterPartial}
                    onChange={(e) => {
                      AUTO_TRADE_CONFIG.trailingAfterPartial = e.target.checked;
                    }}
                    style={{ transform: 'scale(1.2)' }}
                  />
                </div>
                {AUTO_TRADE_CONFIG.partialCloseLevels.map((level, idx) => (
                  <div key={idx} className="setting-item" style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    padding: '8px 0',
                    borderBottom: idx < AUTO_TRADE_CONFIG.partialCloseLevels.length - 1 ? `1px solid ${theme.panelBorder}40` : 'none'
                  }}>
                    <div style={{ fontSize: '12px' }}>{level.description}</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <input
                        type="number"
                        value={level.progress * 100}
                        onChange={(e) => {
                          const newValue = parseFloat(e.target.value) || 0;
                          AUTO_TRADE_CONFIG.partialCloseLevels[idx].progress = newValue / 100;
                        }}
                        min="0"
                        max="100"
                        step="5"
                        style={{
                          width: '60px',
                          background: theme.inputBg,
                          border: `1px solid ${theme.panelBorder}`,
                          borderRadius: '4px',
                          color: theme.textPrimary,
                          padding: '4px 6px',
                          fontSize: '11px',
                          fontFamily: "'JetBrains Mono', monospace",
                          textAlign: 'center'
                        }}
                      />
                      <span style={{ fontSize: '11px', color: theme.textSecondary }}>%</span>
                      <input
                        type="number"
                        value={level.closePercent * 100}
                        onChange={(e) => {
                          const newValue = parseFloat(e.target.value) || 0;
                          AUTO_TRADE_CONFIG.partialCloseLevels[idx].closePercent = newValue / 100;
                        }}
                        min="1"
                        max="100"
                        step="5"
                        style={{
                          width: '60px',
                          background: theme.inputBg,
                          border: `1px solid ${theme.panelBorder}`,
                          borderRadius: '4px',
                          color: theme.textPrimary,
                          padding: '4px 6px',
                          fontSize: '11px',
                          fontFamily: "'JetBrains Mono', monospace",
                          textAlign: 'center'
                        }}
                      />
                      <span style={{ fontSize: '11px', color: theme.textSecondary }}>%</span>
                    </div>
                  </div>
                ))}
              </div>

              <div className="settings-section" style={{ marginBottom: '20px' }}>
                <div style={{ fontWeight: '600', fontSize: '13px', marginBottom: '12px' }}> Bot Settings</div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0',
                  borderBottom: `1px solid ${theme.panelBorder}40`
                }}>
                  <div style={{ fontSize: '12px' }}>ATR Period</div>
                  <input
                    type="number"
                    value={state.current.utbot.config.atrPeriod}
                    onChange={(e) => {
                      state.current.utbot.config.atrPeriod = parseInt(e.target.value) || 26;
                      state.current.utbot.candles = [];
                      state.current.utbot.result = null;
                    }}
                    min="5"
                    max="50"
                    style={{
                      width: '80px',
                      background: theme.inputBg,
                      border: `1px solid ${theme.panelBorder}`,
                      borderRadius: '4px',
                      color: theme.textPrimary,
                      padding: '4px 8px',
                      fontSize: '12px',
                      fontFamily: "'JetBrains Mono', monospace"
                    }}
                  />
                </div>
                <div className="setting-item" style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 0'
                }}>
                  <div style={{ fontSize: '12px' }}>ATR Multiplier</div>
                  <input
                    type="number"
                    value={state.current.utbot.config.multiplier}
                    onChange={(e) => {
                      state.current.utbot.config.multiplier = parseFloat(e.target.value) || 2;
                      state.current.utbot.candles = [];
                      state.current.utbot.result = null;
                    }}
                    min="0.5"
                    max="10"
                    step="0.1"
                    style={{
                      width: '80px',
                      background: theme.inputBg,
                      border: `1px solid ${theme.panelBorder}`,
                      borderRadius: '4px',
                      color: theme.textPrimary,
                      padding: '4px 8px',
                      fontSize: '12px',
                      fontFamily: "'JetBrains Mono', monospace"
                    }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      <style>{`
        .alpha-terminal {
          font-family: 'Inter', sans-serif;
          font-size: 13px;
        }

        ::-webkit-scrollbar {
          width: 6px;
          height: 6px;
        }
        ::-webkit-scrollbar-track {
          background: transparent;
        }
        ::-webkit-scrollbar-thumb {
          background: ${theme.panelBorder};
          border-radius: 3px;
        }

        button:not(:disabled):hover, 
        .position-item:not(:disabled):hover, 
        .symbol-item:not(:disabled):hover {
          opacity: 0.9;
          transform: translateY(-1px);
        }

        @keyframes shimmer {
          0% { background-position: 100% 0; }
          100% { background-position: -100% 0; }
        }

        @keyframes pulse {
          0% { transform: scale(1); }
          50% { transform: scale(1.05); }
          100% { transform: scale(1); }
        }

        @media (max-width: 1200px) {
          .main-content { 
            grid-template-columns: 300px 1fr !important;
          }
          .trading-panel {
            display: none !important;
          }
        }

        @media (max-width: 768px) {
          .main-content { 
            grid-template-columns: 1fr !important;
          }
          .sidebar {
            display: none !important;
          }
          .top-nav {
            flex-wrap: wrap;
            height: auto;
            padding: 10px;
          }
          .timeframe-buttons {
            display: none !important;
          }
        }
      `}</style>
    </div>
  );
}