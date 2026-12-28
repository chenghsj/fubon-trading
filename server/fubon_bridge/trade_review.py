"""Read-only daily trade snapshot aggregator, deterministic analytics, and AI trade review service."""
from __future__ import annotations

import asyncio
from collections import defaultdict, deque
from copy import deepcopy
from datetime import date as Date, datetime, timedelta
import json
import math
import re
import threading
import time
from typing import Annotated, Any, Callable, Literal, NamedTuple
import uuid

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .account_rate import ACCOUNT_READS, ACCOUNT_WINDOW_SECONDS
from .history_cache import cached_read
from .chart_analysis import (
    AiProvider,
    ChartAnalysisError,
    ChartAnalyzer,
    FENCED_JSON_RE,
    _sanitize_error_text,
    validate_model_name,
)
from .costs import INDEX_FUTURES, futures_tax
from .feature_errors import FeatureUnavailable
from .mapping import TAIPEI, field, now, stamp
from .native_models import NativeAccount
from .native_panels import native_json
from .portfolio_data import PortfolioData, trading_date


_SNAPSHOT_CACHE_TTL = 60.0
# 富邦股票委託／成交歷史單次查詢的日期跨度上限
_STOCK_HISTORY_SPAN_DAYS = 30
_MAX_PROMPT_ROUND_TRIPS = 60
_MAX_PROMPT_FILLS = 80
_MAX_PROMPT_ORDERS = 40
_EMPTY_DATA_MARKERS = (
    "查無資料",
    "無此資料",
    "無資料",
    "無符合",
    "查無紀錄",
    "無成交",
    "無部位",
    "無庫存",
)

KNOWN_FUT_MULTIPLIERS: dict[str, int] = {
    "TXF": 200,
    "MXF": 50,
    "TMF": 10,
    "TXO": 50,
    "EXF": 4000,
    "FXF": 4000,
    "ZEF": 100,
    "XIF": 100,
}

FUBON_PREFIX_ALIASES: dict[str, str] = {
    "FITX": "TXF",
    "FIMTX": "MXF",
    "FITMF": "TMF",
    "FITE": "EXF",
    "FITF": "FXF",
}

REVIEW_FOCUS_GUIDES: dict[str, tuple[str, str]] = {
    "comprehensive": (
        "綜合交易檢討",
        "全面檢視今日交易表現、勝率與賺賠比、進出場品質、加減碼／停損執行、手續費與交易稅耗損及操作紀律。",
    ),
    "discipline": (
        "紀律、情緒與過度交易檢視",
        "重點診斷是否存在報復性下單、連續虧損後加碼、頻繁撤單／追單、盤中過度交易或違背計畫的衝動操作。",
    ),
    "entry_exit": (
        "進出場時機與持倉品質",
        "結合當日 5 分 K 走勢與成交後 15／30 分鐘價格變化，評估是否追高殺低、進場過早或抱單過短／凹單過久。",
    ),
    "risk_cost": (
        "風險控制與交易成本檢視",
        "重點檢視單筆最大虧損、風報比、隔夜留倉風險、總手續費與交易稅佔比，以及資金／保證金使用效率。",
    ),
}


class TradeReviewError(Exception):
    """Domain error mapped directly to an HTTP status and sanitized detail."""

    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


class DailyTradeSummaryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    date: Date | None = None
    # 檢討一段日期時的起日（含）；不帶就是只看 date 那一天。date 是迄日
    start_date: Date | None = None
    source: Literal["broker", "paper"] = "broker"
    account: NativeAccount | None = None
    include_market_context: bool = True
    refresh: bool = False
    # 期貨費稅估算設定：每口來回手續費（元）與單邊期交稅率（%）；不帶時沿用平倉紀錄加總
    # 微台與股期可各自指定手續費，未指定或其他商品用 fee_per_lot
    fee_per_lot: float | None = Field(default=None, ge=0, le=100_000)
    fee_micro_per_lot: float | None = Field(default=None, ge=0, le=100_000)
    fee_stock_per_lot: float | None = Field(default=None, ge=0, le=100_000)
    # 臺指、小台可各自指定（鍵為 TXF／MXF／TMF），優先於上面三類
    fee_index_per_lot: dict[Literal["TXF", "MXF", "TMF"], Annotated[float, Field(ge=0, le=100_000)]] | None = None
    tax_rate_pct: float | None = Field(default=None, ge=0, le=1)


class TradeReviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    date: Date | None = None
    # 檢討一段日期時的起日（含）；不帶就是只看 date 那一天。date 是迄日
    start_date: Date | None = None
    source: Literal["broker", "paper"] = "broker"
    account: NativeAccount | None = None
    include_market_context: bool = True
    focus: Literal["comprehensive", "discipline", "entry_exit", "risk_cost"] = "comprehensive"
    user_notes: str = Field(default="", max_length=1000)
    provider: AiProvider = "auto"
    model: str = Field(default="", max_length=80)
    effort: Literal["low", "medium", "high", "xhigh"] = "low"
    save: bool = True
    # 期貨費稅估算設定：每口來回手續費（元）與單邊期交稅率（%）；不帶時沿用平倉紀錄加總
    # 微台與股期可各自指定手續費，未指定或其他商品用 fee_per_lot
    fee_per_lot: float | None = Field(default=None, ge=0, le=100_000)
    fee_micro_per_lot: float | None = Field(default=None, ge=0, le=100_000)
    fee_stock_per_lot: float | None = Field(default=None, ge=0, le=100_000)
    # 臺指、小台可各自指定（鍵為 TXF／MXF／TMF），優先於上面三類
    fee_index_per_lot: dict[Literal["TXF", "MXF", "TMF"], Annotated[float, Field(ge=0, le=100_000)]] | None = None
    tax_rate_pct: float | None = Field(default=None, ge=0, le=1)

    @field_validator("model")
    @classmethod
    def _validate_model(cls, value: str) -> str:
        return validate_model_name(value)


# 一次最多檢討幾天（含起訖）
MAX_REVIEW_RANGE_DAYS = 31


def _range_days(start: Date, end: Date) -> list[Date]:
    return [start + timedelta(days=i) for i in range((end - start).days + 1)]


# 一筆檢討最多追問幾輪；組提示時只帶最近幾輪問答，避免提示無限變長
MAX_FOLLOW_UPS = 20
_FOLLOW_UP_HISTORY_ROUNDS = 6
_FOLLOW_UP_ANSWER_PROMPT_CHARS = 2000


class TradeReviewFollowUpRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    question: str = Field(min_length=1, max_length=1000)
    provider: AiProvider = "auto"
    model: str = Field(default="", max_length=80)
    effort: Literal["low", "medium", "high", "xhigh"] = "low"

    @field_validator("question")
    @classmethod
    def _strip_question(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("問題不可為空白")
        return stripped

    @field_validator("model")
    @classmethod
    def _validate_model(cls, value: str) -> str:
        return validate_model_name(value)


def _safe_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, str):
        cleaned = value.strip().replace(",", "")
        if not cleaned:
            return None
        try:
            num = float(cleaned)
        except ValueError:
            return None
        return num if math.isfinite(num) else None
    return None


def _safe_int(value: Any) -> int | None:
    num = _safe_float(value)
    if num is None or not num.is_integer():
        return None
    return int(num)


def _active_taifex_trading_date(at: datetime) -> Date:
    """Return the active TAIFEX accounting trading date for timestamp `at` (night >= 15:00 maps to next weekday)."""
    d = at.date()
    if at.hour >= 15:
        d = d + timedelta(days=1)
    while d.weekday() >= 5:
        d = d + timedelta(days=1)
    return d


def _actual_futopt_fill_date(rec_date: Date | None, session: str, time_str: str) -> Date | None:
    """Convert Fubon night-session post-midnight dates (`00:00–05:00` stamped as `D`) to actual Taipei calendar date `D + 1`."""
    if rec_date is None or session != "afterhours" or rec_date.weekday() >= 5:
        return rec_date
    hour = _safe_int(str(time_str or "")[:2])
    if hour is not None and hour < 13:
        return rec_date + timedelta(days=1)
    return rec_date


def _futopt_fill_history_notice(start: Date, today: Date) -> str:
    """Fubon documents futopt `filled_history` as covering only the last two days."""
    if (today - start).days <= 1:
        return ""
    return "富邦文件標示期權成交明細僅可查最近兩日；較早日期券商可能不回傳，查無資料不代表沒有成交。"


def _parse_date_opt(value: Any) -> Date | None:
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    try:
        return trading_date(text[:10] if len(text) >= 10 else text)
    except ValueError:
        try:
            return trading_date(text)
        except ValueError:
            return None


def _extract_hms(value: Any) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    match = re.search(r"(\d{2}:\d{2}:\d{2}(?:\.\d+)?)", text)
    if match:
        return match.group(1)
    return text[:16]


def _fmt_num(value: float | None, decimals: int = 2) -> str:
    if value is None or not math.isfinite(value):
        return "—"
    if abs(value) >= 1000 and decimals == 0:
        return f"{round(value):,}"
    if float(value).is_integer() and decimals <= 2:
        return f"{int(value):,}"
    return f"{value:,.{decimals}f}".rstrip("0").rstrip(".")


def _fmt_signed(value: float | None, decimals: int = 0) -> str:
    if value is None or not math.isfinite(value):
        return "—"
    prefix = "+" if value > 0 else ""
    return f"{prefix}{_fmt_num(value, decimals)}"


def _is_empty_message(msg: str) -> bool:
    lowered = msg.lower()
    return any(marker in msg for marker in _EMPTY_DATA_MARKERS) or "no data" in lowered


def _map_order_status(status_code: Any, filled: float) -> str:
    code = _safe_int(status_code)
    if code is None:
        return str(status_code or "Unknown")
    active = "PartFilled" if filled > 0 else "Submitted"
    return {
        0: "PreSubmitted",
        4: "PendingSubmit",
        8: "PendingSubmit",
        9: "PendingSubmit",
        10: active,
        19: active,
        29: active,
        39: active,
        30: "Cancelled",
        40: "Cancelled",
        50: "Filled",
        90: "Failed",
    }.get(code, "PendingSubmit")


def _price_type_label(raw: str) -> str:
    return {"Limit": "LMT", "Market": "MKT", "RangeMarket": "MKP"}.get(raw, raw or "LMT")


def _octype_label(raw: str) -> str:
    return {"Close": "Cover", "FdayTrade": "DayTrade", "New": "New", "Auto": "Auto"}.get(raw, raw or "Auto")


def _load_future_products(broker: Any) -> dict[str, Any]:
    """Load cached TAIFEX future product specifications without failing queries on market REST errors."""
    loader = getattr(broker, "_future_products", None)
    lock = getattr(broker, "lock", None)
    result: dict[str, Any] = {}
    try:
        if callable(loader):
            if lock is not None:
                with lock:
                    rows = loader()
            else:
                rows = loader()
            if isinstance(rows, dict):
                result = dict(rows)
        else:
            catalog = getattr(broker, "future_product_catalog", None)
            if isinstance(catalog, dict):
                result = dict(catalog)
    except Exception:
        catalog = getattr(broker, "future_product_catalog", None)
        result = dict(catalog) if isinstance(catalog, dict) else {}

    cfg = getattr(broker, "config", None)
    if (
        getattr(cfg, "mode", "demo") != "demo"
        and getattr(cfg, "session", "auto") == "afterhours"
        and callable(getattr(broker, "_client", None))
    ):
        try:
            def _fetch_regular() -> list[dict[str, Any]]:
                client = broker._client("FUT")
                resp = client.intraday.products(type="FUTURE", exchange="TAIFEX", session="REGULAR")
                data = resp.get("data", []) if isinstance(resp, dict) else []
                return data if isinstance(data, list) else []

            if lock is not None:
                with lock:
                    reg_rows = _fetch_regular()
            else:
                reg_rows = _fetch_regular()
            for item in reg_rows:
                if isinstance(item, dict) and item.get("symbol"):
                    result.setdefault(item["symbol"], item)
        except Exception:
            pass
    return result


def _candidate_fut_roots(code: str) -> list[str]:
    upper = code.strip().upper()
    if not upper:
        return []
    candidates: list[str] = []

    def _add_with_fi_aliases(val: str | None) -> None:
        if not val:
            return
        if val not in candidates:
            candidates.append(val)
        alias = FUBON_PREFIX_ALIASES.get(val)
        if alias and alias not in candidates:
            candidates.append(alias)
        if val.startswith("FI") and len(val) > 3:
            stripped = val[2:]
            if stripped not in candidates:
                candidates.append(stripped)

    # Monthly/year code such as TXFL6, QEFL6, CDFL6, FIQEFL6
    if re.fullmatch(r"[A-Z0-9]{2,8}[A-L]\d", upper):
        _add_with_fi_aliases(upper[:-2])

    # Fallback concat from raw symbol+YYYYMM such as FIQEF202612 or TXF202612
    ym = re.match(r"^([A-Z0-9]+?)\d{6}$", upper)
    if ym:
        _add_with_fi_aliases(ym.group(1))

    root = re.match(r"([A-Z0-9]{2,4}?)(?:[A-L]\d|\d+[WF]|$)", upper)
    if root:
        _add_with_fi_aliases(root.group(1))
    _add_with_fi_aliases(upper)
    if len(upper) >= 3 and upper[:3] not in candidates:
        candidates.append(upper[:3])
    return candidates


def _infer_multiplier(
    code: str,
    security_type: str,
    catalog: dict[str, Any],
    future_products: dict[str, Any] | None = None,
) -> float | None:
    if security_type == "STK":
        return 1.0
    cached = catalog.get(code, {}).get("multiplier")
    mult = _safe_float(cached)
    if mult and mult > 0:
        return mult
    roots = _candidate_fut_roots(code)
    if future_products:
        for root in roots:
            prod = future_products.get(root)
            if isinstance(prod, dict):
                csize = _safe_float(prod.get("contractSize"))
                if csize and csize > 0:
                    return csize
    for root in roots:
        if root in KNOWN_FUT_MULTIPLIERS:
            return float(KNOWN_FUT_MULTIPLIERS[root])
    return None


def _index_futures_product(code: str) -> str | None:
    """TXF/MXF/TMF root of a futures code, for per-product fee settings."""
    return next((root for root in _candidate_fut_roots(code) if root in INDEX_FUTURES), None)


def _futures_fee_class(
    code: str, catalog: dict[str, Any], future_products: dict[str, Any] | None
) -> Literal["micro", "stock", "other"]:
    roots = _candidate_fut_roots(code)
    if "TMF" in roots:
        return "micro"
    kind = catalog.get(code, {}).get("underlying_kind")
    for root in roots:
        product = (future_products or {}).get(root)
        if isinstance(product, dict) and product.get("contractType"):
            kind = product["contractType"]
            break
    return "stock" if kind == "S" else "other"


def _session_bucket(fill: dict[str, Any]) -> int:
    """Order fills within a calendar date: afterhours early morning <13:00 (0) -> regular (1) -> afterhours evening >=13:00 (2)."""
    time_str = str(fill.get("time") or "")
    session = str(fill.get("session") or "regular")
    if session == "afterhours":
        hour = _safe_int(time_str[:2])
        return 2 if (hour is not None and hour >= 13) else 0
    return 1


def _session_sort_key(fill: dict[str, Any]) -> tuple[int, str, str]:
    ts = _safe_float(fill.get("ts"))
    if ts is not None:
        dt = stamp(ts * 1_000_000)
        return (0, dt.isoformat(), str(fill.get("id", "")))
    return (_session_bucket(fill), str(fill.get("time") or ""), str(fill.get("id", "")))


def _multi_day_sort_key(fill: dict[str, Any]) -> tuple[str, int, str, str]:
    ts = _safe_float(fill.get("ts"))
    if ts is not None:
        dt = stamp(ts * 1_000_000)
        return (dt.date().isoformat(), 0, dt.isoformat(), str(fill.get("id", "")))
    return (
        str(fill.get("date") or ""),
        _session_bucket(fill),
        str(fill.get("time") or ""),
        str(fill.get("id", "")),
    )


def _fubon_fill_day(fill: dict[str, Any]) -> str:
    """The date Fubon files a fill under: a night session belongs to the day it opened."""
    value = str(fill.get("date") or "")
    if fill.get("session") == "afterhours" and _session_bucket(fill) == 0:
        try:
            day = Date.fromisoformat(value)
        except ValueError:
            return value
        return (day - timedelta(days=1)).isoformat()
    return value


def _format_fill_at(fill: dict[str, Any]) -> str:
    date_part = str(fill.get("date") or "").strip()
    time_part = str(fill.get("time") or "").strip()
    sec_type = str(fill.get("security_type") or "")
    session = str(fill.get("session") or "")
    if sec_type in {"FUT", "OPT"} or session == "afterhours":
        session_label = "夜盤" if session == "afterhours" else ("日盤" if session == "regular" else "")
    else:
        session_label = ""
    parts = [part for part in (date_part, session_label, time_part) if part]
    return " ".join(parts)


def _futopt_symbol_terms(row: dict[str, Any]) -> tuple[str, str, str, float | None, str]:
    base = str(row.get("symbol") or "").strip()
    expiry = str(row.get("expiry_date") or "").strip()
    strike = _safe_float(row.get("strike_price"))
    side = str(row.get("call_put") or "").strip().lower()
    is_option = row.get("asset_type", row.get("position_kind")) in (2, "2") or bool(side and strike)
    if not is_option:
        return base, expiry, "FUT", None, ""
    return base, expiry, "OPT", strike, {"c": "Call", "call": "Call", "p": "Put", "put": "Put"}.get(side, "")


def _convert_futopt_symbol(broker, terms, call_put_constant: Callable[[str], Any]) -> str:
    base, expiry, security_type, strike, right = terms
    if not base or (security_type == "OPT" and (not expiry or not strike or not right)):
        return ""
    try:
        kwargs = {"strike_price": strike, "call_put": call_put_constant(right)} if right else {}
        with broker.lock:
            converted = broker.sdk.futopt.convert_symbol(base, expiry, **kwargs)
        if isinstance(converted, str) and converted.strip():
            return converted.strip()
    except Exception:
        pass
    if strike is not None:
        return f"{base}:{expiry}:{strike}:{right}"
    return f"{base}{expiry}"


def _virtual_minutes(fill: dict[str, Any]) -> float | None:
    ts = _safe_float(fill.get("ts"))
    if ts is not None:
        return ts / 60.0
    time_str = str(fill.get("time") or "")
    match = re.match(r"^(\d{2}):(\d{2})(?::(\d{2}))?", time_str)
    if not match:
        return None
    hh, mm, ss = int(match.group(1)), int(match.group(2)), int(match.group(3) or 0)
    parsed_date = _parse_date_opt(fill.get("date"))
    if parsed_date is not None:
        return parsed_date.toordinal() * 1440.0 + hh * 60.0 + mm + ss / 60.0
    session = str(fill.get("session") or "regular")
    day_offset = 0
    if session == "afterhours" and hh < 13:
        day_offset = 1
    elif session != "afterhours" and str(fill.get("security_type")) != "STK" and hh < 8:
        day_offset = 1
    return day_offset * 1440.0 + hh * 60.0 + mm + ss / 60.0


def _match_fifo_round_trips(
    fills: list[dict[str, Any]],
    catalog: dict[str, Any],
    *,
    pnl_basis: Literal["paper_exact", "intraday_fifo_estimate"],
    future_products: dict[str, Any] | None = None,
    sort_key: Callable[[dict[str, Any]], Any] = _session_sort_key,
    skip_unmatched_close: bool = False,
    unmatched_closes: list[tuple[dict[str, Any], float]] | None = None,
    same_day_first: bool = False,
) -> tuple[list[dict[str, Any]], int, float, float]:
    """Match opposing fills per (account_key, code) using FIFO.

    With ``same_day_first`` a fill closes the oldest position opened on its own Fubon
    day before any older one, so a stale open from an earlier day cannot shift the pairs.
    """
    queues: dict[tuple[str, str, int], deque[dict[str, Any]]] = defaultdict(deque)
    round_trips: list[dict[str, Any]] = []
    unmatched_close_lots = 0.0

    ordered = sorted(fills, key=sort_key)
    for fill in ordered:
        qty = _safe_float(fill.get("quantity"))
        price = _safe_float(fill.get("price"))
        side = fill.get("side")
        if qty is None or qty <= 0 or price is None or price <= 0 or side not in {"Buy", "Sell"}:
            continue

        key = (str(fill.get("account_key", "")), str(fill.get("code", "")))
        sign = 1 if side == "Buy" else -1
        octype = str(fill.get("octype") or "")
        remaining = qty
        q = queues[(*key, -sign)]

        # TAIFEX nets opposite positions whatever the order says, so a "New" fill
        # still closes what is open on the other side before it opens anything.
        while remaining > 1e-9 and q:
            head_index = 0
            if same_day_first:
                fill_day = _fubon_fill_day(fill)
                head_index = next((i for i, lot in enumerate(q) if _fubon_fill_day(lot["fill"]) == fill_day), 0)
            head = q[head_index]
            matched = min(remaining, head["remaining"])
            direction = "long" if head["sign"] > 0 else "short"
            entry_price = head["price"]
            exit_price = price
            points = (exit_price - entry_price) * (1 if direction == "long" else -1)
            mult = _infer_multiplier(
                str(fill.get("code", "")),
                str(fill.get("security_type", "FUT")),
                catalog,
                future_products=future_products,
            )
            gross = points * matched * mult if mult is not None else None

            entry_min = _virtual_minutes(head["fill"])
            exit_min = _virtual_minutes(fill)
            holding_min = (
                round(exit_min - entry_min, 1)
                if (entry_min is not None and exit_min is not None and exit_min >= entry_min)
                else None
            )

            fee_part: float | None = None
            tax_part: float | None = None
            entry_fee = _safe_float(head["fill"].get("fee"))
            exit_fee = _safe_float(fill.get("fee"))
            if entry_fee is not None and exit_fee is not None and head["orig_qty"] > 0 and qty > 0:
                fee_part = round(entry_fee * (matched / head["orig_qty"]) + exit_fee * (matched / qty), 2)
            entry_tax = _safe_float(head["fill"].get("tax"))
            exit_tax = _safe_float(fill.get("tax"))
            if entry_tax is not None and exit_tax is not None and head["orig_qty"] > 0 and qty > 0:
                tax_part = round(entry_tax * (matched / head["orig_qty"]) + exit_tax * (matched / qty), 2)

            round_trips.append(
                {
                    "account_key": key[0],
                    "anonymized_account": str(fill.get("anonymized_account", "")),
                    "date": str(fill.get("date") or ""),
                    "code": key[1],
                    "security_type": str(fill.get("security_type", "")),
                    "direction": direction,
                    "quantity": int(matched) if float(matched).is_integer() else round(matched, 4),
                    "unit": str(fill.get("unit", "")),
                    "entry_time": str(head["fill"].get("time") or ""),
                    "exit_time": str(fill.get("time") or ""),
                    "entry_at": _format_fill_at(head["fill"]),
                    "exit_at": _format_fill_at(fill),
                    "entry_price": entry_price,
                    "exit_price": exit_price,
                    "multiplier": mult,
                    "fee_class": _futures_fee_class(key[1], catalog, future_products),
                    "fee_product": _index_futures_product(key[1]),
                    "points": round(points, 4),
                    "holding_minutes": holding_min,
                    "estimated_gross_pnl": round(gross, 2) if gross is not None else None,
                    "fee": fee_part,
                    "tax": tax_part,
                    "pnl_basis": pnl_basis,
                    "exit_lookback": bool(fill.get("lookback")),
                    # An Auto fill before the range may have closed an older position.
                    "entry_uncertain": bool(head["fill"].get("lookback")) and head["fill"].get("octype") != "New",
                }
            )
            remaining -= matched
            head["remaining"] -= matched
            if head["remaining"] <= 1e-9:
                del q[head_index]

        if remaining > 1e-9:
            if skip_unmatched_close and octype in {"Close", "Cover"}:
                unmatched_close_lots += remaining
                if unmatched_closes is not None:
                    unmatched_closes.append((fill, remaining))
            else:
                queues[(*key, sign)].append(
                    {
                        "sign": sign,
                        "remaining": remaining,
                        "orig_qty": qty,
                        "price": price,
                        "fill": fill,
                    }
                )

    unmatched_count = sum(len(q) for q in queues.values())
    unmatched_open_lots = sum(float(head["remaining"]) for q in queues.values() for head in q)
    return round_trips, unmatched_count, round(unmatched_close_lots, 4), round(unmatched_open_lots, 4)


def _compute_round_trips(
    fills: list[dict[str, Any]],
    catalog: dict[str, Any],
    *,
    pnl_basis: Literal["paper_exact", "intraday_fifo_estimate"],
    future_products: dict[str, Any] | None = None,
    sort_key: Callable[[dict[str, Any]], Any] = _session_sort_key,
) -> tuple[list[dict[str, Any]], int]:
    """Match opposing intraday fills per (account_key, code) using FIFO.

    Broker fills are matched the same way as the account P&L panel
    (``match_futopt_range_pnl``), so both show the same round trips.
    """
    broker = pnl_basis == "intraday_fifo_estimate"
    round_trips, unmatched_count, _, _ = _match_fifo_round_trips(
        fills,
        catalog,
        pnl_basis=pnl_basis,
        future_products=future_products,
        sort_key=sort_key,
        skip_unmatched_close=broker,
        same_day_first=broker,
    )
    return round_trips, unmatched_count


class _FutoptCost(NamedTuple):
    fee_per_lot: float
    tax_rate_pct: float
    fee_micro_per_lot: float | None = None
    fee_stock_per_lot: float | None = None
    # 排序後的 (商品, 來回費率) tuple：本物件會放進快取鍵，必須可雜湊
    fee_index_per_lot: tuple[tuple[str, float], ...] | None = None

    def fee_for(self, fee_class: str | None, product: str | None = None) -> float:
        by_product = dict(self.fee_index_per_lot or ()).get(product or "")
        if by_product is not None:
            return by_product
        specific = {"micro": self.fee_micro_per_lot, "stock": self.fee_stock_per_lot}.get(fee_class or "")
        return self.fee_per_lot if specific is None else specific


def _futopt_cost(req: Any) -> _FutoptCost | None:
    if req.fee_per_lot is None or req.tax_rate_pct is None:
        return None
    return _FutoptCost(
        req.fee_per_lot, req.tax_rate_pct, req.fee_micro_per_lot, req.fee_stock_per_lot,
        tuple(sorted(index_fees.items())) if (index_fees := getattr(req, "fee_index_per_lot", None)) else None,
    )


def _apply_futopt_cost(
    round_trips: list[dict[str, Any]], cost: _FutoptCost
) -> tuple[float | None, float | None]:
    """Set fee/tax on futures round trips and return the totals.

    The fee is per lot for both sides; tax is charged on each side's contract value and
    rounded per lot. Any segment that cannot be costed (options, unknown multiplier)
    leaves both totals unknown.
    """
    complete = bool(round_trips)
    for rt in round_trips:
        mult = rt.get("multiplier")
        if rt.get("security_type") != "FUT" or mult is None:
            rt["fee"] = rt["tax"] = None
            complete = False
            continue
        tax_rate = cost.tax_rate_pct / 100.0
        per_lot_tax = sum(futures_tax(price, mult, tax_rate) for price in (rt["entry_price"], rt["exit_price"]))
        rt["fee"] = round(cost.fee_for(rt.get("fee_class"), rt.get("fee_product")) * rt["quantity"], 2)
        rt["tax"] = round(per_lot_tax * rt["quantity"], 2)
    if not complete:
        return None, None
    return round(sum(rt["fee"] for rt in round_trips), 2), round(sum(rt["tax"] for rt in round_trips), 2)


def match_futopt_range_pnl(
    fills: list[dict[str, Any]],
    close_records: list[dict[str, Any]],
    catalog: dict[str, Any],
    future_products: dict[str, Any] | None = None,
    unmatched_lookback: list[dict[str, Any]] | None = None,
    cost: _FutoptCost | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Compute multi-day FIFO round-trip P&L and aggregate close-record fees/taxes for futopt.

    Fills marked ``lookback`` precede the requested range: they only build the opening
    position, so round trips and unmatched closes that end on them are not reported.
    A missing fee or tax on any close record leaves that total unknown.
    """
    unmatched_closes: list[tuple[dict[str, Any], float]] = []
    round_trips, _, _, unmatched_open_lots = _match_fifo_round_trips(
        fills,
        catalog,
        pnl_basis="intraday_fifo_estimate",
        future_products=future_products,
        sort_key=_multi_day_sort_key,
        skip_unmatched_close=True,
        unmatched_closes=unmatched_closes,
        same_day_first=True,
    )
    round_trips = [rt for rt in round_trips if not rt["exit_lookback"]]
    if unmatched_lookback is not None:
        unmatched_lookback.extend(fill for fill, _ in unmatched_closes if fill.get("lookback"))
        unmatched_lookback.extend(rt for rt in round_trips if rt["entry_uncertain"])
    unmatched_close_lots = round(sum(lots for fill, lots in unmatched_closes if not fill.get("lookback")), 4)

    gross_values = [rt["estimated_gross_pnl"] for rt in round_trips if rt.get("estimated_gross_pnl") is not None]
    missing_multiplier_count = sum(1 for rt in round_trips if rt.get("estimated_gross_pnl") is None)
    matched_gross_pnl = round(sum(gross_values), 2) if gross_values else None
    win_count = sum(1 for v in gross_values if v > 0)
    loss_count = sum(1 for v in gross_values if v < 0)
    decided = win_count + loss_count
    win_rate_pct = round(win_count / decided * 100.0, 1) if decided > 0 else None

    fees = [_safe_float(r.get("fee")) for r in close_records if _safe_float(r.get("fee")) is not None]
    taxes = [_safe_float(r.get("tax")) for r in close_records if _safe_float(r.get("tax")) is not None]
    total_fee = round(sum(fees), 2) if fees and len(fees) == len(close_records) else None
    total_tax = round(sum(taxes), 2) if taxes and len(taxes) == len(close_records) else None

    if cost is not None:
        total_fee, total_tax = _apply_futopt_cost(round_trips, cost)

    estimated_net_pnl: float | None = None
    if (
        matched_gross_pnl is not None
        and total_fee is not None
        and total_tax is not None
        and (unmatched_close_lots == 0 or cost is not None)
        and missing_multiplier_count == 0
    ):
        estimated_net_pnl = round(matched_gross_pnl - (total_fee or 0.0) - (total_tax or 0.0), 2)

    unmatched_close_val: int | float = (
        int(unmatched_close_lots) if float(unmatched_close_lots).is_integer() else unmatched_close_lots
    )
    unmatched_open_val: int | float = (
        int(unmatched_open_lots) if float(unmatched_open_lots).is_integer() else unmatched_open_lots
    )
    summary = {
        "matched_gross_pnl": matched_gross_pnl,
        "total_fee": total_fee,
        "total_tax": total_tax,
        "estimated_net_pnl": estimated_net_pnl,
        "round_trip_count": len(round_trips),
        "win_rate_pct": win_rate_pct,
        "unmatched_close_lots": unmatched_close_val,
        "unmatched_open_lots": unmatched_open_val,
    }
    rows = [
        {
            "date": rt["date"] or None,
            "code": rt["code"],
            "direction": "做多" if rt["direction"] == "long" else "做空",
            "quantity": rt["quantity"],
            "entry_at": rt["entry_at"] or None,
            "entry_price": rt["entry_price"],
            "exit_at": rt["exit_at"] or None,
            "exit_price": rt["exit_price"],
            "multiplier": rt["multiplier"],
            "estimated_gross_pnl": rt["estimated_gross_pnl"],
            **(_round_trip_cost_columns(rt) if cost is not None else {}),
        }
        for rt in round_trips
    ]
    return summary, rows


def _round_trip_cost_columns(rt: dict[str, Any]) -> dict[str, Any]:
    gross, fee, tax = rt.get("estimated_gross_pnl"), rt.get("fee"), rt.get("tax")
    known = gross is not None and fee is not None and tax is not None
    return {"fee": fee, "tax": tax, "estimated_net_pnl": round(gross - fee - tax, 2) if known else None}


def _build_metrics(
    *,
    source: Literal["broker", "paper"],
    target_date: Date,
    is_today: bool,
    # 檢討多日時為 False：券商權益裡的已實現損益與費稅只有今天一天，不能當成整段期間的數字
    single_day: bool = True,
    orders: list[dict[str, Any]],
    fills: list[dict[str, Any]],
    round_trips: list[dict[str, Any]],
    unmatched_fills_count: int,
    close_records: list[dict[str, Any]],
    realized_rows: list[dict[str, Any]],
    positions: list[dict[str, Any]],
    equities: list[dict[str, Any]],
    paper_overviews: list[dict[str, Any]],
    cost: _FutoptCost | None = None,
) -> dict[str, Any]:
    order_count = len(orders)
    filled_order_count = sum(1 for o in orders if o.get("status") == "Filled")
    cancelled_order_count = sum(1 for o in orders if o.get("status") == "Cancelled")
    failed_order_count = sum(1 for o in orders if o.get("status") == "Failed")
    cancel_rate = round(cancelled_order_count / order_count, 4) if order_count > 0 else None

    gross_values = [rt["estimated_gross_pnl"] for rt in round_trips if rt.get("estimated_gross_pnl") is not None]
    win_count = sum(1 for v in gross_values if v > 0)
    loss_count = sum(1 for v in gross_values if v < 0)
    flat_count = sum(1 for v in gross_values if v == 0)
    decided = win_count + loss_count
    win_rate = round(win_count / decided, 4) if decided > 0 else None

    max_consec_losses = 0
    cur_losses = 0
    for v in gross_values:
        if v < 0:
            cur_losses += 1
            max_consec_losses = max(max_consec_losses, cur_losses)
        elif v > 0:
            cur_losses = 0

    total_wins = sum(v for v in gross_values if v > 0)
    total_losses = abs(sum(v for v in gross_values if v < 0))
    profit_factor = round(total_wins / total_losses, 2) if total_losses > 0 else None
    largest_win_gross = round(max((v for v in gross_values if v > 0), default=0.0), 2) if any(v > 0 for v in gross_values) else None
    largest_loss_gross = round(min((v for v in gross_values if v < 0), default=0.0), 2) if any(v < 0 for v in gross_values) else None

    holding_list = [rt["holding_minutes"] for rt in round_trips if rt.get("holding_minutes") is not None]
    avg_holding_minutes = round(sum(holding_list) / len(holding_list), 1) if holding_list else None

    estimated_intraday_gross_pnl = round(sum(gross_values), 2) if gross_values else None

    # Authoritative P&L and fee/tax (never fabricate 0 when source does not provide it)
    authoritative_realized_pnl: float | None = None
    authoritative_unrealized_pnl: float | None = None
    total_fee: float | None = None
    total_tax: float | None = None

    if source == "paper":
        if paper_overviews:
            authoritative_realized_pnl = round(sum(float(o.get("realizedNet", 0)) for o in paper_overviews), 2)
            total_fee = round(sum(float(o.get("fee", 0)) for o in paper_overviews), 2)
            total_tax = round(sum(float(o.get("tax", 0)) for o in paper_overviews), 2)
        if is_today and positions:
            pnls = [_safe_float(p.get("unrealized_pnl")) for p in positions]
            valid_pnls = [p for p in pnls if p is not None]
            if valid_pnls:
                authoritative_unrealized_pnl = round(sum(valid_pnls), 2)
    else:
        realized_parts: list[float] = []
        if realized_rows:
            for row in realized_rows:
                pnl = _safe_float(row.get("pnl"))
                if pnl is not None:
                    realized_parts.append(pnl)
        if is_today and single_day and equities:
            for eq in equities:
                if eq.get("account_type") == "F":
                    fut_pnl = _safe_float(eq.get("fut_realized_pnl"))
                    opt_pnl = _safe_float(eq.get("opt_pnl"))
                    if fut_pnl is not None:
                        realized_parts.append(fut_pnl + (opt_pnl or 0.0))
        if realized_parts:
            authoritative_realized_pnl = round(sum(realized_parts), 2)

        if is_today:
            unrealized_parts = [_safe_float(p.get("unrealized_pnl")) for p in positions]
            valid_unrealized = [p for p in unrealized_parts if p is not None]
            if valid_unrealized:
                authoritative_unrealized_pnl = round(sum(valid_unrealized), 2)
            elif equities:
                eq_unrealized = [_safe_float(eq.get("fut_unrealized_pnl")) for eq in equities if eq.get("account_type") == "F"]
                valid_eq = [p for p in eq_unrealized if p is not None]
                if valid_eq:
                    authoritative_unrealized_pnl = round(sum(valid_eq), 2)

        # Fee and tax from close_position_record and/or today's equity summary
        fee_sum = 0.0
        tax_sum = 0.0
        has_fee = False
        has_tax = False
        if close_records:
            for rec in close_records:
                f_val = _safe_float(rec.get("fee"))
                t_val = _safe_float(rec.get("tax"))
                if f_val is not None:
                    fee_sum += f_val
                    has_fee = True
                if t_val is not None:
                    tax_sum += t_val
                    has_tax = True
        if (not has_fee or not has_tax) and is_today and single_day and equities:
            eq_fee = 0.0
            eq_tax = 0.0
            eq_has_fee = False
            eq_has_tax = False
            for eq in equities:
                f_val = _safe_float(eq.get("today_trading_fee"))
                t_val = _safe_float(eq.get("today_trading_tax"))
                if f_val is not None:
                    eq_fee += f_val
                    eq_has_fee = True
                if t_val is not None:
                    eq_tax += t_val
                    eq_has_tax = True
            if not has_fee and eq_has_fee:
                fee_sum = eq_fee
                has_fee = True
            if not has_tax and eq_has_tax:
                tax_sum = eq_tax
                has_tax = True
        if has_fee:
            total_fee = round(fee_sum, 2)
        if has_tax:
            total_tax = round(tax_sum, 2)
        # Close records cover a different set of fills than these round trips.
        derivative_trips = [rt for rt in round_trips if rt.get("security_type") in {"FUT", "OPT"}]
        if cost is not None and any(rt["security_type"] == "FUT" for rt in derivative_trips):
            total_fee, total_tax = _apply_futopt_cost(derivative_trips, cost)

    # Breakdowns
    by_symbol_map: dict[str, dict[str, Any]] = {}
    for fill in fills:
        sym = str(fill.get("code") or "")
        entry = by_symbol_map.setdefault(
            sym,
            {
                "code": sym,
                "security_type": str(fill.get("security_type") or ""),
                "fill_count": 0,
                "buy_qty": 0.0,
                "sell_qty": 0.0,
                "unit": str(fill.get("unit") or ""),
                "round_trips": 0,
                "estimated_gross_pnl": None,
            },
        )
        entry["fill_count"] += 1
        q = _safe_float(fill.get("quantity")) or 0.0
        if fill.get("side") == "Buy":
            entry["buy_qty"] += q
        else:
            entry["sell_qty"] += q

    for rt in round_trips:
        sym = str(rt.get("code") or "")
        entry = by_symbol_map.get(sym)
        if entry:
            entry["round_trips"] += 1
            if rt.get("estimated_gross_pnl") is not None:
                entry["estimated_gross_pnl"] = round((entry["estimated_gross_pnl"] or 0.0) + rt["estimated_gross_pnl"], 2)

    by_hour_map: dict[str, dict[str, Any]] = {}
    for fill in fills:
        t_str = str(fill.get("time") or "")
        hour = t_str[:2] if len(t_str) >= 2 and t_str[:2].isdigit() else "未知"
        bucket = by_hour_map.setdefault(hour, {"hour": hour, "fill_count": 0, "buy_count": 0, "sell_count": 0})
        bucket["fill_count"] += 1
        if fill.get("side") == "Buy":
            bucket["buy_count"] += 1
        else:
            bucket["sell_count"] += 1

    traded_symbols = sorted(
        by_symbol_map.keys(),
        key=lambda k: (-by_symbol_map[k]["fill_count"], k),
    )

    return {
        "date": target_date.isoformat(),
        "order_count": order_count,
        "filled_order_count": filled_order_count,
        "cancelled_order_count": cancelled_order_count,
        "failed_order_count": failed_order_count,
        "cancel_rate": cancel_rate,
        "fill_count": len(fills),
        "round_trip_count": len(round_trips),
        "unmatched_fills_count": unmatched_fills_count,
        "win_count": win_count,
        "loss_count": loss_count,
        "flat_count": flat_count,
        "win_rate": win_rate,
        "avg_holding_minutes": avg_holding_minutes,
        "max_consecutive_losses": max_consec_losses,
        "profit_factor": profit_factor,
        "largest_win_gross": largest_win_gross,
        "largest_loss_gross": largest_loss_gross,
        "authoritative_realized_pnl": authoritative_realized_pnl,
        "authoritative_unrealized_pnl": authoritative_unrealized_pnl,
        "estimated_intraday_gross_pnl": estimated_intraday_gross_pnl,
        "total_fee": total_fee,
        "total_tax": total_tax,
        "traded_symbols": traded_symbols,
        "by_symbol": sorted(by_symbol_map.values(), key=lambda r: (-r["fill_count"], r["code"])),
        "by_hour": sorted(by_hour_map.values(), key=lambda r: r["hour"]),
    }


def _match_bar_index(bars: list[dict[str, Any]], fill: dict[str, Any], target_date: Date) -> int | None:
    if not bars:
        return None
    ts = _safe_float(fill.get("ts"))
    if ts is not None:
        best_idx = min(range(len(bars)), key=lambda i: abs(bars[i]["ts"] - ts))
        if abs(bars[best_idx]["ts"] - ts) <= 600:
            return best_idx
    time_str = str(fill.get("time") or "")
    match = re.match(r"^(\d{2}):(\d{2})", time_str)
    if not match:
        return None
    hh, mm = int(match.group(1)), int(match.group(2))
    fill_date = _parse_date_opt(fill.get("date")) or target_date
    target_hm = hh * 60 + mm
    candidates: list[tuple[int, int]] = []
    for idx, bar in enumerate(bars):
        dt = bar["dt"]
        if dt.date() == fill_date:
            bar_hm = dt.hour * 60 + dt.minute
            diff = abs(bar_hm - target_hm)
            if diff <= 10:
                candidates.append((diff, idx))
    if not candidates:
        return None
    candidates.sort()
    return candidates[0][1]


def _trading_session_window(fill_at: datetime, security_type: str) -> tuple[datetime, datetime] | None:
    """成交所屬盤別的固定起訖時間（台北時間）。期貨：日盤 08:45–13:45、夜盤 15:00–隔日 05:00；
    其他（現股）：09:00–13:30。盤後定價等不在盤中的時間回傳 None。

    用固定時間而不是 K 線間隔推斷：冷門商品盤中可能很久沒有成交，空 K 不會出現在資料裡。
    """
    day = fill_at.date()

    def at(d: Date, hh: int, mm: int) -> datetime:
        return datetime(d.year, d.month, d.day, hh, mm, tzinfo=TAIPEI)

    if security_type == "FUT":
        if at(day, 8, 45) <= fill_at <= at(day, 13, 45):
            return at(day, 8, 45), at(day, 13, 45)
        if fill_at >= at(day, 15, 0):
            return at(day, 15, 0), at(day + timedelta(days=1), 5, 0)
        if fill_at <= at(day, 5, 0):
            return at(day - timedelta(days=1), 15, 0), at(day, 5, 0)
        return None
    if at(day, 9, 0) <= fill_at <= at(day, 13, 30):
        return at(day, 9, 0), at(day, 13, 30)
    return None


def _fill_datetime(fill: dict[str, Any], target_date: Date) -> datetime | None:
    ts = _safe_float(fill.get("ts"))
    if ts is not None:
        return stamp(ts * 1_000_000)
    match = re.match(r"^(\d{2}):(\d{2})(?::(\d{2}))?", str(fill.get("time") or ""))
    if not match:
        return None
    fill_date = _parse_date_opt(fill.get("date")) or target_date
    hh, mm, ss = int(match.group(1)), int(match.group(2)), int(match.group(3) or 0)
    return datetime(fill_date.year, fill_date.month, fill_date.day, hh, mm, ss, tzinfo=TAIPEI)


def _intraday_position_at_fill(
    bars: list[dict[str, Any]], fill_at: datetime, price: float, security_type: str = "FUT"
) -> dict[str, float] | None:
    """成交當下的日內位階：只用成交那一刻已經知道的價格，不看之後才出現的高低點。

    bars 依時間排序、以收盤時間標記（broker.kbars 的慣例）。盤別用固定的開收盤時間切出；
    已知價格＝該盤第一根 K 線的開盤價＋成交前已收完的 K 線高低＋成交價本身。
    回傳 range_pct（0–100）、session_open、vs_open（成交價減開盤價）；不在盤中、該盤沒有 K 線或區間為零時回傳 None。
    """
    window = _trading_session_window(fill_at, security_type)
    if window is None:
        return None
    start_ts, end_ts = window[0].timestamp(), window[1].timestamp()
    session = [b for b in bars if start_ts < b["ts"] <= end_ts]
    if not session:
        return None
    fill_ts = fill_at.timestamp()
    session_open = session[0]["open"]
    known = [b for b in session if b["ts"] <= fill_ts]
    high = max([session_open, price, *(b["high"] for b in known)])
    low = min([session_open, price, *(b["low"] for b in known)])
    if high <= low:
        return None
    return {
        "range_pct": round((price - low) / (high - low) * 100.0, 1),
        "session_open": session_open,
        "vs_open": round(price - session_open, 4),
    }


def _redact_accounts(text: str, accounts: list[dict[str, Any]]) -> str:
    cleaned = text
    tokens = sorted(
        {
            str(acct.get(key) or "").strip()
            for acct in accounts
            for key in ("account_id", "broker_id")
            if len(str(acct.get(key) or "").strip()) >= 4
        },
        key=len,
        reverse=True,
    )
    for tok in tokens:
        cleaned = cleaned.replace(tok, "[ACCOUNT]")
    return cleaned


def _period_label(snapshot: dict[str, Any]) -> str:
    """`2026-12-14`, or `2026-12-10 ~ 2026-12-14` when the review covers several days."""
    end = str(snapshot.get("date") or "")
    start = str(snapshot.get("start_date") or end)
    return end if start == end else f"{start} ~ {end}"


def _prompt_rows(
    rows: list[dict[str, Any]], limit: int, unit: str, multi_day: bool, date_key: str
) -> tuple[list[dict[str, Any]], str]:
    """Rows to list in the prompt and the note that says which ones.

    A single day lists the first ``limit`` rows. A multi-day review lists the latest
    ones instead, so the detail covers the most recent days, and names the cut-off.
    """
    if len(rows) <= limit:
        return rows, f"列示前 {len(rows)} {unit}"
    if not multi_day:
        return rows[:limit], f"列示前 {limit} {unit}"
    shown = rows[-limit:]
    since = str(shown[0].get(date_key) or "")[:10]
    return shown, (
        f"列示最近 {limit} {unit}" + (f"（{since} 起）" if since else "")
        + f"，更早的 {len(rows) - limit} {unit}只計入上方統計，請勿推測其細節"
    )


def build_trade_review_prompt(
    snapshot: dict[str, Any],
    *,
    focus: str = "comprehensive",
    user_notes: str = "",
) -> tuple[str, str]:
    """Assemble an anonymized, factual daily trade review prompt for the AI coach."""
    focus_title, focus_guide = REVIEW_FOCUS_GUIDES.get(focus, REVIEW_FOCUS_GUIDES["comprehensive"])
    accounts = snapshot.get("accounts", [])

    system_prompt = (
        "你是專業、客觀且直言不諱的台股與台指期交易檢討教練，請全程使用繁體中文（台灣慣用語）。\n"
        "嚴格規則：\n"
        "1. 只能引用下方實際提供的委託、成交、持倉、平倉、權益與 5 分 K 數據，絕不捏造價位、時間、手續費或損益。\n"
        "2. 區分「券商權威已實現損益」與「當日盤中 FIFO 估算毛利」（例如隔夜部位平倉或跨日留倉在當日 FIFO 無法獨立配對時不可混淆）。\n"
        "3. 僅提供交易行為診斷與可執行改進建議，不保證獲利，也不得指示自動下單。\n"
        "4. 請勿呼叫任何工具、讀取任何檔案或執行終端機指令，直接輸出檢討報告。\n"
        "5. 回覆請只輸出一個標準 ```json ... ``` 區塊（包含 grade / verdict / strengths / issues / trade_notes / action_items），"
        "重要價格與金額請用 **粗體** 標記，條列文字精煉明確、直接點出時間與價位。"
    )

    m = snapshot.get("metrics", {})
    multi_day = _period_label(snapshot) != str(snapshot.get("date") or "")
    # 多日檢討時，區段標題不再說「當日」
    scope = "期間" if multi_day else "當日"
    source_label = (
        "富邦真實帳戶（Paper 唯讀檢視）"
        if snapshot.get("source") == "broker"
        else "本機 Paper 模擬帳簿"
    )

    sections: list[str] = []
    sections.append(
        "【執行指示（純數據交易檢討）】\n"
        "所有今日交易數據、K 線脈絡與損益統計皆已完整附於下方。請勿呼叫任何工具或讀取任何檔案，直接產出檢討報告。"
    )

    # Anonymized accounts only — never include broker_id, account_id, personal_id, or username.
    acct_lines = [
        f"- {acct.get('anonymized_label', '交易帳戶')}（市場：{'期權' if acct.get('account_type') == 'F' else '證券'}）"
        for acct in snapshot.get("accounts", [])
    ]
    sections.append(
        "【檢討範圍與基本摘要】\n"
        + (
            f"- 交易期間：{_period_label(snapshot)}（多日檢討：下方統計與明細涵蓋整段期間，請一併點出跨日的行為模式）\n"
            if multi_day
            else f"- 交易日期：{snapshot.get('date')}\n"
        )
        +
        f"- 資料來源：{source_label}\n"
        f"- 檢討視角：{focus_title}\n"
        + ("- 涵蓋帳戶（已去識別化）：\n  " + "\n  ".join(acct_lines) if acct_lines else "- 涵蓋帳戶：未指定")
    )

    kpi_lines = [
        f"【{scope}關鍵數據（系統預先計算，請勿自行重算誤差）】",
        f"- 委託筆數：{m.get('order_count', 0)}（完全成交 {m.get('filled_order_count', 0)} / 已取消 {m.get('cancelled_order_count', 0)} / 失敗 {m.get('failed_order_count', 0)}"
        + (f" / 撤單率 {m['cancel_rate']*100:.1f}%" if m.get("cancel_rate") is not None else "")
        + "）",
        f"- 成交筆數：{m.get('fill_count', 0)} 筆（當日盤中配對 {m.get('round_trip_count', 0)} 段，未配對／隔夜單邊 {m.get('unmatched_fills_count', 0)} 筆）",
    ]
    if m.get("round_trip_count", 0) > 0:
        wr = f"{m['win_rate']*100:.1f}%" if m.get("win_rate") is not None else "—"
        pf = str(m["profit_factor"]) if m.get("profit_factor") is not None else "—"
        hold = f"{m['avg_holding_minutes']} 分" if m.get("avg_holding_minutes") is not None else "—"
        kpi_lines.append(
            f"- 盤中配對表現：勝 {m.get('win_count', 0)} / 負 {m.get('loss_count', 0)} / 平 {m.get('flat_count', 0)}（勝率 {wr}｜獲利因子 {pf}｜最大連虧 {m.get('max_consecutive_losses', 0)} 次｜平均持倉 {hold}）"
        )
        if m.get("largest_win_gross") is not None or m.get("largest_loss_gross") is not None:
            kpi_lines.append(
                f"- 單段最大獲利／虧損（毛利估）：{_fmt_signed(m.get('largest_win_gross'))} / {_fmt_signed(m.get('largest_loss_gross'))}"
            )
    kpi_lines.append(
        f"- 權威已實現損益：{_fmt_signed(m.get('authoritative_realized_pnl'))} 元"
        f"｜權威未實現損益：{_fmt_signed(m.get('authoritative_unrealized_pnl'))} 元"
        f"｜盤中配對毛利估：{_fmt_signed(m.get('estimated_intraday_gross_pnl'))} 元"
    )
    kpi_lines.append(
        f"- 手續費／交易稅合計：{_fmt_num(m.get('total_fee'))} 元 / {_fmt_num(m.get('total_tax'))} 元"
    )
    sections.append("\n".join(kpi_lines))

    equities = snapshot.get("equities") or []
    if equities:
        eq_lines = ["【帳戶資金與權益快照（去識別化）】"]
        for eq in equities:
            if eq.get("account_type") == "F":
                eq_lines.append(
                    f"- {eq.get('anonymized_account')}：昨權益 {_fmt_num(eq.get('yesterday_equity'))} → 今權益 {_fmt_num(eq.get('today_equity'))}"
                    f"｜可用保證金 {_fmt_num(eq.get('available_margin'))}｜原始保證金 {_fmt_num(eq.get('initial_margin'))}"
                    f"｜期貨已實現{'（僅夜盤帳務日，不含今天日盤）' if eq.get('fut_realized_night_only') else ''} {_fmt_signed(eq.get('fut_realized_pnl'))}｜未實現 {_fmt_signed(eq.get('fut_unrealized_pnl'))}"
                    f"｜風險指標 {_fmt_num(eq.get('risk_index'), 1)}%"
                )
            else:
                eq_lines.append(
                    f"- {eq.get('anonymized_account')}：交割銀行餘額 {_fmt_num(eq.get('balance'))} 元"
                )
        sections.append("\n".join(eq_lines))

    by_symbol = m.get("by_symbol") or []
    if by_symbol:
        sym_lines = ["【商品分佈統計】"]
        for item in by_symbol[:12]:
            sym_lines.append(
                f"- {item['code']}（{item['security_type']}）：成交 {item['fill_count']} 筆（買 {_fmt_num(item['buy_qty'])} / 賣 {_fmt_num(item['sell_qty'])} {item['unit']}），"
                f"盤中配對 {item['round_trips']} 段，盤中毛利估 {_fmt_signed(item.get('estimated_gross_pnl'))} 元"
            )
        sections.append("\n".join(sym_lines))

    by_hour = m.get("by_hour") or []
    if by_hour:
        hour_parts = [f"{h['hour']}時:{h['fill_count']}筆(買{h['buy_count']}/賣{h['sell_count']})" for h in by_hour]
        sections.append("【時段成交分布】\n- " + " | ".join(hour_parts))

    round_trips = snapshot.get("round_trips") or []
    if round_trips:
        shown_trips, trips_note = _prompt_rows(round_trips, _MAX_PROMPT_ROUND_TRIPS, "段", multi_day, "exit_at")
        rt_lines = [f"【{scope}盤中 FIFO 配對交易段（共 {len(round_trips)} 段，{trips_note}）】"]
        for i, rt in enumerate(shown_trips, 1):
            dir_zh = "做多" if rt["direction"] == "long" else "做空"
            hold_txt = f"{rt['holding_minutes']}分" if rt.get("holding_minutes") is not None else "—"
            rt_lines.append(
                f"{i}. [{rt['anonymized_account']}] {rt['code']} {dir_zh} {rt['quantity']}{rt['unit']}｜"
                f"{rt.get('entry_at') or rt['entry_time']} @ {rt['entry_price']} → {rt.get('exit_at') or rt['exit_time']} @ {rt['exit_price']}｜"
                f"點數 {_fmt_signed(rt['points'], 2)}｜持有 {hold_txt}｜毛利估 {_fmt_signed(rt.get('estimated_gross_pnl'))}"
            )
        sections.append("\n".join(rt_lines))

    fills = snapshot.get("fills") or []
    if fills:
        shown_fills, fills_note = _prompt_rows(fills, _MAX_PROMPT_FILLS, "筆", multi_day, "date")
        fill_lines = [f"【成交明細時間軸（共 {len(fills)} 筆，{fills_note}）】"]
        if any(f.get("range_pct") is not None for f in fills):
            fill_lines.append(
                "（成交當下日內位階＝(成交價−該盤已知最低)÷(已知最高−已知最低)，"
                "只用該盤開盤到成交那一刻的價格，不含之後才出現的高低點；較開盤＝成交價減該盤開盤價）"
            )
        for i, f in enumerate(shown_fills, 1):
            side_zh = "買進" if f.get("side") == "Buy" else "賣出"
            ctx_parts = []
            if f.get("range_pct") is not None:
                ctx_parts.append(f"成交當下日內位階 {f['range_pct']}%")
            if f.get("vs_open") is not None:
                ctx_parts.append(f"較開盤 {_fmt_signed(f['vs_open'], 2)}")
            if f.get("after_15m_move") is not None:
                ctx_parts.append(f"15m後 {_fmt_signed(f['after_15m_move'], 2)}")
            if f.get("after_30m_move") is not None:
                ctx_parts.append(f"30m後 {_fmt_signed(f['after_30m_move'], 2)}")
            ctx_txt = f"（{' / '.join(ctx_parts)}）" if ctx_parts else ""
            fill_lines.append(
                f"{i}. [{f.get('anonymized_account')}] {_format_fill_at(f) or '—'} {f.get('code')} {side_zh} "
                f"{f.get('quantity')}{f.get('unit')} @ {f.get('price')} [{f.get('octype') or ''}]"
                f"{ctx_txt}"
            )
        sections.append("\n".join(fill_lines))

    non_filled_orders = [o for o in snapshot.get("orders") or [] if o.get("status") != "Filled"]
    if non_filled_orders:
        ord_lines = [f"【未成交／已取消／失敗委託（共 {len(non_filled_orders)} 筆，列示前 {min(len(non_filled_orders), _MAX_PROMPT_ORDERS)} 筆）】"]
        for i, o in enumerate(non_filled_orders[:_MAX_PROMPT_ORDERS], 1):
            side_zh = "買" if o.get("side") == "Buy" else "賣"
            msg_txt = f" · 訊息：{_redact_accounts(str(o['message']), accounts)}" if o.get("message") else ""
            ord_lines.append(
                f"{i}. [{o.get('anonymized_account')}] {_format_fill_at(o) or '—'} {o.get('code')} {side_zh} "
                f"{o.get('quantity')}{o.get('unit')} @ {o.get('price')} ({o.get('price_type')}/{o.get('time_in_force')}) "
                f"→ 狀態 {o.get('status')}{msg_txt}"
            )
        sections.append("\n".join(ord_lines))

    positions = snapshot.get("positions") or []
    if positions:
        pos_lines = ["【目前未平倉部位】"]
        for p in positions:
            side_zh = "多" if p.get("direction") == "Buy" else "空"
            pos_lines.append(
                f"- [{p.get('anonymized_account')}] {p.get('code')} {side_zh} {p.get('quantity')}{p.get('unit')} "
                f"成本 {p.get('cost_price')} 現價 {p.get('market_price')} 未實現 {_fmt_signed(p.get('unrealized_pnl'))}"
            )
        sections.append("\n".join(pos_lines))

    market_ctx = snapshot.get("market_context") or []
    if market_ctx:
        ctx_lines = [f"【主要交易商品{scope} 5 分 K 結構摘要】"]
        for ctx in market_ctx:
            ctx_lines.append(
                f"- {ctx['code']}：開 {_fmt_num(ctx.get('day_open'))} / 高 {_fmt_num(ctx.get('day_high'))} / "
                f"低 {_fmt_num(ctx.get('day_low'))} / 收 {_fmt_num(ctx.get('day_close'))} / 振幅 {_fmt_num(ctx.get('day_range'))}"
            )
        sections.append("\n".join(ctx_lines))

    warnings = snapshot.get("warnings") or []
    if warnings:
        sections.append("【資料邊界提示】\n" + "\n".join(f"- {_redact_accounts(str(w), accounts)}" for w in warnings))

    if user_notes.strip():
        sections.append(f"【交易員今日自我筆記／疑問】\n{_redact_accounts(user_notes.strip(), accounts)}")

    output_spec = (
        "請嚴格輸出一個標準 JSON 區塊（可於 JSON 後補 1～2 段精簡 Markdown 補充說明；重要價位、時間與金額請用 **粗體**）：\n"
        "```json\n"
        "{\n"
        '  "grade": "A | B | C | D",\n'
        '  "verdict": "一句話總評今日操作與表現（≤ 90 字）",\n'
        '  "strengths": ["具體做得好的地方（1～4 點，須含實際商品與時間／價位）"],\n'
        '  "issues": ["需要改進的問題或紀律瑕疵（1～4 點，直指具體問題與數據）"],\n'
        '  "trade_notes": [\n'
        '    {\n'
        '      "symbol": "商品代號",\n'
        '      "time_range": "09:05 ~ 09:18",\n'
        '      "tag": "good | warn | mistake",\n'
        '      "comment": "該筆或該時段操作的具體點評（≤ 80 字）"\n'
        "    }\n"
        "  ],\n"
        '  "action_items": ["下個交易日可立即執行的 2～4 項行動清單"]\n'
        "}\n"
        "```\n"
        "評等參考：A=紀律嚴明且風報比佳；B=整體穩健但有小瑕疵；C=存在明顯追單／抗單／過頻或成本過高問題；D=嚴重違反風控或情緒化失控。"
    )
    sections.append(f"【輸出要求（{focus_title}）】\n{focus_guide}\n\n{output_spec}")

    return system_prompt, "\n\n".join(sections)


def build_follow_up_prompt(record: dict[str, Any], question: str) -> tuple[str, str]:
    """追問的提示詞：沿用檢討當時存下的交易資料（已匿名）、先前的檢討結果與最近幾輪問答。"""
    system_prompt = (
        "你是專業、客觀且直言不諱的台股與台指期交易檢討教練，請全程使用繁體中文（台灣慣用語）。\n"
        "使用者已經看過你先前的檢討報告，現在針對它追問。嚴格規則：\n"
        "1. 只能引用下方實際提供的交易資料與先前的檢討內容，絕不捏造價位、時間、手續費或損益；資料不足以回答時直接說明缺什麼。\n"
        "2. 僅提供交易行為診斷與可執行改進建議，不保證獲利，也不得指示自動下單。\n"
        "3. 請勿呼叫任何工具、讀取任何檔案或執行終端機指令。\n"
        "4. 直接用 Markdown 回答這一個問題，不要輸出 JSON，也不要重寫整份檢討；重要價格與金額用 **粗體** 標記。"
    )
    parts = [
        "【檢討當時的交易資料】",
        str(record.get("context_prompt") or ""),
        "【你先前的檢討結果】",
    ]
    if record.get("review"):
        parts.append("```json\n" + json.dumps(record["review"], ensure_ascii=False, indent=2) + "\n```")
    if record.get("analysis"):
        parts.append(str(record["analysis"]))
    history = (record.get("followups") or [])[-_FOLLOW_UP_HISTORY_ROUNDS:]
    if history:
        parts.append("【先前的追問】")
        for item in history:
            answer = str(item.get("answer") or "")
            if len(answer) > _FOLLOW_UP_ANSWER_PROMPT_CHARS:
                answer = answer[:_FOLLOW_UP_ANSWER_PROMPT_CHARS] + "…（以下省略）"
            parts.append(f"問：{item.get('question')}\n答：{answer}")
    parts.append("【這次的問題】")
    parts.append(question)
    return system_prompt, "\n\n".join(parts)


def public_review(record: dict[str, Any]) -> dict[str, Any]:
    """回給前端的檢討紀錄：拿掉存給追問用的交易資料提示，改成 can_follow_up 旗標。"""
    out = {k: v for k, v in record.items() if k != "context_prompt"}
    out["can_follow_up"] = bool(record.get("context_prompt"))
    out["followups"] = list(record.get("followups") or [])
    return out


def _clean_str_list(value: Any, limit: int = 8, item_max: int = 240) -> list[str]:
    if not isinstance(value, list):
        return []
    out: list[str] = []
    for item in value:
        text = str(item or "").strip()
        if text:
            out.append(text[:item_max])
        if len(out) >= limit:
            break
    return out


def _normalize_trade_review(data: Any) -> dict[str, Any] | None:
    if not isinstance(data, dict):
        return None
    verdict = str(data.get("verdict") or "").strip()[:300]
    strengths = _clean_str_list(data.get("strengths"), limit=8, item_max=220)
    issues = _clean_str_list(data.get("issues"), limit=8, item_max=220)
    action_items = _clean_str_list(data.get("action_items"), limit=8, item_max=220)

    raw_notes = data.get("trade_notes")
    trade_notes: list[dict[str, str]] = []
    if isinstance(raw_notes, list):
        for note in raw_notes:
            if not isinstance(note, dict):
                continue
            comment = str(note.get("comment") or "").strip()[:240]
            if not comment:
                continue
            raw_tag = str(note.get("tag") or "warn").strip().lower()
            tag = raw_tag if raw_tag in {"good", "warn", "mistake"} else "warn"
            trade_notes.append(
                {
                    "symbol": str(note.get("symbol") or "").strip()[:24],
                    "time_range": str(note.get("time_range") or "").strip()[:48],
                    "tag": tag,
                    "comment": comment,
                }
            )
            if len(trade_notes) >= 15:
                break

    raw_grade = str(data.get("grade") or "").strip().upper()
    grade = raw_grade[0] if raw_grade and raw_grade[0] in {"A", "B", "C", "D"} else None

    if not verdict and not strengths and not issues and not trade_notes and not action_items:
        return None
    return {
        "grade": grade,
        "verdict": verdict,
        "strengths": strengths,
        "issues": issues,
        "trade_notes": trade_notes,
        "action_items": action_items,
    }


def extract_trade_review_response(raw_text: str) -> tuple[dict[str, Any] | None, str]:
    """Extract structured JSON trade review and return (structured, remaining_markdown)."""
    text = (raw_text or "").strip()
    if not text:
        return None, ""

    for match in FENCED_JSON_RE.finditer(text):
        candidate = match.group(1).strip()
        if not (candidate.startswith("{") and candidate.endswith("}")):
            continue
        try:
            parsed = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        structured = _normalize_trade_review(parsed)
        if structured is not None:
            remaining = (text[: match.start()] + "\n" + text[match.end() :]).strip()
            remaining = re.sub(r"\n{3,}", "\n\n", remaining)
            return structured, remaining

    if text.startswith("{") and text.endswith("}"):
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError:
            return None, text
        structured = _normalize_trade_review(parsed)
        if structured is not None:
            return structured, ""

    return None, text


class TradeReviewStore:
    """SQLite persistence for generated daily trade reviews inside ResearchStore."""

    def __init__(self, research):
        self.research = research

    def _ensure_table(self, db):
        db.execute(
            """CREATE TABLE IF NOT EXISTS trade_reviews (
                id TEXT PRIMARY KEY,
                review_date TEXT NOT NULL,
                source TEXT NOT NULL,
                account_scope TEXT NOT NULL,
                focus TEXT NOT NULL,
                created_at TEXT NOT NULL,
                payload TEXT NOT NULL
            )"""
        )

    def save(self, record: dict[str, Any]) -> dict[str, Any]:
        clean = deepcopy(record)
        encoded = json.dumps(clean, ensure_ascii=False, allow_nan=False)
        with self.research.connect() as db:
            self._ensure_table(db)
            db.execute(
                "INSERT OR REPLACE INTO trade_reviews VALUES(?,?,?,?,?,?,?)",
                (
                    clean["id"],
                    clean["date"],
                    clean["source"],
                    clean["account_scope"],
                    clean["focus"],
                    clean["generated_at"],
                    encoded,
                ),
            )
        return clean

    def list_recent(self, limit: int = 20) -> list[dict[str, Any]]:
        capped = max(1, min(50, int(limit)))
        with self.research.connect() as db:
            self._ensure_table(db)
            rows = db.execute(
                "SELECT payload FROM trade_reviews ORDER BY created_at DESC LIMIT ?",
                (capped,),
            ).fetchall()
        out: list[dict[str, Any]] = []
        for (raw_payload,) in rows:
            try:
                parsed = json.loads(raw_payload)
                if isinstance(parsed, dict) and parsed.get("id"):
                    out.append(parsed)
            except (ValueError, TypeError):
                continue
        return out

    def get(self, review_id: str) -> dict[str, Any] | None:
        with self.research.connect() as db:
            self._ensure_table(db)
            row = db.execute("SELECT payload FROM trade_reviews WHERE id=?", (review_id,)).fetchone()
        if not row:
            return None
        try:
            parsed = json.loads(row[0])
            return parsed if isinstance(parsed, dict) else None
        except (ValueError, TypeError):
            return None

    def delete(self, review_id: str) -> bool:
        with self.research.connect() as db:
            self._ensure_table(db)
            cursor = db.execute("DELETE FROM trade_reviews WHERE id=?", (review_id,))
            return cursor.rowcount > 0


class TradeReviewService:
    """Strictly read-only trade data reader + AI daily trade review orchestrator."""

    def __init__(
        self,
        broker,
        analyzer: ChartAnalyzer,
        store: TradeReviewStore,
        *,
        clock: Callable[[], datetime] | None = None,
        dto_loader: Callable[[str, str, str], Any] | None = None,
    ):
        self.broker = broker
        self.analyzer = analyzer
        self.store = store
        self.clock = clock or now
        self.dto_loader = dto_loader
        self._cache_lock = threading.Lock()
        self._cache: dict[tuple[Any, ...], tuple[float, dict[str, Any]]] = {}
        self._symbol_cache: dict[tuple[Any, ...], tuple[str, str]] = {}
        # 追問完成後重讀紀錄再寫回，同一筆同時追問兩題時不會互相蓋掉
        self._follow_up_lock = threading.Lock()

    def _futopt_market_type(self, name: str):
        if self.dto_loader is not None:
            return self.dto_loader("constant", "FutOptMarketType", name)
        from fubon_neo import constant

        return getattr(constant.FutOptMarketType, name)

    def _wait_rate_slot(self) -> None:
        ACCOUNT_READS.wait()

    def _read_sdk(self, fn, *args, allow_empty: bool = True, **kwargs):
        if kwargs:
            return self._read_sdk_uncached(fn, *args, allow_empty=allow_empty, **kwargs)
        # Finished days cannot change; skip spending the shared quota on them again.
        return cached_read(self.broker, fn, (*args, f'allow_empty={allow_empty}'), lambda: self._read_sdk_uncached(fn, *args, allow_empty=allow_empty))

    def _read_sdk_uncached(self, fn, *args, allow_empty: bool = True, **kwargs):
        for attempt in range(2):
            self._wait_rate_slot()
            with self.broker.lock:
                self.broker.ready()
                result = fn(*args, **kwargs)
            if field(result, "is_success", False):
                data = field(result, "data")
                if data is None:
                    return [] if allow_empty else None
                return native_json(data)
            msg = str(field(result, "message", "富邦 API 請求失敗") or "富邦 API 請求失敗")
            if "業務系統流量控管" in msg and attempt == 0:
                time.sleep(ACCOUNT_WINDOW_SECONDS)
                continue
            if allow_empty and _is_empty_message(msg):
                return []
            raise ValueError(msg)
        return []

    def _read_stock_history(self, fn, raw_acct, start: Date, end: Date) -> list[Any]:
        """Read stock order/fill history for any range; one call covers at most 30 days, so longer ranges are split."""
        rows: list[Any] = []
        chunk_start = start
        while chunk_start <= end:
            chunk_end = min(end, chunk_start + timedelta(days=_STOCK_HISTORY_SPAN_DAYS - 1))
            rows.extend(self._read_sdk(fn, raw_acct, chunk_start.strftime("%Y%m%d"), chunk_end.strftime("%Y%m%d")))
            chunk_start = chunk_end + timedelta(days=1)
        return rows

    def accounts(self) -> dict[str, Any]:
        mode = self.broker.config.mode
        broker_connected = mode != "demo" and bool(self.broker.sdk and not self.broker.error)
        broker_accounts: list[dict[str, Any]] = []
        if mode != "demo" and self.broker.accounts_raw:
            env = "sandbox" if mode == "sandbox" else "production-readonly"
            for kind, branch, ident in sorted(self.broker.accounts_raw.keys()):
                broker_accounts.append(
                    {
                        "account_type": kind,
                        "broker_id": branch,
                        "account_id": ident,
                        "label": f'{"證券" if kind == "S" else "期權"} {branch}-{ident}',
                        "source": "broker",
                        "environment": env,
                    }
                )
        paper_accounts: list[dict[str, Any]] = []
        if not self.broker.config.broker_orders:
            for row in self.broker.account_rows():
                paper_accounts.append(
                    {
                        "account_type": row["account_type"],
                        "broker_id": row["broker_id"],
                        "account_id": row["account_id"],
                        "label": f'{"證券" if row["account_type"] == "S" else "期權"} {row["broker_id"]}-{row["account_id"]}',
                        "source": "paper",
                        "environment": "local-paper",
                    }
                )
        return {
            "mode": mode,
            "can_trade_broker": bool(self.broker.config.broker_orders),
            "broker_connected": broker_connected,
            "broker_accounts": broker_accounts,
            "paper_accounts": paper_accounts,
            "default_source": "broker" if broker_accounts else "paper",
        }

    def _resolve_accounts(
        self, source: Literal["broker", "paper"], selector: NativeAccount | None
    ) -> tuple[list[dict[str, Any]], str]:
        if source == "broker":
            if self.broker.config.mode == "demo":
                raise TradeReviewError(400, "展示模式沒有券商交易資料，請改選「Paper 模擬帳簿」或切換至 Paper 模式")
            self.broker.ready()
            if not self.broker.accounts_raw:
                raise TradeReviewError(400, "尚未取得券商登入帳戶")
            all_keys = sorted(self.broker.accounts_raw.keys())
            if selector is not None:
                key = (selector.account_type, selector.broker_id, selector.account_id)
                if key not in self.broker.accounts_raw:
                    raise ValueError("請選擇本次登入回傳的券商帳戶")
                keys = [key]
            else:
                keys = all_keys
            s_idx = 0
            f_idx = 0
            resolved: list[dict[str, Any]] = []
            for kind, branch, ident in keys:
                if kind == "S":
                    s_idx += 1
                    anon = f"證券帳戶 #{s_idx}"
                else:
                    f_idx += 1
                    anon = f"期權帳戶 #{f_idx}"
                resolved.append(
                    {
                        "account_type": kind,
                        "broker_id": branch,
                        "account_id": ident,
                        "label": f'{"證券" if kind == "S" else "期權"} {branch}-{ident}',
                        "anonymized_label": anon,
                        "account_key": f"{kind}:{branch}:{ident}",
                        "raw": self.broker.accounts_raw[(kind, branch, ident)],
                    }
                )
            scope_label = resolved[0]["anonymized_label"] if selector is not None else f"全部券商帳戶（{len(resolved)} 個）"
            return resolved, scope_label

        # Paper / demo local source
        if self.broker.config.broker_orders:
            raise ValueError("Sandbox／正式模式請選擇「富邦真實交易（唯讀）」來源")
        rows = self.broker.account_rows()
        if selector is not None:
            matched = [
                r
                for r in rows
                if r["account_type"] == selector.account_type
                and r["broker_id"] == selector.broker_id
                and r["account_id"] == selector.account_id
            ]
            if len(matched) != 1:
                raise ValueError("請選擇本機模擬帳戶")
            rows = matched
        resolved = []
        for row in rows:
            kind = row["account_type"]
            if row["account_id"] == "PAPER-AUTO-F":
                anon = "Paper 策略模擬帳戶"
            elif kind == "F":
                anon = "Paper 期貨模擬帳戶"
            else:
                anon = "Paper 證券模擬帳戶"
            resolved.append(
                {
                    "account_type": kind,
                    "broker_id": row["broker_id"],
                    "account_id": row["account_id"],
                    "label": f'{"證券" if kind == "S" else "期權"} {row["broker_id"]}-{row["account_id"]}',
                    "anonymized_label": anon,
                    "account_key": f"{kind}:{row['broker_id']}:{row['account_id']}",
                    "account_dict": row,
                }
            )
        scope_label = resolved[0]["anonymized_label"] if selector is not None else "全部本機模擬帳戶"
        return resolved, scope_label

    def _resolve_futopt_code(self, row: dict[str, Any]) -> tuple[str, str]:
        cache_key = _futopt_symbol_terms(row)
        cached = self._symbol_cache.get(cache_key)
        if cached is not None:
            return cached

        def call_put_constant(name):
            if self.dto_loader is not None:
                return self.dto_loader("constant", "CallPut", name)
            from fubon_neo import constant

            return getattr(constant.CallPut, name)

        resolved = (_convert_futopt_symbol(self.broker, cache_key, call_put_constant), cache_key[2])
        if len(self._symbol_cache) >= 512:
            self._symbol_cache.clear()
        self._symbol_cache[cache_key] = resolved
        return resolved

    def _normalize_broker_orders(
        self,
        raw_rows: list[Any],
        acct: dict[str, Any],
        target_date: Date,
        *,
        allowed_dates: set[Date] | None = None,
    ) -> list[dict[str, Any]]:
        allowed = allowed_dates or {target_date}
        out: list[dict[str, Any]] = []
        is_fut = acct["account_type"] == "F"
        for idx, raw in enumerate(raw_rows):
            if not isinstance(raw, dict):
                continue
            rec_date = _parse_date_opt(raw.get("date"))
            if rec_date is not None and rec_date not in allowed:
                continue
            if is_fut:
                code, sec_type = self._resolve_futopt_code(raw)
                qty = _safe_float(raw.get("lot")) or 0.0
                effective = _safe_float(raw.get("after_lot"))
                filled = _safe_float(raw.get("filled_lot")) or 0.0
                unit = "口"
                mkt = str(raw.get("market_type") or "Future")
                session = "afterhours" if "Night" in mkt else "regular"
            else:
                code = str(raw.get("stock_no") or raw.get("symbol") or "").strip()
                sec_type = "STK"
                qty = _safe_float(raw.get("quantity")) or 0.0
                effective = _safe_float(raw.get("after_qty"))
                filled = _safe_float(raw.get("filled_qty")) or 0.0
                unit = "股"
                mkt = str(raw.get("market_type") or "Common")
                session = "regular"

            eff_val = qty if effective is None else effective
            cancel_qty = max(0.0, qty - max(eff_val, filled))
            status_code = _safe_int(raw.get("status"))
            if status_code in {30, 40}:
                cancel_qty = max(0.0, qty - filled)
            order_no = str(raw.get("order_no") or "")
            seq_no = str(raw.get("seq_no") or "")
            order_time = _extract_hms(raw.get("last_time") or raw.get("modified_time") or "")
            actual_date = _actual_futopt_fill_date(rec_date, session, order_time)
            out.append(
                {
                    "id": f"{acct['account_key']}:{seq_no or order_no or idx}",
                    "account_key": acct["account_key"],
                    "anonymized_account": acct["anonymized_label"],
                    "date": actual_date.isoformat() if actual_date else target_date.isoformat(),
                    "code": code,
                    "security_type": sec_type,
                    "side": str(raw.get("buy_sell") or ""),
                    "price": _safe_float(raw.get("after_price")) or _safe_float(raw.get("price")) or 0.0,
                    "quantity": qty,
                    "filled_quantity": filled,
                    "cancel_quantity": cancel_qty,
                    "unit": unit,
                    "status": _map_order_status(status_code, filled),
                    "price_type": _price_type_label(str(raw.get("price_type") or "")),
                    "time_in_force": str(raw.get("time_in_force") or ""),
                    "octype": _octype_label(str(raw.get("order_type") or "")),
                    "market_type": mkt,
                    "session": session,
                    "time": order_time,
                    "message": str(raw.get("error_message") or ""),
                }
            )
        return out

    def _normalize_broker_fills(
        self,
        raw_rows: list[Any],
        acct: dict[str, Any],
        target_date: Date,
        *,
        market_type_name: str = "",
        allowed_dates: set[Date] | None = None,
    ) -> list[dict[str, Any]]:
        allowed = allowed_dates or {target_date}
        out: list[dict[str, Any]] = []
        is_fut = acct["account_type"] == "F"
        for idx, raw in enumerate(raw_rows):
            if not isinstance(raw, dict):
                continue
            rec_date = _parse_date_opt(raw.get("date"))
            night = is_fut and "Night" in market_type_name
            if night and rec_date is not None:
                # Keep night fills by when they happened, not the opening-day stamp.
                happened = _actual_futopt_fill_date(
                    rec_date, "afterhours", _extract_hms(raw.get("filled_time") or raw.get("time") or "")
                )
                if happened not in allowed:
                    continue
            elif rec_date is not None and rec_date not in allowed:
                continue
            if is_fut:
                code, sec_type = self._resolve_futopt_code(raw)
                qty = (
                    _safe_float(raw.get("filled_lots"))
                    or _safe_float(raw.get("filled_lot"))
                    or _safe_float(raw.get("lot"))
                    or _safe_float(raw.get("quantity"))
                    or 0.0
                )
                unit = "口"
                session = "afterhours" if "Night" in market_type_name else "regular"
            else:
                code = str(raw.get("stock_no") or raw.get("symbol") or "").strip()
                sec_type = "STK"
                qty = _safe_float(raw.get("filled_qty")) or _safe_float(raw.get("quantity")) or 0.0
                unit = "股"
                session = "regular"

            price = _safe_float(raw.get("filled_price")) or _safe_float(raw.get("filled_avg_price")) or 0.0
            if not code or qty <= 0 or price <= 0:
                continue
            raw_filled_no = str(raw.get("filled_no") or "").strip()
            filled_no = raw_filled_no if raw_filled_no.strip("0") else ""
            order_no = str(raw.get("order_no") or "")
            time_str = _extract_hms(raw.get("filled_time") or raw.get("time") or "")
            actual_date = _actual_futopt_fill_date(rec_date, session, time_str)
            out.append(
                {
                    "id": f"{acct['account_key']}:{market_type_name or 'STK'}:{filled_no or order_no or idx}:{idx}",
                    "dedupe_key": (actual_date, market_type_name, code, order_no, filled_no, time_str, qty, price)
                    if filled_no else None,
                    "account_key": acct["account_key"],
                    "anonymized_account": acct["anonymized_label"],
                    "date": actual_date.isoformat() if actual_date else target_date.isoformat(),
                    "code": code,
                    "security_type": sec_type,
                    "side": str(raw.get("buy_sell") or ""),
                    "price": price,
                    "quantity": qty,
                    "unit": unit,
                    "octype": _octype_label(str(raw.get("order_type") or "")),
                    "session": session,
                    "time": time_str,
                    "filled_no": filled_no,
                    "order_no": order_no,
                    "fee": None,
                    "tax": None,
                }
            )
        return out

    def _fetch_broker_data(
        self,
        accounts: list[dict[str, Any]],
        target_date: Date,
        today: Date,
        start_date: Date | None = None,
    ) -> dict[str, Any]:
        """Read orders, fills and accounting rows for ``start_date``..``target_date`` (one day when no start is given)."""
        start_date = start_date or target_date
        multi_day = start_date < target_date
        range_dates = set(_range_days(start_date, target_date))
        is_today = target_date == today
        yyyymmdd = target_date.strftime("%Y%m%d")
        start_ymd = start_date.strftime("%Y%m%d")
        yesterday = today - timedelta(days=1)
        yesterday_ymd = yesterday.strftime("%Y%m%d")
        days_ago = (today - target_date).days
        active_td = _active_taifex_trading_date(self.clock()) if is_today else today
        include_active_night = is_today and active_td > today
        fut_allowed_dates = range_dates | {active_td} if include_active_night else range_dates
        night_end_ymd = active_td.strftime("%Y%m%d") if include_active_night else yyyymmdd
        night_start_ymd = (start_date - timedelta(days=1)).strftime("%Y%m%d")
        fut_night_notice_added = False

        orders: list[dict[str, Any]] = []
        fills: list[dict[str, Any]] = []
        close_records: list[dict[str, Any]] = []
        realized_rows: list[dict[str, Any]] = []
        positions: list[dict[str, Any]] = []
        equities: list[dict[str, Any]] = []
        warnings: list[str] = []
        section_status: dict[str, str] = {}

        sdk = self.broker.sdk
        if sdk is None:
            raise TradeReviewError(400, "富邦尚未連線，請確認連線狀態後重試")

        for acct in accounts:
            raw_acct = acct["raw"]
            acct_key = acct["account_key"]
            is_fut = acct["account_type"] == "F"

            if is_fut:
                if include_active_night and not fut_night_notice_added:
                    fut_night_notice_added = True
                    warnings.append(f"目前已進入夜盤時段，已同步納入帳務日 {active_td.isoformat()} 之夜盤資料。")

                # 1. Orders
                if is_today:
                    try:
                        raw_orders = self._read_sdk(sdk.futopt.get_order_results, raw_acct)
                        norm_orders = self._normalize_broker_orders(
                            raw_orders,
                            acct,
                            target_date,
                            allowed_dates=fut_allowed_dates,
                        )
                        orders.extend(norm_orders)
                        section_status[f"{acct_key}:orders"] = "ok" if norm_orders else "empty"
                    except Exception as exc:
                        section_status[f"{acct_key}:orders"] = "error"
                        warnings.append(f"{acct['anonymized_label']} 當日委託查詢失敗：{exc}")
                    if multi_day:
                        # 當日委託只有今天；昨天的另外從委託歷史補
                        try:
                            raw_orders = self._read_sdk(sdk.futopt.order_history, raw_acct, yesterday_ymd, yesterday_ymd)
                            # 當日委託與委託歷史可能回傳同一筆（例如昨晚夜盤），依 id 只留一筆
                            seen_ids = {o["id"] for o in orders}
                            norm_orders = [
                                o
                                for o in self._normalize_broker_orders(raw_orders, acct, yesterday, allowed_dates=range_dates)
                                if o["id"] not in seen_ids
                            ]
                            orders.extend(norm_orders)
                            if norm_orders and section_status.get(f"{acct_key}:orders") == "empty":
                                section_status[f"{acct_key}:orders"] = "ok"
                        except Exception as exc:
                            section_status[f"{acct_key}:orders"] = "partial"
                            warnings.append(f"{acct['anonymized_label']} 歷史委託查詢失敗：{exc}")
                elif days_ago <= 1:
                    try:
                        raw_orders = self._read_sdk(sdk.futopt.order_history, raw_acct, yyyymmdd, yyyymmdd)
                        norm_orders = self._normalize_broker_orders(raw_orders, acct, target_date)
                        orders.extend(norm_orders)
                        section_status[f"{acct_key}:orders"] = "ok" if norm_orders else "empty"
                    except Exception as exc:
                        section_status[f"{acct_key}:orders"] = "error"
                        warnings.append(f"{acct['anonymized_label']} 歷史委託查詢失敗：{exc}")
                else:
                    section_status[f"{acct_key}:orders"] = "unavailable"
                    warnings.append(f"{acct['anonymized_label']} 期權委託歷史僅支援最近兩日，{target_date.isoformat()} 僅查詢成交與平倉紀錄。")
                if multi_day and days_ago <= 1 and start_date < yesterday:
                    warnings.append(
                        f"{acct['anonymized_label']} 期權委託歷史僅支援最近兩日，{yesterday.isoformat()} 之前僅查詢成交與平倉紀錄。"
                    )

                # 2. Filled history (iterate distinct market types, deduplicate)
                deduped: dict[tuple[Any, ...], dict[str, Any]] = {}
                fill_errors: list[str] = []
                skipped_spreads = 0
                for mt_name in ("Future", "FutureNight", "Option", "OptionNight"):
                    try:
                        mt_const = self._futopt_market_type(mt_name)
                        is_night_mkt = "Night" in mt_name
                        row_allowed = fut_allowed_dates if is_night_mkt else range_dates
                        if is_night_mkt:
                            # Fubon stamps night fills with the session's opening day, so
                            # this morning's 00:00–05:00 fills carry yesterday's date.
                            try:
                                raw_fills = self._read_sdk(
                                    sdk.futopt.filled_history, raw_acct, mt_const, night_start_ymd, night_end_ymd
                                )
                            except ValueError:
                                if night_end_ymd == yyyymmdd:
                                    raise
                                raw_fills = self._read_sdk(
                                    sdk.futopt.filled_history, raw_acct, mt_const, night_start_ymd, yyyymmdd
                                )
                        else:
                            raw_fills = self._read_sdk(
                                sdk.futopt.filled_history, raw_acct, mt_const, start_ymd, yyyymmdd
                            )
                        spreads = [row for row in raw_fills if isinstance(row, dict) and row.get("symbol_leg2")]
                        skipped_spreads += len(spreads)
                        for item in self._normalize_broker_fills(
                            [row for row in raw_fills if not isinstance(row, dict) or not row.get("symbol_leg2")],
                            acct,
                            target_date,
                            market_type_name=mt_name,
                            allowed_dates=row_allowed,
                        ):
                            dkey = item.pop("dedupe_key") or (item["id"],)
                            deduped.setdefault(dkey, item)
                    except Exception as exc:
                        fill_errors.append(f"{mt_name}: {exc}")
                fills.extend(deduped.values())
                history_notice = _futopt_fill_history_notice(start_date, today)
                if history_notice:
                    warnings.append(f"{acct['anonymized_label']} {history_notice}")
                if deduped:
                    section_status[f"{acct_key}:fills"] = "partial" if fill_errors else "ok"
                elif fill_errors:
                    section_status[f"{acct_key}:fills"] = "error"
                else:
                    section_status[f"{acct_key}:fills"] = "unavailable" if history_notice else "empty"
                if fill_errors:
                    warnings.append(f"{acct['anonymized_label']} 部分成交查詢失敗：{'；'.join(fill_errors)}")
                if skipped_spreads:
                    warnings.append(f"{acct['anonymized_label']} 已略過 {skipped_spreads} 筆複式成交，避免以單腳估算損益。")

                # 3. Close position record (fees & taxes)
                try:
                    if include_active_night:
                        try:
                            raw_closes = self._read_sdk(
                                sdk.futopt_accounting.close_position_record, raw_acct, start_ymd, night_end_ymd
                            )
                        except ValueError:
                            raw_closes = self._read_sdk(
                                sdk.futopt_accounting.close_position_record, raw_acct, start_ymd, yyyymmdd
                            )
                    else:
                        raw_closes = self._read_sdk(
                            sdk.futopt_accounting.close_position_record, raw_acct, start_ymd, yyyymmdd
                        )
                    parsed_closes = 0
                    for row in raw_closes:
                        if not isinstance(row, dict):
                            continue
                        rec_date = _parse_date_opt(row.get("date"))
                        if rec_date is not None and rec_date not in fut_allowed_dates:
                            continue
                        code, sec_type = self._resolve_futopt_code(row)
                        close_records.append(
                            {
                                "account_key": acct_key,
                                "anonymized_account": acct["anonymized_label"],
                                "code": code,
                                "security_type": sec_type,
                                "side": str(row.get("buy_sell") or ""),
                                "price": _safe_float(row.get("price")),
                                "quantity": _safe_float(row.get("orig_lots")),
                                "fee": _safe_float(row.get("transaction_fee")),
                                "tax": _safe_float(row.get("tax")),
                            }
                        )
                        parsed_closes += 1
                    section_status[f"{acct_key}:close_records"] = "ok" if parsed_closes else "empty"
                except Exception as exc:
                    section_status[f"{acct_key}:close_records"] = "error"
                    warnings.append(f"{acct['anonymized_label']} 平倉紀錄查詢失敗：{exc}")

                # 4. Today-only live positions & margin equity
                if is_today:
                    try:
                        raw_pos = self._read_sdk(sdk.futopt_accounting.query_single_position, raw_acct)
                        added_pos = 0
                        for row in raw_pos:
                            if not isinstance(row, dict):
                                continue
                            qty = _safe_int(row.get("tradable_lot"))
                            if qty is None:
                                qty = _safe_int(row.get("orig_lots")) or 0
                            if qty == 0:
                                continue
                            code, sec_type = self._resolve_futopt_code(row)
                            positions.append(
                                {
                                    "account_key": acct_key,
                                    "anonymized_account": acct["anonymized_label"],
                                    "code": code,
                                    "security_type": sec_type,
                                    "direction": str(row.get("buy_sell") or ""),
                                    "quantity": abs(qty),
                                    "unit": "口",
                                    "cost_price": _safe_float(row.get("price")) or 0.0,
                                    "market_price": _safe_float(row.get("market_price")),
                                    "unrealized_pnl": _safe_float(row.get("profit_or_loss")),
                                }
                            )
                            added_pos += 1
                        section_status[f"{acct_key}:positions"] = "ok" if added_pos else "empty"
                    except Exception as exc:
                        section_status[f"{acct_key}:positions"] = "error"
                        warnings.append(f"{acct['anonymized_label']} 期貨持倉查詢失敗：{exc}")

                    try:
                        raw_eq = self._read_sdk(sdk.futopt_accounting.query_margin_equity, raw_acct)
                        eq_rows = [raw_eq] if isinstance(raw_eq, dict) else (raw_eq if isinstance(raw_eq, list) else [])
                        by_currency = {r.get("currency"): r for r in eq_rows if isinstance(r, dict)}
                        eq_row = by_currency.get("NTD") or by_currency.get("TWD")
                        if eq_row:
                            equities.append(
                                {
                                    "account_key": acct_key,
                                    "anonymized_account": acct["anonymized_label"],
                                    "account_type": "F",
                                    "today_equity": _safe_float(eq_row.get("today_equity")),
                                    "yesterday_equity": _safe_float(eq_row.get("yesterday_equity")),
                                    "available_margin": _safe_float(eq_row.get("available_margin")),
                                    "initial_margin": _safe_float(eq_row.get("initial_margin")),
                                    "maintenance_margin": _safe_float(eq_row.get("maintenance_margin")),
                                    "risk_index": _safe_float(eq_row.get("risk_index")),
                                    "fut_realized_pnl": _safe_float(eq_row.get("fut_realized_pnl")),
                                    "fut_unrealized_pnl": _safe_float(eq_row.get("fut_unrealized_pnl")),
                                    "opt_pnl": _safe_float(eq_row.get("opt_pnl")),
                                    "today_trading_fee": _safe_float(eq_row.get("today_trading_fee")),
                                    "today_trading_tax": _safe_float(eq_row.get("today_trading_tax")),
                                    "buy_lot": _safe_int(eq_row.get("buy_lot")),
                                    "sell_lot": _safe_int(eq_row.get("sell_lot")),
                                }
                            )
                            section_status[f"{acct_key}:equity"] = "ok"
                        else:
                            section_status[f"{acct_key}:equity"] = "empty"
                    except Exception as exc:
                        section_status[f"{acct_key}:equity"] = "error"
                        warnings.append(f"{acct['anonymized_label']} 期貨權益查詢失敗：{exc}")
                else:
                    section_status[f"{acct_key}:positions"] = "unavailable"
                    section_status[f"{acct_key}:equity"] = "unavailable"

            else:
                # Stock account ('S')
                if is_today:
                    try:
                        raw_orders = self._read_sdk(sdk.stock.get_order_results, raw_acct)
                        norm_orders = self._normalize_broker_orders(raw_orders, acct, target_date)
                        orders.extend(norm_orders)
                        section_status[f"{acct_key}:orders"] = "ok" if norm_orders else "empty"
                    except Exception as exc:
                        section_status[f"{acct_key}:orders"] = "error"
                        warnings.append(f"{acct['anonymized_label']} 當日委託查詢失敗：{exc}")
                    if multi_day:
                        try:
                            raw_orders = self._read_stock_history(sdk.stock.order_history, raw_acct, start_date, yesterday)
                            # 當日委託與委託歷史可能回傳同一筆（例如昨晚夜盤），依 id 只留一筆
                            seen_ids = {o["id"] for o in orders}
                            norm_orders = [
                                o
                                for o in self._normalize_broker_orders(raw_orders, acct, yesterday, allowed_dates=range_dates)
                                if o["id"] not in seen_ids
                            ]
                            orders.extend(norm_orders)
                            if norm_orders and section_status.get(f"{acct_key}:orders") == "empty":
                                section_status[f"{acct_key}:orders"] = "ok"
                        except Exception as exc:
                            section_status[f"{acct_key}:orders"] = "partial"
                            warnings.append(f"{acct['anonymized_label']} 歷史委託查詢失敗：{exc}")
                else:
                    try:
                        raw_orders = self._read_stock_history(sdk.stock.order_history, raw_acct, start_date, target_date)
                        norm_orders = self._normalize_broker_orders(raw_orders, acct, target_date, allowed_dates=range_dates)
                        orders.extend(norm_orders)
                        section_status[f"{acct_key}:orders"] = "ok" if norm_orders else "empty"
                    except Exception as exc:
                        section_status[f"{acct_key}:orders"] = "error"
                        warnings.append(f"{acct['anonymized_label']} 歷史委託查詢失敗：{exc}")

                try:
                    raw_fills = self._read_stock_history(sdk.stock.filled_history, raw_acct, start_date, target_date)
                    norm_fills = self._normalize_broker_fills(raw_fills, acct, target_date, allowed_dates=range_dates)
                    for item in norm_fills:
                        item.pop("dedupe_key", None)
                    fills.extend(norm_fills)
                    section_status[f"{acct_key}:fills"] = "ok" if norm_fills else "empty"
                except Exception as exc:
                    section_status[f"{acct_key}:fills"] = "error"
                    warnings.append(f"{acct['anonymized_label']} 成交明細查詢失敗：{exc}")

                try:
                    raw_realized = self._read_sdk(sdk.accounting.realized_gains_and_loses, raw_acct)
                    matched_realized = 0
                    for row in raw_realized:
                        if not isinstance(row, dict):
                            continue
                        rec_date = _parse_date_opt(row.get("date"))
                        if rec_date not in range_dates:
                            continue
                        profit = _safe_float(row.get("realized_profit")) or 0.0
                        loss = _safe_float(row.get("realized_loss")) or 0.0
                        realized_rows.append(
                            {
                                "account_key": acct_key,
                                "anonymized_account": acct["anonymized_label"],
                                "code": str(row.get("stock_no") or "").strip(),
                                "quantity": _safe_float(row.get("filled_qty")),
                                "price": _safe_float(row.get("filled_price")),
                                "pnl": round(profit - loss, 2),
                            }
                        )
                        matched_realized += 1
                    section_status[f"{acct_key}:realized"] = "ok" if matched_realized else "empty"
                except Exception as exc:
                    section_status[f"{acct_key}:realized"] = "error"
                    warnings.append(f"{acct['anonymized_label']} 證券已實現損益查詢失敗：{exc}")

                if is_today:
                    try:
                        raw_pos = self._read_sdk(sdk.accounting.unrealized_gains_and_loses, raw_acct)
                        added_pos = 0
                        for row in raw_pos:
                            if not isinstance(row, dict):
                                continue
                            qty = _safe_int(row.get("today_qty")) or 0
                            if qty == 0:
                                continue
                            code = str(row.get("stock_no") or "").strip()
                            profit = _safe_float(row.get("unrealized_profit")) or 0.0
                            loss = abs(_safe_float(row.get("unrealized_loss")) or 0.0)
                            positions.append(
                                {
                                    "account_key": acct_key,
                                    "anonymized_account": acct["anonymized_label"],
                                    "code": code,
                                    "security_type": "STK",
                                    "direction": "Sell" if qty < 0 or str(row.get("buy_sell")) == "Sell" else "Buy",
                                    "quantity": abs(qty),
                                    "unit": "股",
                                    "cost_price": _safe_float(row.get("cost_price")) or 0.0,
                                    "market_price": None,
                                    "unrealized_pnl": round(profit - loss, 2),
                                }
                            )
                            added_pos += 1
                        section_status[f"{acct_key}:positions"] = "ok" if added_pos else "empty"
                    except Exception as exc:
                        section_status[f"{acct_key}:positions"] = "error"
                        warnings.append(f"{acct['anonymized_label']} 證券未實現部位查詢失敗：{exc}")

                    try:
                        raw_bal = self._read_sdk(sdk.accounting.bank_remain, raw_acct, allow_empty=False)
                        if isinstance(raw_bal, dict):
                            bal = _safe_float(raw_bal.get("balance"))
                            equities.append(
                                {
                                    "account_key": acct_key,
                                    "anonymized_account": acct["anonymized_label"],
                                    "account_type": "S",
                                    "balance": bal,
                                }
                            )
                            section_status[f"{acct_key}:equity"] = "ok"
                    except Exception as exc:
                        section_status[f"{acct_key}:equity"] = "unavailable"
                        warnings.append(f"{acct['anonymized_label']} 交割銀行餘額暫時無法查詢：{exc}")
                else:
                    section_status[f"{acct_key}:positions"] = "unavailable"
                    section_status[f"{acct_key}:equity"] = "unavailable"

        if not is_today:
            warnings.append("歷史日期查詢不包含今日即時未平倉部位與帳戶權益。")

        return {
            "orders": orders,
            "fills": fills,
            "close_records": close_records,
            "realized_rows": realized_rows,
            "positions": positions,
            "equities": equities,
            "warnings": warnings,
            "section_status": section_status,
        }

    def _fetch_paper_range(
        self, accounts: list[dict[str, Any]], start_date: Date, target_date: Date, today: Date
    ) -> dict[str, Any]:
        """Merge the local paper book day by day; positions and equity come from the last day."""
        merged: dict[str, Any] | None = None
        rank = {"ok": 3, "error": 2, "empty": 1, "unavailable": 0}
        for day in _range_days(start_date, target_date):
            data = self._fetch_paper_data(accounts, day, today)
            if merged is None:
                merged = data
                continue
            for key in ("orders", "fills"):
                seen = {row["id"] for row in merged[key]}
                merged[key].extend(row for row in data[key] if row["id"] not in seen)
            merged["paper_overviews"].extend(data["paper_overviews"])
            merged["warnings"].extend(w for w in data["warnings"] if w not in merged["warnings"])
            merged["positions"], merged["equities"] = data["positions"], data["equities"]
            for key, status in data["section_status"].items():
                # 持倉與權益只看最後一天；委託與成交只要有一天有資料就算有
                if key.endswith((":positions", ":equity")) or rank.get(status, 0) > rank.get(
                    merged["section_status"].get(key, "unavailable"), 0
                ):
                    merged["section_status"][key] = status
        assert merged is not None
        return merged

    def _fetch_paper_data(self, accounts: list[dict[str, Any]], target_date: Date, today: Date) -> dict[str, Any]:
        is_today = target_date == today
        date_str = target_date.isoformat()
        orders: list[dict[str, Any]] = []
        fills: list[dict[str, Any]] = []
        positions: list[dict[str, Any]] = []
        equities: list[dict[str, Any]] = []
        paper_overviews: list[dict[str, Any]] = []
        warnings: list[str] = []
        section_status: dict[str, str] = {}

        portfolio_data = PortfolioData(self.broker)

        for acct in accounts:
            acct_dict = acct["account_dict"]
            acct_key = acct["account_key"]
            acct_id = acct["account_id"]

            rows = self.broker.paper.order_rows(acct_dict)
            overview = self.broker.paper.overview(acct_id, date_str)
            paper_overviews.append(overview)

            matched_orders = 0
            matched_fills = 0
            for trade in rows:
                contract = trade["contract"]
                order = trade["order"]
                status = trade["status"]
                paper_meta = trade.get("paper") or {}
                deals = status.get("deals") or []

                deals_on_day = [
                    d
                    for d in deals
                    if _safe_float(d.get("ts")) is not None
                    and stamp(float(d["ts"]) * 1_000_000).date() == target_date
                ]
                order_day = str(paper_meta.get("day") or "")
                if order_day != date_str and not deals_on_day:
                    continue

                is_stk_common = contract.get("security_type") == "STK" and order.get("order_lot", "Common") == "Common"
                unit = "股" if contract.get("security_type") == "STK" else "口"
                mult_qty = 1000.0 if is_stk_common else 1.0
                order_ts = _safe_float(status.get("order_ts"))
                order_time = stamp(order_ts * 1_000_000).strftime("%H:%M:%S") if order_ts is not None else ""

                orders.append(
                    {
                        "id": order["id"],
                        "account_key": acct_key,
                        "anonymized_account": acct["anonymized_label"],
                        "date": date_str,
                        "code": contract["code"],
                        "security_type": contract.get("security_type", ""),
                        "side": order["action"],
                        "price": _safe_float(status.get("modified_price")) or _safe_float(order.get("price")) or 0.0,
                        "quantity": (float(order["quantity"]) * mult_qty),
                        "filled_quantity": (float(status.get("deal_quantity", 0)) * mult_qty),
                        "cancel_quantity": (float(status.get("cancel_quantity", 0)) * mult_qty),
                        "unit": unit,
                        "status": status.get("status", ""),
                        "price_type": order.get("price_type", ""),
                        "time_in_force": order.get("order_type", ""),
                        "octype": order.get("octype", "Auto"),
                        "market_type": contract.get("security_type", ""),
                        "session": "regular",
                        "time": order_time,
                        "message": str(status.get("msg") or ""),
                    }
                )
                matched_orders += 1

                for deal in deals_on_day:
                    dt = stamp(float(deal["ts"]) * 1_000_000)
                    fills.append(
                        {
                            "id": f"{order['id']}:{deal.get('seq', matched_fills)}",
                            "account_key": acct_key,
                            "anonymized_account": acct["anonymized_label"],
                            "date": dt.date().isoformat(),
                            "code": contract["code"],
                            "security_type": contract.get("security_type", ""),
                            "side": order["action"],
                            "price": float(deal["price"]),
                            "quantity": float(deal["quantity"]) * mult_qty,
                            "unit": unit,
                            "octype": order.get("octype", "Auto"),
                            "session": "regular",
                            "time": dt.strftime("%H:%M:%S"),
                            "ts": float(deal["ts"]),
                            "filled_no": str(deal.get("seq") or ""),
                            "order_no": str(order.get("ordno") or order["id"]),
                            "fee": _safe_float(deal.get("fee")),
                            "tax": _safe_float(deal.get("tax")),
                        }
                    )
                    matched_fills += 1

            section_status[f"{acct_key}:orders"] = "ok" if matched_orders else "empty"
            section_status[f"{acct_key}:fills"] = "ok" if matched_fills else "empty"

            if is_today:
                try:
                    pos_rows = self.broker.paper.position_rows(acct_dict, self.broker.quote)
                    for pos in pos_rows:
                        sec = self.broker.catalog.get(pos["code"], {}).get("security_type") or (
                            "STK" if acct["account_type"] == "S" else "FUT"
                        )
                        positions.append(
                            {
                                "account_key": acct_key,
                                "anonymized_account": acct["anonymized_label"],
                                "code": pos["code"],
                                "security_type": sec,
                                "direction": pos["direction"],
                                "quantity": pos["quantity"],
                                "unit": "股" if sec == "STK" else "口",
                                "cost_price": pos["price"],
                                "market_price": pos["last_price"],
                                "unrealized_pnl": pos["pnl"],
                            }
                        )
                    section_status[f"{acct_key}:positions"] = "ok" if pos_rows else "empty"
                except Exception as exc:
                    section_status[f"{acct_key}:positions"] = "error"
                    warnings.append(f"{acct['anonymized_label']} 未實現持倉估算失敗：{exc}")
            else:
                section_status[f"{acct_key}:positions"] = "unavailable"

            try:
                # Validate realized ledger consistency using PortfolioData
                portfolio_data.profit_loss(acct_dict, target_date.isoformat(), target_date.isoformat())
            except FeatureUnavailable as exc:
                warnings.append(f"{acct['anonymized_label']}：{exc}")
            except Exception:
                pass

            if is_today:
                if acct["account_type"] == "F":
                    lifetime = self.broker.paper.overview(acct_id)
                    cash = 1_000_000.0 + float(lifetime["realizedNet"])
                    unreal = sum(float(p["unrealized_pnl"] or 0.0) for p in positions if p["account_key"] == acct_key)
                    equities.append(
                        {
                            "account_key": acct_key,
                            "anonymized_account": acct["anonymized_label"],
                            "account_type": "F",
                            "today_equity": cash + unreal,
                            "yesterday_equity": cash - float(overview["realizedNet"]),
                            "available_margin": cash + unreal,
                            "initial_margin": 0.0,
                            "maintenance_margin": 0.0,
                            "risk_index": None,
                            "fut_realized_pnl": float(overview["realizedNet"]),
                            "fut_unrealized_pnl": unreal,
                            "opt_pnl": 0.0,
                            "today_trading_fee": float(overview["fee"]),
                            "today_trading_tax": float(overview["tax"]),
                        }
                    )
                else:
                    lifetime = self.broker.paper.overview(acct_id)
                    equities.append(
                        {
                            "account_key": acct_key,
                            "anonymized_account": acct["anonymized_label"],
                            "account_type": "S",
                            "balance": 1_000_000.0 + float(lifetime["realizedNet"]),
                        }
                    )

        return {
            "orders": orders,
            "fills": fills,
            "close_records": [],
            "realized_rows": [],
            "positions": positions,
            "equities": equities,
            "paper_overviews": paper_overviews,
            "warnings": warnings,
            "section_status": section_status,
        }

    def _enrich_market_context(
        self,
        fills: list[dict[str, Any]],
        traded_symbols: list[str],
        target_date: Date,
        warnings: list[str],
        future_products: dict[str, Any] | None = None,
        start_date: Date | None = None,
    ) -> list[dict[str, Any]]:
        if not fills or not traded_symbols:
            return []
        start_date = start_date or target_date

        sec_by_code = {f["code"]: f.get("security_type", "FUT") for f in fills if f.get("code")}
        start_str = (start_date - timedelta(days=3)).isoformat()
        end_day = max((target_date, *(_parse_date_opt(f.get("date")) or target_date for f in fills)))
        # 期貨夜盤歷史記在下一個交易日底下：有夜盤成交時往後多抓幾天（跨週末、連假），
        # 午夜前的夜盤成交才拿得到 K 線（broker 會再截到今天為止）
        if any(f.get("session") == "afterhours" for f in fills):
            end_day += timedelta(days=4)
        end_str = end_day.isoformat()
        market_context: list[dict[str, Any]] = []

        with self.broker.lock:
            catalog_snapshot = dict(self.broker.catalog)

        for code in traded_symbols[:4]:
            sec_type = sec_by_code.get(code, "FUT")
            if sec_type == "OPT":
                continue
            try:
                raw_kbars = self.broker.kbars(
                    {"code": code, "security_type": sec_type},
                    start_str,
                    end_str,
                    all_sessions=True,
                    timeframe=5,
                )
            except Exception as exc:
                warnings.append(f"{code} 5 分 K 脈絡取得失敗（已略過）：{exc}")
                continue

            datetimes = raw_kbars.get("datetime") or []
            opens = raw_kbars.get("Open") or []
            highs = raw_kbars.get("High") or []
            lows = raw_kbars.get("Low") or []
            closes = raw_kbars.get("Close") or []
            bars: list[dict[str, Any]] = []
            for dt_raw, o, h, l, c in zip(datetimes, opens, highs, lows, closes):
                dt = stamp(dt_raw)
                bars.append({"dt": dt, "ts": dt.timestamp(), "open": float(o), "high": float(h), "low": float(l), "close": float(c)})

            if not bars:
                continue

            bars.sort(key=lambda bar: bar["ts"])
            bars_by_time = {bar["ts"]: bar for bar in bars}
            day_bars = [b for b in bars if start_date <= b["dt"].date() <= target_date]
            if day_bars:
                day_high = max(b["high"] for b in day_bars)
                day_low = min(b["low"] for b in day_bars)
                market_context.append({
                    "code": code,
                    "security_type": sec_type,
                    "bar_count": len(day_bars),
                    "day_open": day_bars[0]["open"],
                    "day_high": day_high,
                    "day_low": day_low,
                    "day_close": day_bars[-1]["close"],
                    "day_range": round(day_high - day_low, 4),
                    "multiplier": _infer_multiplier(code, sec_type, catalog_snapshot, future_products=future_products),
                })

            for fill in fills:
                if fill.get("code") != code:
                    continue
                fill_at = _fill_datetime(fill, target_date)
                position = (
                    _intraday_position_at_fill(bars, fill_at, float(fill["price"]), sec_type)
                    if fill_at is not None else None
                )
                if position is not None:
                    fill.update(position)
                idx = _match_bar_index(bars, fill, target_date)
                if idx is not None:
                    sign = 1.0 if fill.get("side") == "Buy" else -1.0
                    fill_price = float(fill["price"])
                    for minutes in (15, 30):
                        later = bars_by_time.get(bars[idx]["ts"] + minutes * 60)
                        if later is not None:
                            fill[f"after_{minutes}m_move"] = round((later["close"] - fill_price) * sign, 4)

        return market_context

    def daily_summary(self, req: DailyTradeSummaryRequest) -> dict[str, Any]:
        today = self.clock().date()
        target_date = req.date or today
        if target_date > today:
            raise ValueError("查詢日期不可晚於今日")
        start_date = req.start_date or target_date
        if start_date > target_date:
            raise ValueError("起日不可晚於迄日")
        if (target_date - start_date).days >= MAX_REVIEW_RANGE_DAYS:
            raise ValueError(f"一次最多檢討 {MAX_REVIEW_RANGE_DAYS} 天")
        if req.source == "broker" and (today - start_date).days > 365:
            raise ValueError("單次查詢日期不可早於一年前")
        multi_day = start_date < target_date

        acct_key_filter = (
            f"{req.account.account_type}:{req.account.broker_id}:{req.account.account_id}"
            if req.account is not None
            else "ALL"
        )
        cache_key = (
            self.broker.instance_id,
            req.source,
            f"{start_date.isoformat()}~{target_date.isoformat()}",
            acct_key_filter,
            req.include_market_context,
            _futopt_cost(req),
        )
        if not req.refresh:
            with self._cache_lock:
                cached = self._cache.get(cache_key)
                if cached and time.monotonic() - cached[0] < _SNAPSHOT_CACHE_TTL:
                    return deepcopy(cached[1])

        resolved_accounts, account_scope = self._resolve_accounts(req.source, req.account)
        raw_data = (
            self._fetch_broker_data(resolved_accounts, target_date, today, start_date)
            if req.source == "broker"
            else self._fetch_paper_range(resolved_accounts, start_date, target_date, today)
        )

        with self.broker.lock:
            catalog_snapshot = deepcopy(self.broker.catalog)

        fills = sorted(raw_data["fills"], key=_multi_day_sort_key)
        orders = raw_data["orders"]
        future_products = _load_future_products(self.broker) if any(f.get("security_type") == "FUT" for f in fills) else {}
        pnl_basis: Literal["paper_exact", "intraday_fifo_estimate"] = (
            "paper_exact" if req.source == "paper" else "intraday_fifo_estimate"
        )
        round_trips, unmatched_count = _compute_round_trips(
            fills,
            catalog_snapshot,
            pnl_basis=pnl_basis,
            future_products=future_products,
            sort_key=_multi_day_sort_key,
        )
        metrics = _build_metrics(
            source=req.source,
            target_date=target_date,
            is_today=(target_date == today),
            single_day=not multi_day,
            orders=orders,
            fills=fills,
            round_trips=round_trips,
            unmatched_fills_count=unmatched_count,
            close_records=raw_data["close_records"],
            realized_rows=raw_data["realized_rows"],
            positions=raw_data["positions"],
            equities=raw_data["equities"],
            paper_overviews=raw_data.get("paper_overviews", []),
            cost=_futopt_cost(req) if req.source == "broker" else None,
        )

        warnings = list(raw_data["warnings"])
        market_context: list[dict[str, Any]] = []
        if req.include_market_context and fills:
            market_context = self._enrich_market_context(
                fills,
                metrics["traded_symbols"],
                target_date,
                warnings,
                future_products=future_products,
                start_date=start_date,
            )

        public_accounts = [
            {
                "account_type": a["account_type"],
                "broker_id": a["broker_id"],
                "account_id": a["account_id"],
                "label": a["label"],
                "anonymized_label": a["anonymized_label"],
            }
            for a in resolved_accounts
        ]

        if multi_day and req.source == "broker":
            # 多日時券商只有股票的已實現損益；範圍內有期權帳戶時不拿它當整段期間的損益
            if any(a["account_type"] == "F" for a in resolved_accounts):
                metrics["authoritative_realized_pnl"] = None
            if metrics["authoritative_realized_pnl"] is None:
                warnings.append("多日檢討沒有券商的期間已實現損益，損益以成交 FIFO 配對估算，期初已有的部位平倉不會計入。")
        elif req.source == "broker" and any(f.get("security_type") in {"FUT", "OPT"} for f in fills):
            # 有期權成交時與帳務的「期權配對損益」同一種算法：一律用成交配對估算。
            # 券商權益的期貨已實現跟著帳務日走（夜盤開始後只剩夜盤），範圍和這裡列的成交不一致
            metrics["authoritative_realized_pnl"] = None
            if target_date == today and _active_taifex_trading_date(self.clock()) > today:
                for eq in raw_data["equities"]:
                    if eq.get("account_type") == "F":
                        eq["fut_realized_night_only"] = True
        snapshot = {
            "date": target_date.isoformat(),
            "start_date": start_date.isoformat(),
            "is_today": target_date == today,
            "source": req.source,
            "mode": self.broker.config.mode,
            "read_only": not self.broker.config.broker_orders,
            "account_scope": account_scope,
            "accounts": public_accounts,
            "metrics": metrics,
            "orders": orders,
            "fills": fills,
            "round_trips": round_trips,
            "close_records": raw_data["close_records"],
            "realized_rows": raw_data["realized_rows"],
            "positions": raw_data["positions"],
            "equities": raw_data["equities"],
            "market_context": market_context,
            "warnings": warnings,
            "section_status": raw_data["section_status"],
            "fetched_at": self.clock().isoformat(),
        }

        with self._cache_lock:
            if len(self._cache) >= 24:
                self._cache.pop(next(iter(self._cache)))
            self._cache[cache_key] = (time.monotonic(), deepcopy(snapshot))
        return snapshot

    async def analyze(self, req: TradeReviewRequest) -> dict[str, Any]:
        summary_req = DailyTradeSummaryRequest(
            date=req.date,
            start_date=req.start_date,
            source=req.source,
            account=req.account,
            include_market_context=req.include_market_context,
            refresh=False,
            fee_per_lot=req.fee_per_lot,
            fee_micro_per_lot=req.fee_micro_per_lot,
            fee_stock_per_lot=req.fee_stock_per_lot,
            fee_index_per_lot=req.fee_index_per_lot,
            tax_rate_pct=req.tax_rate_pct,
        )
        snapshot = await asyncio.to_thread(self.daily_summary, summary_req)

        has_activity = any(
            snapshot[k]
            for k in ("orders", "fills", "close_records", "realized_rows", "positions")
        )
        if not has_activity:
            raise TradeReviewError(
                400,
                f"{_period_label(snapshot)} 查無任何委託、成交或持倉資料，無法進行交易檢討",
            )

        system_prompt, user_prompt = build_trade_review_prompt(
            snapshot,
            focus=req.focus,
            user_notes=req.user_notes,
        )
        try:
            ai_res = await self.analyzer.run_text_prompt(
                provider=req.provider,
                model=req.model,
                effort=req.effort,
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                temperature=0.2,
            )
        except ChartAnalysisError as exc:
            raise TradeReviewError(exc.status_code, _sanitize_error_text(exc.detail)) from exc

        structured, analysis = extract_trade_review_response(ai_res["raw_text"])
        if not structured and not analysis:
            raise TradeReviewError(502, "AI 未回傳交易檢討內容，請重試")

        record = {
            "id": uuid.uuid4().hex,
            "date": snapshot["date"],
            "start_date": snapshot["start_date"],
            "source": snapshot["source"],
            "mode": snapshot["mode"],
            "read_only": snapshot["read_only"],
            "account_scope": snapshot["account_scope"],
            "focus": req.focus,
            "user_notes": req.user_notes.strip(),
            "provider": ai_res["provider"],
            "provider_label": ai_res["provider_label"],
            "model": ai_res["model"],
            "duration_seconds": ai_res["duration_seconds"],
            "generated_at": self.clock().isoformat(),
            "usage": ai_res["usage"],
            "review": structured,
            "analysis": analysis,
            "metrics": snapshot["metrics"],
            "warnings": snapshot["warnings"],
            "followups": [],
        }
        if not req.save:
            return public_review(record)
        # 存下送給 AI 的交易資料（已匿名），追問時沿用同一份，不重抓可能已變動的資料
        record["context_prompt"] = user_prompt
        self.store.save(record)
        return public_review(record)

    async def follow_up(self, review_id: str, req: TradeReviewFollowUpRequest) -> dict[str, Any]:
        if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", review_id):
            raise ValueError("無效檢討紀錄識別碼")
        record = self.store.get(review_id)
        if record is None:
            raise TradeReviewError(404, "找不到指定的交易檢討紀錄")
        if not record.get("context_prompt"):
            raise TradeReviewError(409, "這筆檢討建立時沒有保存交易資料，無法追問，請重新產生一份檢討")
        if len(record.get("followups") or []) >= MAX_FOLLOW_UPS:
            raise TradeReviewError(400, f"每筆檢討最多追問 {MAX_FOLLOW_UPS} 次，請重新產生一份檢討")

        # 問題裡若打了帳號，送給 AI、存進紀錄前先遮掉（和檢討時的今日筆記一樣）
        accts = self.accounts()
        question = _redact_accounts(req.question, [*accts["broker_accounts"], *accts["paper_accounts"]])
        system_prompt, user_prompt = build_follow_up_prompt(record, question)
        try:
            ai_res = await self.analyzer.run_text_prompt(
                provider=req.provider,
                model=req.model,
                effort=req.effort,
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                temperature=0.3,
            )
        except ChartAnalysisError as exc:
            raise TradeReviewError(exc.status_code, _sanitize_error_text(exc.detail)) from exc

        answer = str(ai_res.get("raw_text") or "").strip()
        if not answer:
            raise TradeReviewError(502, "AI 未回傳答案，請重試")
        item = {
            "id": uuid.uuid4().hex,
            "question": question,
            "answer": answer,
            "asked_at": self.clock().isoformat(),
            "provider": ai_res["provider"],
            "provider_label": ai_res["provider_label"],
            "model": ai_res["model"],
            "duration_seconds": ai_res["duration_seconds"],
            "usage": ai_res["usage"],
        }
        with self._follow_up_lock:
            latest = self.store.get(review_id)
            if latest is None:
                raise TradeReviewError(404, "交易檢討紀錄已被刪除")
            # 同時送出多題時，前面的檢查可能都通過：寫入前再檢查一次上限
            if len(latest.get("followups") or []) >= MAX_FOLLOW_UPS:
                raise TradeReviewError(400, f"每筆檢討最多追問 {MAX_FOLLOW_UPS} 次，請重新產生一份檢討")
            latest["followups"] = [*(latest.get("followups") or []), item]
            self.store.save(latest)
        return public_review(latest)

    def list_reviews(self, limit: int = 20) -> list[dict[str, Any]]:
        if not 1 <= limit <= 50:
            raise ValueError("檢討紀錄數量上限須為 1–50")
        return [public_review(r) for r in self.store.list_recent(limit)]

    def delete_review(self, review_id: str) -> dict[str, Any]:
        if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", review_id):
            raise ValueError("無效檢討紀錄識別碼")
        # 和追問的寫回共用同一把鎖：追問讀到紀錄後、寫回前被刪掉時，不會被 INSERT OR REPLACE 寫回來
        with self._follow_up_lock:
            deleted = self.store.delete(review_id)
        if not deleted:
            raise TradeReviewError(404, "找不到指定的交易檢討紀錄")
        return {"deleted": True, "id": review_id}
