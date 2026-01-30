import asyncio
import json
import os
import time
import hashlib
from dataclasses import dataclass, field
from typing import Dict, Set, Optional, Any, List, Tuple
from datetime import datetime, timedelta, timezone
from collections import defaultdict
import pickle
import threading
import logging
import traceback

import MetaTrader5 as mt5
import websockets
from websockets.server import WebSocketServerProtocol
import numpy as np
import math

# ======================
# CONFIG
# ======================
WS_HOST = os.getenv("WS_HOST", "0.0.0.0")
WS_PORT = int(os.getenv("WS_PORT", "8080"))
DEFAULT_SYMBOL = os.getenv("WS_SYMBOL", "XAUUSD")
POLL_SLEEP = float(os.getenv("POLL_SLEEP", "0.1"))  # Increased from 0.001 to reduce CPU usage
HISTORY_LOOKBACK_SEC = 1 * 30 * 60  # 24 hours history
MAX_BARS = 5000  # Limit bars sent to frontend

# Closed positions persistence
CLOSED_POSITIONS_FILE = "closed_positions.pkl"
PERFORMANCE_HISTORY_FILE = "performance_history.pkl"

# Rate limiting
REQUEST_COOLDOWN_SEC = 1.0  # Minimum time between same-type requests
MAX_CONCURRENT_REQUESTS = 5  # Max concurrent trading operations

# ======================
# SYMBOL VARIATIONS
# ======================
SYMBOL_VARIATIONS = {
    'XAUUSD': ['XAUUSD', 'GOLD', 'XAUUSD.', 'GOLD.', 'XAU/USD', 'XAU-USD', 'XAUUSD-VIP', 'XAUUSD-VT', 'XAUUSD-STD', 'XAUUSD.a', 'XAUUSD.m', 'XAUUSD.i'],
    'EURUSD': ['EURUSD', 'EURUSD.', 'EUR/USD', 'EUR-USD', 'EURUSD-VIP', 'EURUSD-VT', 'EURUSD.a', 'EURUSD.m'],
    'GBPUSD': ['GBPUSD', 'GBPUSD.', 'GBP/USD', 'GBP-USD', 'GBPUSD-VIP', 'GBPUSD-VT', 'GBPUSD.a'],
    'USDJPY': ['USDJPY', 'USDJPY.', 'USD/JPY', 'USD-JPY', 'USDJPY-VIP', 'USDJPY-VT', 'USDJPY.a'],
    'BTCUSD': ['BTCUSD', 'BTCUSD.c', 'BTCUSD.m', 'BTCUSD.i', 'BTCUSDpro', 'BTCUSDT', 'BTCUSD-VIP'],
    'ETHUSD': ['ETHUSD', 'ETHUSD.c', 'ETHUSD.m', 'ETHUSD.i', 'ETHUSDpro', 'ETHUSDT', 'ETHUSD-VIP']
}

# ======================
# DATA STRUCTURES
# ======================
@dataclass
class MarketStatus:
    trend: str = "neutral"
    volatility: str = "low"
    session: str = "London"
    last_update: float = 0.0

@dataclass
class ClosedPosition:
    ticket: int
    symbol: str
    type: str  # 'buy' or 'sell'
    volume: float
    open_price: float
    close_price: float
    sl: float
    tp: float
    commission: float = 0.0
    swap: float = 0.0
    profit: float = 0.0
    open_time: datetime = None
    close_time: datetime = None
    duration_seconds: float = 0.0
    comment: str = ""
    partial_close_history: List[Dict] = field(default_factory=list)

@dataclass
class PerformanceStats:
    hourly: Dict[str, Any] = field(default_factory=lambda: {"profit": 0.0, "trades": 0, "win_rate": 0.0})
    daily: Dict[str, Any] = field(default_factory=lambda: {"profit": 0.0, "trades": 0, "win_rate": 0.0})
    weekly: Dict[str, Any] = field(default_factory=lambda: {"profit": 0.0, "trades": 0, "win_rate": 0.0})
    monthly: Dict[str, Any] = field(default_factory=lambda: {"profit": 0.0, "trades": 0, "win_rate": 0.0})
    session_wise: Dict[str, Dict[str, Any]] = field(default_factory=lambda: {
        "tokyo": {"profit": 0.0, "trades": 0, "win_rate": 0.0},
        "london": {"profit": 0.0, "trades": 0, "win_rate": 0.0},
        "newyork": {"profit": 0.0, "trades": 0, "win_rate": 0.0},
        "sydney": {"profit": 0.0, "trades": 0, "win_rate": 0.0}
    })
    symbol_wise: Dict[str, Dict[str, Any]] = field(default_factory=dict)
    last_update: float = 0.0

class Alert:
    def __init__(self, symbol: str, price: float, condition: str, active: bool = True):
        self.symbol = symbol
        self.price = price
        self.condition = condition  # 'above' or 'below'
        self.active = active
        self.triggered = False
        self.created = time.time()

# ======================
# GLOBAL STATE
# ======================
clients: Set[WebSocketServerProtocol] = set()
client_symbol: Dict[WebSocketServerProtocol, str] = {}
alerts: Dict[WebSocketServerProtocol, List[Alert]] = {}
market_status: Dict[str, MarketStatus] = {}
closed_positions: List[ClosedPosition] = []
performance_stats = PerformanceStats()

# Symbol mapping cache
symbol_mapping_cache: Dict[str, str] = {}

# Filling mode cache
filling_mode_cache: Dict[str, Dict[str, Any]] = {
    'MARKET': {},
    'PENDING': {},
    'INVALID_MODES': {}  # Track invalid modes per symbol+order_type
}

# Thread lock for closed positions
closed_positions_lock = threading.Lock()

# Rate limiting
last_request_time: Dict[WebSocketServerProtocol, Dict[str, float]] = defaultdict(dict)
request_semaphore = asyncio.Semaphore(MAX_CONCURRENT_REQUESTS)

# ======================
# LOGGING SETUP
# ======================
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)

# ======================
# UTILITY FUNCTIONS
# ======================
def safe_float(value, default=0.0):
    """Convert value to float safely."""
    try:
        if isinstance(value, (int, float)):
            result = float(value)
            if math.isnan(result) or math.isinf(result):
                return default
            return result
        return default
    except (ValueError, TypeError):
        return default

def safe_round(value, decimals=2):
    """Round a value safely."""
    try:
        return round(safe_float(value), decimals)
    except:
        return 0.0

# ======================
# RATE LIMITING
# ======================
async def rate_limit(ws: WebSocketServerProtocol, request_type: str) -> bool:
    """Check if request is allowed based on rate limiting."""
    now = time.time()
    last_time = last_request_time[ws].get(request_type, 0)
    
    if now - last_time < REQUEST_COOLDOWN_SEC:
        return False
    
    last_request_time[ws][request_type] = now
    return True

# ======================
# PERSISTENCE FUNCTIONS
# ======================
def load_closed_positions():
    """Load closed positions from file."""
    global closed_positions
    try:
        if os.path.exists(CLOSED_POSITIONS_FILE):
            with open(CLOSED_POSITIONS_FILE, 'rb') as f:
                loaded = pickle.load(f)
                # Ensure we only keep recent positions (last 1000)
                closed_positions = loaded[-1000:] if len(loaded) > 1000 else loaded
                logger.info(f"Loaded {len(closed_positions)} closed positions")
    except Exception as e:
        logger.error(f"Failed to load closed positions: {e}")
        closed_positions = []

def save_closed_positions():
    """Save closed positions to file."""
    try:
        with closed_positions_lock:
            with open(CLOSED_POSITIONS_FILE, 'wb') as f:
                pickle.dump(closed_positions, f)
    except Exception as e:
        logger.error(f"Failed to save closed positions: {e}")

def load_performance_history():
    """Load performance history from file."""
    global performance_stats
    try:
        if os.path.exists(PERFORMANCE_HISTORY_FILE):
            with open(PERFORMANCE_HISTORY_FILE, 'rb') as f:
                performance_stats = pickle.load(f)
                logger.info("Loaded performance history")
    except Exception as e:
        logger.error(f"Failed to load performance history: {e}")

def save_performance_history():
    """Save performance history to file."""
    try:
        with open(PERFORMANCE_HISTORY_FILE, 'wb') as f:
            pickle.dump(performance_stats, f)
    except Exception as e:
        logger.error(f"Failed to save performance history: {e}")

# ======================
# PERFORMANCE CALCULATION FUNCTIONS
# ======================
def update_performance_stats():
    """Update performance statistics from closed positions."""
    global performance_stats
    
    now = time.time()
    # Update every 30 seconds
    if now - performance_stats.last_update < 30:
        return
    
    with closed_positions_lock:
        if not closed_positions:
            return
        
        # Calculate time windows
        one_hour_ago = datetime.fromtimestamp(now - 3600)
        one_day_ago = datetime.fromtimestamp(now - 86400)
        one_week_ago = datetime.fromtimestamp(now - 604800)
        one_month_ago = datetime.fromtimestamp(now - 2592000)
        
        # Reset stats
        performance_stats.hourly = {"profit": 0.0, "trades": 0, "wins": 0}
        performance_stats.daily = {"profit": 0.0, "trades": 0, "wins": 0}
        performance_stats.weekly = {"profit": 0.0, "trades": 0, "wins": 0}
        performance_stats.monthly = {"profit": 0.0, "trades": 0, "wins": 0}
        
        # Reset session stats
        for session in performance_stats.session_wise:
            performance_stats.session_wise[session] = {"profit": 0.0, "trades": 0, "wins": 0}
        
        # Reset symbol stats
        performance_stats.symbol_wise = {}
        
        # Calculate stats
        for pos in closed_positions:
            if not pos.close_time:
                continue
                
            # Time-based stats
            if pos.close_time >= one_hour_ago:
                performance_stats.hourly["profit"] += pos.profit
                performance_stats.hourly["trades"] += 1
                if pos.profit > 0:
                    performance_stats.hourly["wins"] += 1
            
            if pos.close_time >= one_day_ago:
                performance_stats.daily["profit"] += pos.profit
                performance_stats.daily["trades"] += 1
                if pos.profit > 0:
                    performance_stats.daily["wins"] += 1
            
            if pos.close_time >= one_week_ago:
                performance_stats.weekly["profit"] += pos.profit
                performance_stats.weekly["trades"] += 1
                if pos.profit > 0:
                    performance_stats.weekly["wins"] += 1
            
            if pos.close_time >= one_month_ago:
                performance_stats.monthly["profit"] += pos.profit
                performance_stats.monthly["trades"] += 1
                if pos.profit > 0:
                    performance_stats.monthly["wins"] += 1
            
            # Session-based stats
            session = get_session(pos.close_time)
            if session in performance_stats.session_wise:
                performance_stats.session_wise[session]["profit"] += pos.profit
                performance_stats.session_wise[session]["trades"] += 1
                if pos.profit > 0:
                    performance_stats.session_wise[session]["wins"] += 1
            
            # Symbol-based stats
            if pos.symbol not in performance_stats.symbol_wise:
                performance_stats.symbol_wise[pos.symbol] = {"profit": 0.0, "trades": 0, "wins": 0}
            
            performance_stats.symbol_wise[pos.symbol]["profit"] += pos.profit
            performance_stats.symbol_wise[pos.symbol]["trades"] += 1
            if pos.profit > 0:
                performance_stats.symbol_wise[pos.symbol]["wins"] += 1
        
        # Calculate win rates
        for time_frame in ["hourly", "daily", "weekly", "monthly"]:
            stats = getattr(performance_stats, time_frame)
            if stats["trades"] > 0:
                stats["win_rate"] = (stats["wins"] / stats["trades"]) * 100
            else:
                stats["win_rate"] = 0.0
        
        for session in performance_stats.session_wise:
            stats = performance_stats.session_wise[session]
            if stats["trades"] > 0:
                stats["win_rate"] = (stats["wins"] / stats["trades"]) * 100
            else:
                stats["win_rate"] = 0.0
        
        for symbol in performance_stats.symbol_wise:
            stats = performance_stats.symbol_wise[symbol]
            if stats["trades"] > 0:
                stats["win_rate"] = (stats["wins"] / stats["trades"]) * 100
            else:
                stats["win_rate"] = 0.0
        
        performance_stats.last_update = now
        
        # Save periodically
        save_performance_history()

def add_closed_position(position_data: Dict[str, Any]):
    """Add a closed position to history."""
    try:
        with closed_positions_lock:
            # Check if position already exists
            existing = any(p.ticket == position_data["ticket"] for p in closed_positions)
            if existing:
                return
            
            closed_pos = ClosedPosition(
                ticket=position_data["ticket"],
                symbol=position_data["symbol"],
                type=position_data["type"],
                volume=position_data["volume"],
                open_price=position_data["open_price"],
                close_price=position_data["close_price"],
                sl=position_data.get("sl", 0.0),
                tp=position_data.get("tp", 0.0),
                commission=position_data.get("commission", 0.0),
                swap=position_data.get("swap", 0.0),
                profit=position_data.get("profit", 0.0),
                open_time=position_data.get("open_time"),
                close_time=position_data.get("close_time", datetime.now()),
                duration_seconds=position_data.get("duration_seconds", 0.0),
                comment=position_data.get("comment", ""),
                partial_close_history=position_data.get("partial_close_history", [])
            )
            
            closed_positions.append(closed_pos)
            
            # Keep only last 1000 positions
            if len(closed_positions) > 1000:
                closed_positions.pop(0)
            
            # Save to disk
            save_closed_positions()
            
            # Update performance stats
            update_performance_stats()
            
            logger.info(f"Added closed position {closed_pos.type} {closed_pos.symbol}: P&L ${closed_pos.profit:.2f}")
            
    except Exception as e:
        logger.error(f"Failed to add closed position: {e}")

def get_closed_positions(limit: int = 50, symbol: str = None, time_frame: str = None) -> List[Dict]:
    """Get closed positions with optional filters."""
    with closed_positions_lock:
        positions = closed_positions.copy()
    
    # Apply filters
    if symbol:
        positions = [p for p in positions if p.symbol.upper() == symbol.upper()]
    
    if time_frame:
        now = datetime.now()
        if time_frame == "hourly":
            cutoff = now - timedelta(hours=1)
        elif time_frame == "daily":
            cutoff = now - timedelta(days=1)
        elif time_frame == "weekly":
            cutoff = now - timedelta(weeks=1)
        elif time_frame == "monthly":
            cutoff = now - timedelta(days=30)
        else:
            cutoff = now - timedelta(days=365)  # Yearly by default
        
        positions = [p for p in positions if p.close_time and p.close_time >= cutoff]
    
    # Sort by close time (newest first) and limit
    positions.sort(key=lambda x: x.close_time if x.close_time else datetime.min, reverse=True)
    
    # Convert to dict format
    result = []
    for pos in positions[:limit]:
        result.append({
            "id": pos.ticket,  # Add 'id' field for frontend
            "ticket": pos.ticket,
            "symbol": pos.symbol,
            "side": pos.type.upper(),  # Changed from 'type' to 'side' for frontend consistency
            "type": pos.type,  # Keep original for backward compatibility
            "volume": round(pos.volume, 2),
            "open_price": round(pos.open_price, 5),
            "close_price": round(pos.close_price, 5),
            "sl": round(pos.sl, 5) if pos.sl else 0.0,
            "tp": round(pos.tp, 5) if pos.tp else 0.0,
            "profit": round(pos.profit, 2),
            "pnl": round(pos.profit, 2),  # Add pnl for frontend
            "open_time": pos.open_time.isoformat() if pos.open_time else "",
            "close_time": pos.close_time.isoformat() if pos.close_time else "",
            "closeTime": pos.close_time.timestamp() * 1000 if pos.close_time else 0,  # For frontend
            "duration_seconds": pos.duration_seconds,
            "comment": pos.comment if hasattr(pos, 'comment') else "",
            "partial_closes": len(pos.partial_close_history) if hasattr(pos, 'partial_close_history') else 0
        })
    
    return result

def get_performance_summary() -> Dict[str, Any]:
    """Get comprehensive performance summary."""
    update_performance_stats()
    
    with closed_positions_lock:
        total_trades = len(closed_positions)
        winning_trades = sum(1 for p in closed_positions if p.profit > 0)
        losing_trades = total_trades - winning_trades
        
        total_profit = sum(p.profit for p in closed_positions)
        
        # Calculate averages
        avg_win = 0.0
        if winning_trades > 0:
            win_sum = sum(p.profit for p in closed_positions if p.profit > 0)
            avg_win = win_sum / winning_trades
        
        avg_loss = 0.0
        if losing_trades > 0:
            loss_sum = sum(p.profit for p in closed_positions if p.profit < 0)
            avg_loss = loss_sum / losing_trades
        
        # Calculate drawdown
        max_drawdown = 0.0
        if closed_positions:
            equity_curve = []
            running_balance = 0
            sorted_positions = sorted(closed_positions, 
                                     key=lambda x: x.close_time if x.close_time else datetime.min)
            
            for pos in sorted_positions:
                running_balance += pos.profit
                equity_curve.append(running_balance)
            
            peak = 0.0
            for equity in equity_curve:
                if equity > peak:
                    peak = equity
                drawdown = peak - equity
                if drawdown > max_drawdown:
                    max_drawdown = drawdown
        
        # Calculate profit factor
        total_losses = abs(sum(p.profit for p in closed_positions if p.profit < 0))
        profit_factor = 0.0
        
        if total_losses > 0:
            profit_factor = total_profit / total_losses
        elif total_profit > 0:
            profit_factor = 999.99  # Large number instead of Infinity
        
        # Best and worst trades
        best_trade = 0.0
        worst_trade = 0.0
        if closed_positions:
            profits = [p.profit for p in closed_positions]
            best_trade = max(profits)
            worst_trade = min(profits)
        
        # Prepare session-wise stats
        session_data = {}
        for session in ["tokyo", "london", "newyork", "sydney"]:
            if session in performance_stats.session_wise:
                stats = performance_stats.session_wise[session]
                session_data[session] = {
                    "profit": round(stats.get("profit", 0.0), 2),
                    "trades": stats.get("trades", 0),
                    "win_rate": round(stats.get("win_rate", 0.0), 1)
                }
        
        # Prepare symbol-wise stats
        symbol_data = {}
        for symbol, stats in performance_stats.symbol_wise.items():
            symbol_data[symbol] = {
                "profit": round(stats.get("profit", 0.0), 2),
                "trades": stats.get("trades", 0),
                "win_rate": round(stats.get("win_rate", 0.0), 1)
            }
        
        return {
            "hourly": {
                "profit": round(performance_stats.hourly.get("profit", 0.0), 2),
                "trades": performance_stats.hourly.get("trades", 0),
                "win_rate": round(performance_stats.hourly.get("win_rate", 0.0), 1)
            },
            "daily": {
                "profit": round(performance_stats.daily.get("profit", 0.0), 2),
                "trades": performance_stats.daily.get("trades", 0),
                "win_rate": round(performance_stats.daily.get("win_rate", 0.0), 1)
            },
            "weekly": {
                "profit": round(performance_stats.weekly.get("profit", 0.0), 2),
                "trades": performance_stats.weekly.get("trades", 0),
                "win_rate": round(performance_stats.weekly.get("win_rate", 0.0), 1)
            },
            "monthly": {
                "profit": round(performance_stats.monthly.get("profit", 0.0), 2),
                "trades": performance_stats.monthly.get("trades", 0),
                "win_rate": round(performance_stats.monthly.get("win_rate", 0.0), 1)
            },
            "session_wise": session_data,
            "symbol_wise": symbol_data,
            "overall": {
                "total_trades": total_trades,
                "winning_trades": winning_trades,
                "losing_trades": losing_trades,
                "win_rate": round((winning_trades / total_trades * 100) if total_trades > 0 else 0.0, 1),
                "total_profit": round(total_profit, 2),
                "avg_win": round(avg_win, 2),
                "avg_loss": round(avg_loss, 2),
                "profit_factor": round(profit_factor, 2),
                "max_drawdown": round(max_drawdown, 2),
                "best_trade": round(best_trade, 2),
                "worst_trade": round(worst_trade, 2)
            }
        }

# ======================
# SYMBOL RESOLUTION FUNCTIONS
# ======================
def discover_symbol_variation(symbol: str) -> str:
    """Try to find the correct symbol variation for the broker."""
    base_symbol = symbol.upper()
    
    # Check cache first
    if base_symbol in symbol_mapping_cache:
        return symbol_mapping_cache[base_symbol]
    
    # Check symbol variations
    if base_symbol in SYMBOL_VARIATIONS:
        variations = SYMBOL_VARIATIONS[base_symbol]
        for variation in variations:
            info = mt5.symbol_info(variation)
            if info is not None:
                symbol_mapping_cache[base_symbol] = variation
                return variation
    
    # Try to find by searching all symbols
    try:
        all_symbols = mt5.symbols_get()
        if all_symbols:
            # Exact match
            for s in all_symbols:
                if s.name.upper() == base_symbol:
                    symbol_mapping_cache[base_symbol] = s.name
                    return s.name
            
            # Partial match
            for s in all_symbols:
                symbol_name = s.name.upper()
                if base_symbol in symbol_name or symbol_name in base_symbol:
                    symbol_mapping_cache[base_symbol] = s.name
                    return s.name
    except Exception as e:
        logger.error(f"Error searching symbols: {e}")
    
    # Return original if nothing found
    symbol_mapping_cache[base_symbol] = symbol
    return symbol

def get_actual_symbol(symbol: str) -> str:
    """Get the actual symbol name that works with the broker."""
    actual_symbol = symbol_mapping_cache.get(symbol.upper(), symbol)
    
    # Ensure symbol is selected
    mt5.symbol_select(actual_symbol, True)
    
    return actual_symbol

# ======================
# BROKER TYPE DETECTION
# ======================
def get_broker_type() -> str:
    """Detect broker type for filling mode handling."""
    try:
        account_info = mt5.account_info()
        if not account_info:
            return "UNKNOWN"
        
        server = getattr(account_info, "server", "").upper()
        login = str(account_info.login)
        
        # VT Markets detection
        if ("VT" in server or "VTMARKETS" in server or 
            "1014934" in login or any(x in server for x in ["VTMARKET", "VT-MARKET"])):
            return "VT_MARKETS"
        
        # Exness detection
        elif ("EXNESS" in server or any(x in server for x in ["EXNESS", "EX-", "REAL", "DEMO"])):
            return "EXNESS"
        
        else:
            return "UNKNOWN"
    except Exception as e:
        logger.error(f"Broker detection error: {e}")
        return "UNKNOWN"

# ======================
# FILLING MODE HANDLING
# ======================
def get_available_filling_modes(symbol: str) -> List[tuple]:
    """Get available filling modes for a symbol."""
    actual_symbol = get_actual_symbol(symbol)
    
    # All possible filling modes
    all_modes = [
        (mt5.ORDER_FILLING_IOC, "IOC"),
        (mt5.ORDER_FILLING_FOK, "FOK"),
        (mt5.ORDER_FILLING_RETURN, "RETURN"),
    ]
    
    return all_modes

def get_filling_mode_priority(symbol: str, is_market_order: bool) -> List[tuple]:
    """Get priority list of filling modes to try."""
    actual_symbol = get_actual_symbol(symbol)
    broker_type = get_broker_type()
    
    # Get all available modes
    all_modes = get_available_filling_modes(actual_symbol)
    
    # Check if we have cached invalid modes
    invalid_key = f"{actual_symbol}_{'MARKET' if is_market_order else 'PENDING'}_INVALID"
    invalid_modes = filling_mode_cache['INVALID_MODES'].get(invalid_key, set())
    
    # Filter out invalid modes (but keep NO_FILLING)
    valid_modes = []
    for mode, name in all_modes:
        if name not in invalid_modes:
            valid_modes.append((mode, name))
    
    logger.debug(f"Available filling modes for {actual_symbol}: {[name for _, name in valid_modes]}")
    
    # Use broker.py's approach for VT Markets: try RETURN, FOK, IOC first, then NO_FILLING
    if broker_type == "VT_MARKETS":
        # Try RETURN, FOK, IOC first, then NO_FILLING
        priority = [(mode, name) for mode, name in valid_modes if mode is not None] + [(None, "NO_FILLING")]
        return priority
    else:
        # Default approach for other brokers: NO_FILLING first
        return [(None, "NO_FILLING")] + [(mode, name) for mode, name in valid_modes if mode is not None]

def mark_mode_invalid(symbol: str, is_market_order: bool, mode_name: str):
    """Mark a filling mode as invalid for future attempts."""
    actual_symbol = get_actual_symbol(symbol)
    invalid_key = f"{actual_symbol}_{'MARKET' if is_market_order else 'PENDING'}_INVALID"
    
    if invalid_key not in filling_mode_cache['INVALID_MODES']:
        filling_mode_cache['INVALID_MODES'][invalid_key] = set()
    
    filling_mode_cache['INVALID_MODES'][invalid_key].add(mode_name)
    logger.info(f"Marked {mode_name} as invalid for {actual_symbol}")

def cache_successful_filling_mode(symbol: str, is_market_order: bool, mode: int):
    """Cache successful filling mode for future use."""
    actual_symbol = get_actual_symbol(symbol)
    cache_type = 'MARKET' if is_market_order else 'PENDING'
    filling_mode_cache[cache_type][actual_symbol] = mode
    logger.info(f"Cached filling mode for {actual_symbol} ({cache_type}): {mode}")

def try_order_with_filling_modes(request: dict, symbol: str, is_market_order: bool, retries: int = 2):
    """
    Try order with different filling modes.
    Returns (result, mode_used, error_code)
    """
    actual_symbol = get_actual_symbol(symbol)
    
    # Get priority modes
    priority_modes = get_filling_mode_priority(actual_symbol, is_market_order)
    
    logger.info(f"Trying {len(priority_modes)} filling modes for {actual_symbol}")
    
    last_error = None
    
    for mode, mode_name in priority_modes:
        logger.debug(f"Trying mode: {mode_name}")
        
        req = dict(request)
        
        if mode is not None:
            req["type_filling"] = mode
        else:
            req.pop("type_filling", None)
        
        # Update price with current tick
        if is_market_order:
            tick = mt5.symbol_info_tick(actual_symbol)
            symbol_info = mt5.symbol_info(actual_symbol)
            if tick and symbol_info:
                digits = symbol_info.digits
                if req["type"] == mt5.ORDER_TYPE_BUY:
                    req["price"] = round(float(tick.ask), digits)
                else:
                    req["price"] = round(float(tick.bid), digits)
        
        # Try with retries
        for attempt in range(max(1, retries)):
            logger.debug(f"Attempt {attempt + 1}/{retries}")
            result = mt5.order_send(req)
            
            # Success
            if result and hasattr(result, "retcode") and int(result.retcode) == int(mt5.TRADE_RETCODE_DONE):
                logger.info(f"Order succeeded with mode: {mode_name}")
                
                # Cache successful mode
                if mode is not None:
                    cache_successful_filling_mode(symbol, is_market_order, mode)
                
                return result, mode_name, None
            
            # Track error
            if result:
                last_error = result.retcode
                logger.warning(f"Mode {mode_name} failed: {result.retcode} - {result.comment}")
                
                # Mark as invalid if it's an invalid fill error
                if result.retcode in [10030, 10015, 10016]:
                    break  # Skip remaining retries for this mode
            else:
                logger.error("mt5.order_send returned None")
                last_error = "MT5_NO_RESPONSE"
            
            time.sleep(0.1)
    
    return None, "ALL_MODES_FAILED", last_error

# ======================
# UTILITY FUNCTIONS
# ======================
def get_session(time_utc: datetime) -> str:
    hour = time_utc.hour
    if 1 <= hour < 10:
        return "Tokyo"
    elif 8 <= hour < 17:
        return "London"
    elif 13 <= hour < 22:
        return "New York"
    return "Sydney"

def analyze_volatility(prices: List[float]) -> str:
    if not prices or len(prices) < 2:
        return "low"
    
    returns = np.diff(np.log(prices))
    volatility = np.std(returns) * np.sqrt(252)
    
    if volatility > 0.25:
        return "high"
    elif volatility > 0.15:
        return "medium"
    return "low"

def analyze_trend(prices: List[float]) -> str:
    if not prices or len(prices) < 10:
        return "neutral"
    
    short_ma = np.mean(prices[-10:])
    long_ma = np.mean(prices[-50:]) if len(prices) >= 50 else short_ma
    
    diff = (short_ma - long_ma) / long_ma * 100
    
    if diff > 0.5:
        return "bullish"
    elif diff < -0.5:
        return "bearish"
    return "neutral"

# ======================
# DATA CONVERSION HELPERS
# ======================
def mt5_now_sec(symbol: str) -> int:
    tick = mt5.symbol_info_tick(symbol)
    return int(tick.time) if tick else int(time.time())

def tick_time_ms(t) -> int:
    if hasattr(t, "time_msc"):
        return int(t.time_msc)
    elif hasattr(t, "time"):
        return int(t.time * 1000)
    elif "time_msc" in t.dtype.names:
        return int(t["time_msc"])
    else:
        return int(t["time"] * 1000)

def price_from_tick(t) -> float:
    if hasattr(t, "bid"):
        last = float(getattr(t, "last", 0.0) or 0.0)
        return last if last > 0 else (float(t.bid) + float(t.ask)) / 2.0
    last = float(t["last"])
    return last if last > 0 else (float(t["bid"]) + float(t["ask"])) / 2.0

def calculate_spread(bid: float, ask: float, digits: int) -> float:
    if bid == 0 or ask == 0:
        return 0.0
    spread = (ask - bid) * (10 ** digits)
    return round(spread, 1)

def get_symbol_digits(symbol: str) -> int:
    info = mt5.symbol_info(symbol)
    if info:
        return info.digits
    return 5  # Default for forex pairs

def ticks_to_bars(ticks, pulse_ms: int):
    if ticks is None or len(ticks) == 0:
        return []
    
    bars = {}
    for t in ticks:
        ts_ms = tick_time_ms(t)
        price = price_from_tick(t)
        bucket_ms = (ts_ms // pulse_ms) * pulse_ms
        t_sec = bucket_ms // 1000

        if t_sec not in bars:
            bars[t_sec] = {
                "time": int(t_sec),
                "open": price,
                "high": price,
                "low": price,
                "close": price,
                "volume": 1
            }
        else:
            b = bars[t_sec]
            b["high"] = max(b["high"], price)
            b["low"] = min(b["low"], price)
            b["close"] = price
            b["volume"] += 1
    
    # Convert to list and sort
    bars_list = sorted(bars.values(), key=lambda b: b["time"])
    
    # Limit number of bars
    if len(bars_list) > MAX_BARS:
        bars_list = bars_list[-MAX_BARS:]
    
    return bars_list

def load_tick_history(symbol: str, pulse_ms: int):
    to_sec = mt5_now_sec(symbol)
    from_sec = to_sec - HISTORY_LOOKBACK_SEC
    
    # Try to get ticks in smaller chunks to avoid memory issues
    chunk_size = 86400  # 1 day in seconds
    all_ticks = []
    
    for chunk_start in range(from_sec, to_sec, chunk_size):
        chunk_end = min(chunk_start + chunk_size, to_sec)
        ticks = mt5.copy_ticks_range(symbol, chunk_start, chunk_end, mt5.COPY_TICKS_ALL)
        if ticks is not None and len(ticks) > 0:
            all_ticks.extend(ticks)
    
    if not all_ticks:
        # Fallback to minute bars if no ticks available
        rates = mt5.copy_rates_from_pos(symbol, mt5.TIMEFRAME_M1, 0, MAX_BARS)
        if rates is not None:
            bars = []
            for rate in rates:
                bars.append({
                    "time": int(rate[0]),
                    "open": float(rate[1]),
                    "high": float(rate[2]),
                    "low": float(rate[3]),
                    "close": float(rate[4]),
                    "volume": int(rate[5])
                })
            return bars
        return []
    
    return ticks_to_bars(all_ticks, pulse_ms)

# ======================
# TRADING & ACCOUNT HELPERS
# ======================
def get_account_info():
    info = mt5.account_info()
    if not info:
        return {
            "balance": 10000.00,
            "equity": 10000.00,
            "margin": 0.00,
            "freeMargin": 10000.00,
            "profit": 0.00,
            "leverage": 100,
            "currency": "USD",
            "marginLevel": 0.0,
            "margin_free": 10000.00
        }
    
    margin_level = (info.equity / info.margin * 100) if info.margin > 0 else 0
    
    return {
        "balance": float(info.balance),
        "equity": float(info.equity),
        "margin": float(info.margin),
        "freeMargin": float(info.margin_free),
        "profit": float(info.profit),
        "leverage": int(info.leverage),
        "currency": info.currency,
        "marginLevel": float(margin_level),
        "margin_free": float(info.margin_free)
    }

def get_positions():
    positions = mt5.positions_get()
    if not positions:
        return []
    
    data = []
    for p in positions:
        # Format time
        pos_time = datetime.fromtimestamp(p.time).strftime("%H:%M:%S") if p.time > 0 else "00:00:00"
        
        data.append({
            "id": p.ticket,
            "ticket": p.ticket,
            "symbol": p.symbol,
            "side": 'BUY' if p.type == mt5.POSITION_TYPE_BUY else 'SELL',  # Changed to 'side' for consistency
            "type": 'buy' if p.type == mt5.POSITION_TYPE_BUY else 'sell',  # Keep for backward compatibility
            "vol": float(p.volume),
            "volume": float(p.volume),
            "openPrice": float(p.price_open),
            "entry": float(p.price_open),
            "currentPrice": float(p.price_current),
            "price_current": float(p.price_current),
            "market": float(p.price_current),
            "sl": float(p.sl),
            "tp": float(p.tp),
            "profit": float(p.profit + p.swap),
            "pnl": float(p.profit + p.swap),
            "time": pos_time,
            "source": "broker"
        })
    return data

def get_orders():
    orders = mt5.orders_get()
    if not orders:
        return []
    
    data = []
    for o in orders:
        order_type = ""
        if o.type == mt5.ORDER_TYPE_BUY_LIMIT:
            order_type = "buy_limit"
        elif o.type == mt5.ORDER_TYPE_SELL_LIMIT:
            order_type = "sell_limit"
        elif o.type == mt5.ORDER_TYPE_BUY_STOP:
            order_type = "buy_stop"
        elif o.type == mt5.ORDER_TYPE_SELL_STOP:
            order_type = "sell_stop"
        else:
            order_type = "pending"
        
        data.append({
            "id": o.ticket,
            "symbol": o.symbol,
            "type": order_type,
            "vol": float(o.volume_initial),
            "price": float(o.price_open),
            "sl": float(o.sl),
            "tp": float(o.tp),
            "time": datetime.fromtimestamp(o.time_setup).strftime("%H:%M:%S") if o.time_setup > 0 else "00:00:00"
        })
    return data

def execute_order(data):
    """Execute order with VT Markets specific handling."""
    symbol = data['symbol']
    action = data['action']  # 'buy' or 'sell'
    volume = float(data['volume'])
    
    # Accept SL/TP as exact levels
    sl = float(data.get('sl', 0))
    tp = float(data.get('tp', 0))
    
    comment = data.get('comment', 'Scalper Order')
    request_id = data.get('request_id', '')
    
    logger.info(f"Order received: Symbol={symbol}, Action={action}, Volume={volume}, SL={sl}, TP={tp}")
    
    # Get actual symbol variation
    actual_symbol = discover_symbol_variation(symbol)
    logger.info(f"Symbol resolution: {symbol} -> {actual_symbol}")
    
    # Check if symbol is available
    if not mt5.symbol_select(actual_symbol, True):
        error_msg = {"status": "error", "msg": f"Symbol {symbol} not available (tried: {actual_symbol})"}
        logger.error(error_msg['msg'])
        return error_msg
    
    # Get current price
    tick = mt5.symbol_info_tick(actual_symbol)
    if not tick:
        error_msg = {"status": "error", "msg": "No tick data available"}
        logger.error(error_msg['msg'])
        return error_msg
    
    # Determine price and order type
    price = float(tick.ask) if action == 'buy' else float(tick.bid)
    order_type = mt5.ORDER_TYPE_BUY if action == 'buy' else mt5.ORDER_TYPE_SELL
    
    # Get symbol info
    symbol_info = mt5.symbol_info(actual_symbol)
    if not symbol_info:
        error_msg = {"status": "error", "msg": "Cannot get symbol info"}
        logger.error(error_msg['msg'])
        return error_msg
    
    digits = symbol_info.digits
    point = symbol_info.point
    
    logger.info(f"Order details: Price={price}, Digits={digits}, Point={point}")
    
    # Get broker type
    broker_type = get_broker_type()
    logger.info(f"Broker type: {broker_type}")
    
    # Use broker.py's approach - minimal validation, just round to correct digits
    if sl > 0:
        sl = round(sl, digits)
        logger.info(f"SL rounded to {digits} digits: {sl}")
    
    if tp > 0:
        tp = round(tp, digits)
        logger.info(f"TP rounded to {digits} digits: {tp}")
    
    # Prepare trade request - SIMILAR TO BROKER.PY
    request = {
        "action": mt5.TRADE_ACTION_DEAL,
        "symbol": actual_symbol,
        "volume": volume,
        "type": order_type,
        "price": price,
        "sl": sl if sl > 0 else 0.0,
        "tp": tp if tp > 0 else 0.0,
        "deviation": 50,  # BROKER.PY uses 50
        "magic": 234000,
        "comment": comment,
        "type_time": mt5.ORDER_TIME_GTC,
    }
    
    logger.info("Sending order...")
    
    # Try order with filling modes
    result, mode_used, error = try_order_with_filling_modes(request, actual_symbol, is_market_order=True)
    
    if result and result.retcode == mt5.TRADE_RETCODE_DONE:
        logger.info(f"Order successful: {action.upper()} {actual_symbol} {volume} lots at {price}")
        
        return {
            "status": "success",
            "msg": f"Order executed: {result.comment}",
            "order_id": result.order,
            "deal_id": result.deal,
            "price": price,
            "sl": sl,
            "tp": tp,
            "volume": volume,
            "filling_mode": mode_used,
            "actual_symbol": actual_symbol,
            "request_id": request_id
        }
    
    # Order failed
    error_msg = {
        "status": "error",
        "msg": f"Order failed. Last error: {getattr(result, 'comment', 'Unknown error') if result else 'No result'}",
        "retcode": getattr(result, "retcode", error),
        "filling_mode_tried": mode_used,
        "request_id": request_id
    }
    
    logger.error(f"Order failed: {error_msg}")
    return error_msg

def close_position(ticket_id):
    positions = mt5.positions_get(ticket=ticket_id)
    if not positions:
        return {"status": "error", "msg": "Position not found"}
    
    pos = positions[0]
    
    # Get actual symbol
    actual_symbol = discover_symbol_variation(pos.symbol)
    
    # Get current tick
    tick = mt5.symbol_info_tick(actual_symbol)
    if not tick:
        return {"status": "error", "msg": "No tick data"}
    
    # Determine close parameters
    is_buy = pos.type == mt5.POSITION_TYPE_BUY
    price = float(tick.bid) if is_buy else float(tick.ask)
    order_type = mt5.ORDER_TYPE_SELL if is_buy else mt5.ORDER_TYPE_BUY
    
    # Prepare request
    request = {
        "action": mt5.TRADE_ACTION_DEAL,
        "symbol": actual_symbol,
        "volume": float(pos.volume),
        "type": order_type,
        "position": ticket_id,
        "price": price,
        "deviation": 50,  # BROKER.PY uses 50
        "magic": 234000,
        "comment": "Scalper Close",
        "type_time": mt5.ORDER_TIME_GTC,
    }
    
    # Try with filling mode handling
    result, mode_used, error = try_order_with_filling_modes(request, actual_symbol, is_market_order=True)
    
    if not result or result.retcode != mt5.TRADE_RETCODE_DONE:
        return {
            "status": "error", 
            "msg": f"Close failed: {getattr(result, 'comment', 'Unknown error') if result else 'No result'}",
            "filling_mode_tried": mode_used
        }
    
    logger.info(f"Closed position {ticket_id} ({actual_symbol}) with filling mode: {mode_used}")
    
    # Record closed position
    closed_data = {
        "ticket": pos.ticket,
        "symbol": pos.symbol,
        "type": 'buy' if pos.type == mt5.POSITION_TYPE_BUY else 'sell',
        "volume": float(pos.volume),
        "open_price": float(pos.price_open),
        "close_price": price,
        "sl": float(pos.sl),
        "tp": float(pos.tp),
        "profit": float(pos.profit + pos.swap),
        "commission": 0.0,  # MT5 doesn't provide commission in position info
        "swap": float(pos.swap),
        "open_time": datetime.fromtimestamp(pos.time) if pos.time > 0 else None,
        "close_time": datetime.now(),
        "duration_seconds": (datetime.now() - datetime.fromtimestamp(pos.time)).total_seconds() if pos.time > 0 else 0,
        "comment": pos.comment if hasattr(pos, 'comment') else "",
        "partial_close_history": []  # Track partial closes if needed
    }
    
    add_closed_position(closed_data)
    
    return {
        "status": "success", 
        "msg": f"Position closed: {result.comment}",
        "filling_mode": mode_used,
        "closed_position": {
            "ticket": pos.ticket,
            "profit": float(pos.profit + pos.swap),
            "symbol": pos.symbol
        }
    }

def close_all_positions():
    positions = mt5.positions_get()
    if not positions:
        return {"status": "success", "msg": "No positions to close"}
    
    results = []
    closed_positions_data = []
    
    for pos in positions:
        result = close_position(pos.ticket)
        results.append(result)
        
        if result.get("status") == "success" and "closed_position" in result:
            closed_positions_data.append(result["closed_position"])
    
    success_count = sum(1 for r in results if r.get("status") == "success")
    
    response = {
        "status": "success",
        "msg": f"Closed {success_count}/{len(positions)} positions",
        "details": results
    }
    
    return response

def modify_position(ticket_id, sl: float = None, tp: float = None, volume: float = None):
    """
    Modify position SL/TP/Volume with broker stop-level protection
    and anti-spam safeguards (EXNESS-safe)
    """
    positions = mt5.positions_get(ticket=ticket_id)
    if not positions:
        return {"status": "error", "msg": "Position not found"}

    pos = positions[0]
    actual_symbol = discover_symbol_variation(pos.symbol)

    symbol_info = mt5.symbol_info(actual_symbol)
    if not symbol_info:
        return {"status": "error", "msg": "Symbol info not found"}

    tick = mt5.symbol_info_tick(actual_symbol)
    if not tick:
        return {"status": "error", "msg": "Tick data unavailable"}

    digits = symbol_info.digits
    point = symbol_info.point
    stop_level_points = symbol_info.trade_stops_level
    stop_level_price = stop_level_points * point

    # Handle volume modification (partial close)
    if volume is not None:
        if volume <= 0 or volume > float(pos.volume):
            return {"status": "error", "msg": "Invalid volume"}
        
        # Partial close
        is_buy = pos.type == mt5.POSITION_TYPE_BUY
        price = float(tick.bid) if is_buy else float(tick.ask)
        order_type = mt5.ORDER_TYPE_SELL if is_buy else mt5.ORDER_TYPE_BUY
        
        request = {
            "action": mt5.TRADE_ACTION_DEAL,
            "symbol": actual_symbol,
            "volume": float(volume),
            "type": order_type,
            "position": ticket_id,
            "price": price,
            "deviation": 50,
            "magic": 234000,
            "comment": f"Partial close {volume}",
            "type_time": mt5.ORDER_TIME_GTC,
        }
        
        result, mode_used, error = try_order_with_filling_modes(request, actual_symbol, is_market_order=True)
        
        if not result or result.retcode != mt5.TRADE_RETCODE_DONE:
            return {
                "status": "error",
                "msg": f"Partial close failed: {getattr(result, 'comment', 'Unknown error') if result else 'No result'}",
                "filling_mode_tried": mode_used
            }
        
        logger.info(f"Partial close of {volume} lots completed")
        
        # Record partial close
        partial_close_data = {
            "time": datetime.now(),
            "volume": volume,
            "price": price,
            "remaining_volume": float(pos.volume) - volume
        }
        
        return {
            "status": "success",
            "msg": f"Partial close successful",
            "remaining_volume": float(pos.volume) - volume,
            "partial_close_data": partial_close_data
        }

    # SL/TP modification
    # Keep existing values if not provided
    new_sl = float(sl) if sl is not None else float(pos.sl)
    new_tp = float(tp) if tp is not None else float(pos.tp)

    # Anti-spam: minimum SL delta
    MIN_SL_MOVE = 0.20  # XAUUSD ≈ $0.20 (safe)
    if new_sl > 0 and pos.sl > 0:
        if abs(new_sl - pos.sl) < MIN_SL_MOVE:
            return {"status": "skipped", "msg": "SL delta too small"}

    # BUY POSITION RULES
    if pos.type == mt5.POSITION_TYPE_BUY:
        price = tick.bid

        # SL must go UP only
        if new_sl <= pos.sl:
            return {"status": "skipped", "msg": "BUY SL not improving"}

        # SL must be below price - stop level
        max_sl = price - stop_level_price
        if new_sl >= max_sl:
            return {"status": "error", "msg": "Invalid BUY SL (too close)"}

    # SELL POSITION RULES
    elif pos.type == mt5.POSITION_TYPE_SELL:
        price = tick.ask

        # SL must go DOWN only
        if pos.sl > 0 and new_sl >= pos.sl:
            return {"status": "skipped", "msg": "SELL SL not improving"}

        # SL must be above price + stop level
        min_sl = price + stop_level_price
        if new_sl <= min_sl:
            return {"status": "error", "msg": "Invalid SELL SL (too close)"}

    # Final rounding
    new_sl = round(new_sl, digits) if new_sl > 0 else 0.0
    new_tp = round(new_tp, digits) if new_tp > 0 else 0.0

    request = {
        "action": mt5.TRADE_ACTION_SLTP,
        "position": ticket_id,
        "symbol": actual_symbol,
        "sl": new_sl,
        "tp": new_tp,
        "magic": 234000,
        "comment": "Trailing SL via API"
    }

    result = mt5.order_send(request)

    if result.retcode != mt5.TRADE_RETCODE_DONE:
        return {
            "status": "error",
            "msg": "Modify failed",
            "retcode": result.retcode,
            "comment": result.comment
        }

    logger.info(f"Position modified: SL={new_sl}, TP={new_tp}")

    return {
        "status": "success",
        "sl": new_sl,
        "tp": new_tp
    }

def set_breakeven(ticket_id):
    positions = mt5.positions_get(ticket=ticket_id)
    if not positions:
        return {"status": "error", "msg": "Position not found"}
    
    pos = positions[0]
    current_price = float(pos.price_current)
    
    # Set SL to entry price (breakeven)
    return modify_position(ticket_id, sl=float(pos.price_open))

# ======================
# ALERT MANAGEMENT
# ======================
def add_alert(ws: WebSocketServerProtocol, symbol: str, price: float, condition: str):
    if ws not in alerts:
        alerts[ws] = []
    
    alert = Alert(symbol, price, condition)
    alerts[ws].append(alert)
    return alert

def remove_alert(ws: WebSocketServerProtocol, alert_index: int):
    if ws in alerts and 0 <= alert_index < len(alerts[ws]):
        return alerts[ws].pop(alert_index)
    return None

def check_alerts(symbol: str, price: float):
    for ws, ws_alerts in alerts.items():
        for alert in ws_alerts:
            if alert.symbol == symbol and alert.active and not alert.triggered:
                if (alert.condition == 'above' and price >= alert.price) or \
                   (alert.condition == 'below' and price <= alert.price):
                    alert.triggered = True
                    
                    # Send alert notification
                    asyncio.create_task(send_alert_notification(ws, alert))

async def send_alert_notification(ws: WebSocketServerProtocol, alert: Alert):
    try:
        await ws.send(json.dumps({
            "type": "alert_triggered",
            "symbol": alert.symbol,
            "price": alert.price,
            "condition": alert.condition,
            "timestamp": time.time()
        }))
    except Exception as e:
        logger.error(f"Failed to send alert: {e}")

# ======================
# MARKET STATUS UPDATES
# ======================
async def update_market_status(symbol: str, prices: List[float]):
    now = time.time()
    
    # Update every 30 seconds
    if symbol not in market_status:
        market_status[symbol] = MarketStatus()
    
    status = market_status[symbol]
    
    if now - status.last_update < 30:
        return
    
    # Analyze market
    if len(prices) > 50:
        status.trend = analyze_trend(prices[-100:])  # Last 100 prices
        status.volatility = analyze_volatility(prices[-100:])
    
    # Determine trading session
    utc_now = datetime.fromtimestamp(now, tz=timezone.utc)
    status.session = get_session(utc_now)
    status.last_update = now
    
    # Broadcast status update
    await broadcast({
        "type": "market_status",
        "symbol": symbol,
        "trend": status.trend,
        "volatility": status.volatility,
        "session": status.session
    })

# ======================
# BROADCAST FUNCTIONS
# ======================
def safe_json_serialize(obj):
    """Safely serialize objects to JSON, handling special float values."""
    if isinstance(obj, float):
        if math.isnan(obj):
            return "NaN"
        if math.isinf(obj):
            return "Infinity" if obj > 0 else "-Infinity"
    return obj

async def broadcast(payload: dict):
    """Broadcast message to all clients with safe JSON serialization."""
    try:
        # Use the safe serializer
        msg = json.dumps(payload, default=safe_json_serialize)
    except Exception as e:
        logger.error(f"Serialization failed: {e}")
        # Fallback to minimal safe payload
        msg = json.dumps({
            "type": "error",
            "msg": "Data serialization error",
            "timestamp": time.time()
        })
    
    dead = []
    for ws in list(clients):
        try:
            await ws.send(msg)
        except:
            dead.append(ws)
    
    # Clean up dead connections
    for ws in dead:
        clients.discard(ws)
        client_symbol.pop(ws, None)
        alerts.pop(ws, None)

# ======================
# WS HANDLER
# ======================
async def ws_handler(ws: WebSocketServerProtocol):
    clients.add(ws)
    client_symbol[ws] = DEFAULT_SYMBOL
    alerts[ws] = []
    
    try:
        # Send initial state
        await ws.send(json.dumps({
            "type": "connected",
            "server_time": time.time(),
            "default_symbol": DEFAULT_SYMBOL,
            "version": "2.0.0",
            "features": ["exact_sl_tp_levels", "position_modification", "filling_mode_handling", 
                        "symbol_variations", "performance_tracking", "closed_positions_history", 
                        "partial_closing", "session_wise_analytics"]
        }))
        
        # Send initial data immediately
        try:
            # Send account info
            account_data = get_account_info()
            await ws.send(json.dumps({
                "type": "account_update",
                "data": account_data
            }))
            
            # Send positions
            positions_data = get_positions()
            await ws.send(json.dumps({
                "type": "positions_update",
                "data": positions_data
            }))
            
            # Send initial performance stats
            performance_data = get_performance_summary()
            await ws.send(json.dumps({
                "type": "performance_summary",
                "data": performance_data
            }))
            
            # Send recent closed positions
            closed_positions_data = get_closed_positions(limit=50)
            await ws.send(json.dumps({
                "type": "closed_positions",
                "data": closed_positions_data
            }))
            
        except Exception as e:
            logger.error(f"Error sending initial data: {e}")
            logger.error(traceback.format_exc())
        
        # Handle incoming messages
        async for raw in ws:
            try:
                data = json.loads(raw)
                msg_type = data.get("type")
                
                if msg_type == "subscribe":
                    symbol = data.get("symbol", DEFAULT_SYMBOL).upper()
                    pulse_ms = int(data.get("pulse_ms", 5000))
                    
                    # Try to discover actual symbol
                    actual_symbol = discover_symbol_variation(symbol)
                    
                    if mt5.symbol_select(actual_symbol, True):
                        client_symbol[ws] = actual_symbol
                        bars = await asyncio.to_thread(load_tick_history, actual_symbol, pulse_ms)
                        
                        await ws.send(json.dumps({
                            "type": "history",
                            "symbol": actual_symbol,
                            "original_symbol": symbol,
                            "bars": bars,
                            "pulse_ms": pulse_ms
                        }))
                    else:
                        await ws.send(json.dumps({
                            "type": "error",
                            "msg": f"Symbol {symbol} not available (tried: {actual_symbol})"
                        }))
                
                # Trading operations
                elif msg_type == "order_send":
                    # Apply rate limiting
                    if not await rate_limit(ws, "order_send"):
                        await ws.send(json.dumps({
                            "type": "order_result",
                            "status": "error",
                            "msg": "Rate limit exceeded. Please wait before sending another order."
                        }))
                        continue
                    
                    # Use semaphore to limit concurrent requests
                    async with request_semaphore:
                        # Validate required fields
                        required_fields = ['symbol', 'action', 'volume']
                        missing = [f for f in required_fields if f not in data]
                        if missing:
                            error_msg = {
                                "type": "order_result",
                                "status": "error",
                                "msg": f"Missing fields: {missing}"
                            }
                            await ws.send(json.dumps(error_msg))
                            continue
                        
                        result = await asyncio.to_thread(execute_order, data)
                        
                        response = {
                            "type": "order_result",
                            **result,
                            "timestamp": time.time(),
                            "request_id": data.get('request_id', '')
                        }
                        
                        await ws.send(json.dumps(response))
                
                elif msg_type == "order_close":
                    # Apply rate limiting
                    if not await rate_limit(ws, "order_close"):
                        await ws.send(json.dumps({
                            "type": "close_result",
                            "status": "error",
                            "msg": "Rate limit exceeded. Please wait before closing another position."
                        }))
                        continue
                    
                    if 'id' not in data:
                        await ws.send(json.dumps({
                            "type": "close_result",
                            "status": "error",
                            "msg": "Missing position ID"
                        }))
                        continue
                    
                    async with request_semaphore:
                        result = await asyncio.to_thread(close_position, int(data['id']))
                        
                        await ws.send(json.dumps({
                            "type": "close_result",
                            **result
                        }))
                
                elif msg_type == "order_modify":
                    # Apply rate limiting
                    if not await rate_limit(ws, "order_modify"):
                        await ws.send(json.dumps({
                            "type": "modify_result",
                            "status": "error",
                            "msg": "Rate limit exceeded. Please wait before modifying another position."
                        }))
                        continue
                    
                    if 'id' not in data:
                        await ws.send(json.dumps({
                            "type": "modify_result",
                            "status": "error",
                            "msg": "Missing position ID"
                        }))
                        continue
                    
                    async with request_semaphore:
                        # Accept exact SL/TP levels and volume for partial close
                        result = await asyncio.to_thread(
                            modify_position,
                            int(data['id']),
                            data.get('sl'),  # Can be None, 0, or exact price
                            data.get('tp'),  # Can be None, 0, or exact price
                            data.get('volume')  # For partial close
                        )
                        
                        await ws.send(json.dumps({
                            "type": "modify_result",
                            **result
                        }))
                
                elif msg_type == "close_all":
                    # Apply rate limiting
                    if not await rate_limit(ws, "close_all"):
                        await ws.send(json.dumps({
                            "type": "close_all_result",
                            "status": "error",
                            "msg": "Rate limit exceeded. Please wait before closing all positions."
                        }))
                        continue
                    
                    async with request_semaphore:
                        result = await asyncio.to_thread(close_all_positions)
                        await ws.send(json.dumps({
                            "type": "close_all_result",
                            **result
                        }))
                
                # Performance and history queries
                elif msg_type == "get_performance":
                    # No rate limiting for read-only operations
                    try:
                        print(f"[SERVER] Received get_performance request")
                        
                        # Get fresh performance data
                        performance_data = get_performance_summary()
                        
                        print(f"[SERVER] Sending performance data: {len(performance_data)} keys")
                        
                        await ws.send(json.dumps({
                            "type": "performance_summary",
                            "data": performance_data,
                            "timestamp": time.time()
                        }))
                        
                    except Exception as e:
                        logger.error(f"Failed to get performance: {e}")
                        logger.error(traceback.format_exc())
                        await ws.send(json.dumps({
                            "type": "error",
                            "msg": f"Failed to get performance: {str(e)}"
                        }))

                elif msg_type == "get_closed_positions":
                    # No rate limiting for read-only operations
                    try:
                        print(f"[SERVER] Received get_closed_positions request")
                        
                        limit = data.get('limit', 50)
                        symbol = data.get('symbol')
                        time_frame = data.get('time_frame')
                        
                        closed_positions_data = get_closed_positions(
                            limit=limit, 
                            symbol=symbol, 
                            time_frame=time_frame
                        )
                        
                        print(f"[SERVER] Sending {len(closed_positions_data)} closed positions")
                        
                        await ws.send(json.dumps({
                            "type": "closed_positions",
                            "data": closed_positions_data,
                            "count": len(closed_positions_data),
                            "timestamp": time.time()
                        }))
                        
                    except Exception as e:
                        logger.error(f"Failed to get closed positions: {e}")
                        logger.error(traceback.format_exc())
                        await ws.send(json.dumps({
                            "type": "error",
                            "msg": f"Failed to get closed positions: {str(e)}"
                        }))

                elif msg_type == "get_trade_history":
                    # No rate limiting for read-only operations
                    try:
                        limit = data.get('limit', 100)
                        positions = get_closed_positions(limit=limit)
                        
                        await ws.send(json.dumps({
                            "type": "trade_history",
                            "data": positions,
                            "count": len(positions),
                            "timestamp": time.time()
                        }))
                    except Exception as e:
                        logger.error(f"Failed to get trade history: {e}")
                        logger.error(traceback.format_exc())
                        await ws.send(json.dumps({
                            "type": "error",
                            "msg": f"Failed to get trade history: {str(e)}"
                        }))

                # Alert management
                elif msg_type == "add_alert":
                    alert = add_alert(
                        ws,
                        data['symbol'],
                        float(data['price']),
                        data['condition']
                    )
                    await ws.send(json.dumps({
                        "type": "alert_added",
                        "alert": {
                            "symbol": alert.symbol,
                            "price": alert.price,
                            "condition": alert.condition,
                            "active": alert.active
                        }
                    }))
                
                elif msg_type == "remove_alert":
                    removed = remove_alert(ws, int(data['index']))
                    await ws.send(json.dumps({
                        "type": "alert_removed",
                        "index": data['index'],
                        "success": removed is not None
                    }))

                elif msg_type == "get_alerts":
                    ws_alerts = alerts.get(ws, [])
                    await ws.send(json.dumps({
                        "type": "alerts_list",
                        "alerts": [{
                            "symbol": a.symbol,
                            "price": a.price,
                            "condition": a.condition,
                            "active": a.active,
                            "triggered": a.triggered
                        } for a in ws_alerts]
                    }))
                
                elif msg_type == "ping":
                    await ws.send(json.dumps({
                        "type": "pong",
                        "timestamp": time.time()
                    }))
                
                elif msg_type == "get_symbol_info":
                    symbol = data.get('symbol', DEFAULT_SYMBOL)
                    actual_symbol = discover_symbol_variation(symbol)
                    symbol_info = mt5.symbol_info(actual_symbol)
                    
                    if symbol_info:
                        symbol_data = {
                            "type": "symbol_info",
                            "symbol": actual_symbol,
                            "original_symbol": symbol,
                            "digits": symbol_info.digits,
                            "point": float(symbol_info.point),
                            "spread": float(symbol_info.spread),
                            "filling_mode": getattr(symbol_info, "filling_mode", None),
                            "broker_type": get_broker_type()
                        }
                        
                        await ws.send(json.dumps(symbol_data))
                    else:
                        await ws.send(json.dumps({
                            "type": "error",
                            "msg": f"Symbol {symbol} info not available (tried: {actual_symbol})"
                        }))
                
                elif msg_type == "trailing_stop_update":
                    try:
                        # Apply rate limiting
                        if not await rate_limit(ws, "trailing_stop_update"):
                            await ws.send(json.dumps({
                                "type": "trailing_stop_result",
                                "status": "error",
                                "msg": "Rate limit exceeded for trailing stop updates."
                            }))
                            continue
                        
                        ticket_id = int(data.get("position_id"))
                        new_sl = float(data.get("new_sl"))

                        async with request_semaphore:
                            result = await asyncio.to_thread(modify_position, ticket_id, sl=new_sl)

                            await ws.send(json.dumps({
                                "type": "trailing_stop_result",
                                "position_id": ticket_id,
                                "status": result.get("status"),
                                "new_sl": result.get("sl"),
                                "msg": result.get("msg", "")
                            }))
                    except Exception as e:
                        await ws.send(json.dumps({
                            "type": "trailing_stop_result",
                            "status": "error",
                            "msg": str(e)
                        }))

                elif msg_type == "reset_performance_stats":
                    # Clear performance history (admin function)
                    with closed_positions_lock:
                        closed_positions.clear()
                    
                    save_closed_positions()
                    update_performance_stats()
                    
                    await ws.send(json.dumps({
                        "type": "performance_reset",
                        "status": "success",
                        "msg": "Performance stats reset"
                    }))
                
                else:
                    await ws.send(json.dumps({
                        "type": "error",
                        "msg": f"Unknown message type: {msg_type}"
                    }))
                
            except json.JSONDecodeError as e:
                await ws.send(json.dumps({
                    "type": "error",
                    "msg": f"Invalid JSON: {str(e)}",
                    "raw": raw[:100]
                }))
            except Exception as e:
                logger.error(f"Handler error: {e}")
                logger.error(traceback.format_exc())
                await ws.send(json.dumps({
                    "type": "error",
                    "msg": f"Handler error: {str(e)}"
                }))
    
    except websockets.exceptions.ConnectionClosed:
        logger.info("Client disconnected")
    except Exception as e:
        logger.error(f"WS handler fatal error: {e}")
        logger.error(traceback.format_exc())
    finally:
        clients.discard(ws)
        client_symbol.pop(ws, None)
        alerts.pop(ws, None)
        last_request_time.pop(ws, None)

# ======================
# MAIN LOOP
# ======================
@dataclass(frozen=True)
class TickKey:
    t: int
    bid: float
    ask: float
    last: float
    vol: float

async def main_loop():
    last_tick_seen: Dict[str, Optional[TickKey]] = {}
    
    # Cache for change detection
    last_account_hash = None
    last_positions_hash = None
    
    # Price history for market analysis
    price_history: Dict[str, List[float]] = {}
    
    # Performance update counter
    performance_update_counter = 0
    last_broadcast_time = 0
    
    while True:
        try:
            current_time = time.time()
            
            # 1. Handle ticks for active symbols
            active_symbols = set(client_symbol.values())
            
            for symbol in active_symbols:
                tick = mt5.symbol_info_tick(symbol)
                if tick is None:
                    continue
                
                t_ms = tick_time_ms(tick)
                bid = float(tick.bid)
                ask = float(tick.ask)
                last = float(getattr(tick, "last", 0.0) or 0.0)
                vol = float(getattr(tick, "volume", 0.0) or 0.0)
                
                key = TickKey(t=t_ms, bid=bid, ask=ask, last=last, vol=vol)
                
                if last_tick_seen.get(symbol) != key:
                    last_tick_seen[symbol] = key
                    
                    # Update price history for analysis
                    if symbol not in price_history:
                        price_history[symbol] = []
                    
                    mid_price = (bid + ask) / 2
                    price_history[symbol].append(mid_price)
                    
                    # Keep last 1000 prices
                    if len(price_history[symbol]) > 1000:
                        price_history[symbol] = price_history[symbol][-1000:]
                    
                    # Check alerts for this price
                    check_alerts(symbol, mid_price)
                    
                    # Send tick to clients
                    await broadcast({
                        "type": "tick",
                        "symbol": symbol,
                        "t": key.t,
                        "bid": key.bid,
                        "ask": key.ask,
                        "last": key.last,
                        "volume": key.vol,
                        "spread": calculate_spread(bid, ask, get_symbol_digits(symbol))
                    })
                    
                    # Update market status periodically
                    if symbol in price_history and len(price_history[symbol]) > 50:
                        await update_market_status(symbol, price_history[symbol])
            
            # 2. Handle trading data updates (throttled to once per second)
            if current_time - last_broadcast_time >= 1.0:  # Update every second
                # Account info
                acct = get_account_info()
                acct_hash = hashlib.md5(json.dumps(acct, sort_keys=True).encode()).hexdigest()
                if acct_hash != last_account_hash:
                    await broadcast({"type": "account_update", "data": acct})
                    last_account_hash = acct_hash
                
                # Positions
                positions = get_positions()
                pos_hash = hashlib.md5(json.dumps(positions, sort_keys=True).encode()).hexdigest()
                if pos_hash != last_positions_hash:
                    await broadcast({"type": "positions_update", "data": positions})
                    last_positions_hash = pos_hash
                
                last_broadcast_time = current_time
            
            # 3. Update performance stats periodically (every 60 seconds)
            performance_update_counter += 1
            if performance_update_counter >= 60:  # Update every 60 iterations
                update_performance_stats()
                
                # Broadcast performance update to all clients (less frequent)
                await broadcast({
                    "type": "performance_update",
                    "data": get_performance_summary()
                })
                
                performance_update_counter = 0
            
            await asyncio.sleep(POLL_SLEEP)
            
        except Exception as e:
            logger.error(f"Main loop error: {e}")
            logger.error(traceback.format_exc())
            await asyncio.sleep(1)

# ======================
# MAIN ENTRY POINT
# ======================
def main():
    # Load saved data
    load_closed_positions()
    load_performance_history()
    
    # Initialize MT5
    if not mt5.initialize():
        logger.error(f"MT5 initialization failed: {mt5.last_error()}")
        return
    
    try:
        account = mt5.account_info()
        terminal = mt5.terminal_info()
        broker_type = get_broker_type()
        
        print(f"\n{'='*60}")
        print(f"MT5 Connected: {terminal.name}")
        print(f"Account: {account.login} ({account.company})")
        print(f"Broker Type: {broker_type}")
        print(f"Balance: ${account.balance:.2f}")
        print(f"Server: ws://{WS_HOST}:{WS_PORT}")
        print(f"Default Symbol: {DEFAULT_SYMBOL}")
        print(f"Features: Performance tracking, Closed positions history, Session analytics")
        print(f"Loaded: {len(closed_positions)} closed positions")
        print(f"Rate limiting: {REQUEST_COOLDOWN_SEC}s cooldown, {MAX_CONCURRENT_REQUESTS} max concurrent")
        
        print(f"\n{'='*60}")
        print("DEBUG: Initial Performance Data")
        print(f"Closed positions loaded: {len(closed_positions)}")
        print(f"Performance stats hourly: {performance_stats.hourly}")
        print(f"Performance stats daily: {performance_stats.daily}")
        print(f"Performance stats overall calculated: {get_performance_summary()['overall']}")
        print(f"{'='*60}\n")
        
        # Start server
        start_server = websockets.serve(ws_handler, WS_HOST, WS_PORT)
        
        # Run both server and main loop
        loop = asyncio.get_event_loop()
        loop.run_until_complete(asyncio.gather(
            start_server,
            main_loop()
        ))
        
    except KeyboardInterrupt:
        print("\nShutting down...")
        
        # Save data before shutdown
        print("Saving data...")
        save_closed_positions()
        save_performance_history()
        
    except Exception as e:
        logger.error(f"Fatal error: {e}")
        logger.error(traceback.format_exc())
    finally:
        mt5.shutdown()
        print("MT5 disconnected")

if __name__ == "__main__":
    main()