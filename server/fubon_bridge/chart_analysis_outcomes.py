"""Grade saved chart analyses against the bars that came after them.

Each side of an analysis (long, short) is treated as a trade entered when the
analysis finished: entry is the open of the first one-minute bar after
``generated_at``. The stop is that side's invalidation price, and it is hit only
when a bar of the analysed interval closes beyond it, because the prompt defines
invalidation by closes. The target is the first price in the side's target text
that lies beyond the entry; touching it fills there. A side still open when the
HORIZON_BARS-th bar of the interval closes is marked to market at that close,
so on a random walk the average result is about 0R.

The plans themselves wait for pullbacks or confirmations; this does not
simulate those entry conditions, only the direction, invalidation and target.
"""
from __future__ import annotations

from bisect import bisect_left
from datetime import datetime, time, timedelta
import logging
import math
import re
from typing import Any, Callable, Iterable

from .chart_analysis import TAIPEI_TZ, _interval_minutes

LOG = logging.getLogger(__name__)

METHOD_VERSION = 1
HORIZON_BARS = 20
SIDES = ("long", "short")
RESULTS = ("target", "stop", "open")
FAVORED_SIDE = {"bullish": "long", "bearish": "short"}

SESSION_OPENS = {"FUT": (time(8, 45), time(15, 0)), "STK": (time(9, 0),)}
# Session length from each open. A closing print at or after the end joins the
# session's last bar, as Broker._session_label does for the chart.
SESSION_MINUTES = {"FUT": {time(8, 45): 300, time(15, 0): 840}, "STK": {time(9, 0): 270}}
# The newest bar's interval bar counts as closed only this long after it ends,
# so the feed can publish the interval's last minute first.
CLOSE_GRACE = timedelta(minutes=2)
# Trading minutes per day, used only to size the fetch window.
TRADING_MINUTES = {"FUT": 1140, "FUT_DAY": 300, "STK": 270}
# The Lunar New Year closes the exchanges for about a week.
FETCH_BUFFER_DAYS = 10
MAX_FETCH_DAYS = 62
MAX_FETCHES = 40

# A number further than this from the entry is not a price on this chart.
MAX_TARGET_MOVE = 0.25
# Stops closer than this make R meaningless (a one-tick stop turns noise into ±50R).
MIN_RISK_RATIO = 0.0002
MAX_R = 10.0

_NUMBER = r"\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?"
# Digits next to a colon and a digit are a time of day (13:45, 13：45), and digits
# right after a letter belong to a name such as MA20; neither is a price.
_PRICE = re.compile(
    rf"(?<![\d.A-Za-z])(?<!\d,)(?<!\d[:：])({_NUMBER})"
    rf"(?:\s*[–~～〜\-－−—至到]\s*({_NUMBER}))?(?!\d|[.,]\d|[:：]\d)"
)
# Units mark a number as a timeframe, count, ratio, percentage or moving-average
# length, not a price. 分批、分水嶺、分界 and 根據 are words, not units.
_UNIT = re.compile(r"(?:[A-Za-z%]|\s*(?:ATR|倍|根(?!據)|分(?![批水界])|秒|小時|天|日均|均線|週|個月|年|檔))")
# A number right after these words, or right before 後／才／之上, is the premise
# ("站穩 21,240 後先看 21,310"), not the target. 破 covers 跌破、收破 and 突破.
_PREMISE_BEFORE = re.compile(r"(?:站穩|站上|站回|收回|收上|收下|收在|破|守住|守穩|失守|收盤|前提[為是]?|若|需|確認|受阻)\s*$")
_PREMISE_AFTER = re.compile(r"\s*(?:後|才|之上|之下|以上|以下|上方|下方)")
# So is a number right before the move that must happen there ("21,480 突破後"),
# unless a target word leads it ("上看 21,310 突破再看 21,385").
_PREMISE_MOVE_AFTER = re.compile(r"\s*(?:站穩|站上|站回|突破|跌破|收破|收上|收下|收回|失守|守住|守穩|回踩|不破)")
_TARGET_BEFORE = re.compile(r"(?:看|目標|挑戰)[為是:：]?\s*$")


def parse_target(text: Any, side: str, entry: float) -> float | None:
    """The first price in a target line that lies beyond the entry on this side.

    For a zone such as 1,020–1,030 the edge price reaches first is the target.
    """
    if not isinstance(text, str) or not text.strip() or not entry > 0:
        return None
    clean = text.replace("**", "").replace("`", "")
    for match in _PRICE.finditer(clean):
        before = clean[max(0, match.start() - 8):match.start()]
        if (
            _UNIT.match(clean, match.end())
            or _PREMISE_AFTER.match(clean, match.end())
            or _PREMISE_BEFORE.search(before)
            or (_PREMISE_MOVE_AFTER.match(clean, match.end()) and not _TARGET_BEFORE.search(before))
        ):
            continue
        values = [float(group.replace(",", "")) for group in match.groups() if group]
        if any(value <= 0 or abs(value - entry) > entry * MAX_TARGET_MOVE for value in values):
            continue
        low, high = min(values), max(values)
        if side == "long" and low > entry:
            return low
        if side == "short" and high < entry:
            return high
    return None


def _price(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value) or value <= 0:
        return None
    return float(value)


def pick_stop(levels: Any, side: str, entry: float) -> tuple[float | None, str | None]:
    """The side's invalidation price nearest the entry, or why there is none."""
    prices = [
        price
        for level in (levels if isinstance(levels, list) else [])
        if isinstance(level, dict) and level.get("kind") == "invalidation" and level.get("side") == side
        for price in [_price(level.get("price"))]
        if price is not None
    ]
    if not prices:
        return None, "缺失效價"
    # A stop right at the entry is kept here and then refused as too close.
    beyond = [price for price in prices if (price <= entry if side == "long" else price >= entry)]
    if not beyond:
        return None, "進場時已越過失效價"
    return (max(beyond) if side == "long" else min(beyond)), None


def parse_bars(rows: Iterable[dict], *, day_only: bool) -> list[dict]:
    """One-minute bars keyed by their start time in Taipei, oldest first."""
    bars = []
    for row in rows:
        if day_only and row.get("session") == "afterhours":
            continue
        try:
            at = datetime.fromisoformat(str(row["time"]))
            values = [float(row[key]) for key in ("open", "high", "low", "close")]
        except (KeyError, TypeError, ValueError):
            continue
        if at.tzinfo is None or not all(math.isfinite(v) and v > 0 for v in values):
            continue
        low_high_ok = values[1] >= max(values[0], values[3]) and values[2] <= min(values[0], values[3])
        if not low_high_ok:
            continue
        bars.append({
            "time": at.astimezone(TAIPEI_TZ),
            "open": values[0],
            "high": values[1],
            "low": values[2],
            "close": values[3],
        })
    bars.sort(key=lambda bar: bar["time"])
    return bars


def _session_open(at: datetime, kind: str) -> datetime:
    """The latest scheduled open at or before a session's first bar."""
    opens = SESSION_OPENS[kind]
    for day in (at.date(), at.date() - timedelta(days=1)):
        started = [moment for moment in (datetime.combine(day, t, at.tzinfo) for t in opens) if moment <= at]
        if started:
            return max(started)
    return at


def _session_minutes(opened: datetime, kind: str) -> int:
    return SESSION_MINUTES[kind].get(opened.timetz().replace(tzinfo=None), 1440)


def _bucket(at: datetime, kind: str, minutes: int) -> tuple[datetime, int]:
    opened = _session_open(at, kind)
    elapsed = min(int((at - opened).total_seconds() // 60), _session_minutes(opened, kind) - 1)
    return opened, elapsed // minutes


def closing_flags(bars: list[dict], kind: str, minutes: int, now: datetime, start: int, count: int) -> list[bool]:
    """For bars[start:start + count], whether each is the last one-minute bar of its interval bar.

    Interval bars count from the session open, as the chart's session-aligned
    bars do. The last known bar closes its interval bar only once that bar's
    time, or the session, is over. A quiet market mid-bar does not close it:
    thin stocks can go many minutes without a trade.
    """
    window = bars[start:start + count + 1]
    keys = [_bucket(bar["time"], kind, minutes) for bar in window]
    flags = [keys[index] != keys[index + 1] for index in range(len(window) - 1)]
    if len(window) <= count and window:
        opened, bucket = keys[-1]
        # The session's last bar ends with the session; its closing print is one minute later.
        end = min(opened + timedelta(minutes=minutes * (bucket + 1)),
                  opened + timedelta(minutes=_session_minutes(opened, kind) + 1))
        flags.append(now >= end + CLOSE_GRACE)
    return flags


def _exit(result: str, price: float, bar: dict, entry: float, risk: float, sign: int) -> dict:
    r = max(-MAX_R, min(MAX_R, sign * (price - entry) / risk))
    return {"result": result, "exit": price, "exit_time": bar["time"].isoformat(), "r": round(r, 2)}


def grade_side(
    bars: list[dict],
    flags: list[bool],
    start: int,
    entry: float,
    stop: float,
    target: float,
    side: str,
) -> dict:
    """Walk the bars from the entry until the target, a close past the stop, or the horizon.

    ``flags`` covers bars from ``start`` on, as closing_flags returns it.
    """
    risk = abs(entry - stop)
    sign = 1 if side == "long" else -1
    closes = 0
    for offset, closing in enumerate(flags):
        bar = bars[start + offset]
        if (bar["high"] >= target) if side == "long" else (bar["low"] <= target):
            # A resting limit at the target fills at the open when price gaps through it.
            price = max(bar["open"], target) if side == "long" else min(bar["open"], target)
            return _exit("target", price, bar, entry, risk, sign)
        if not closing:
            continue
        closes += 1
        if (bar["close"] < stop) if side == "long" else (bar["close"] > stop):
            return _exit("stop", bar["close"], bar, entry, risk, sign)
        if closes >= HORIZON_BARS:
            return _exit("open", bar["close"], bar, entry, risk, sign)
    last = bars[start + len(flags) - 1] if flags else bars[start]
    pending = _exit("pending", last["close"], last, entry, risk, sign)
    return pending | {"exit": None, "exit_time": None}


def _skip(reason: str | None, **prices: float | None) -> dict:
    return {
        "result": "skip",
        "reason": reason,
        "target": prices.get("target"),
        "stop": prices.get("stop"),
        "exit": None,
        "exit_time": None,
        "r": None,
    }


def _outcome(status: str, reason: str | None, **fields: Any) -> dict:
    return {
        "v": METHOD_VERSION,
        "status": status,
        "reason": reason,
        "entry": fields.get("entry"),
        "entry_time": fields.get("entry_time"),
        "long": fields.get("long") or _skip(None),
        "short": fields.get("short") or _skip(None),
    }


def prepare(row: dict) -> tuple[dict | None, dict | None]:
    """A grading job for a record, or its final outcome when it cannot be graded."""
    kind = row.get("security_type")
    if kind not in SESSION_OPENS:
        return None, _outcome("ungraded", "只評期貨與股票")
    minutes = _interval_minutes(str(row.get("interval") or ""))
    if minutes is None:
        return None, _outcome("ungraded", "日 K 以上不評分")
    if minutes <= 0:
        return None, _outcome("ungraded", "週期格式錯誤")
    if row.get("historical_view"):
        return None, _outcome("ungraded", "歷史區段的分析不評分")
    summary = row.get("summary")
    if not isinstance(summary, dict):
        return None, _outcome("ungraded", "沒有摘要")
    day_only = kind == "STK" or row.get("session_mode") == "day"
    per_day = TRADING_MINUTES["STK" if kind == "STK" else "FUT_DAY" if day_only else "FUT"]
    trading_days = math.ceil(HORIZON_BARS * minutes / per_day) + 1
    span = math.ceil(trading_days * 7 / 5) + FETCH_BUFFER_DAYS
    try:
        start = datetime.fromisoformat(str(row.get("generated_at") or row.get("created_at") or ""))
        if start.tzinfo is None:
            start = start.replace(tzinfo=TAIPEI_TZ)
        start = start.astimezone(TAIPEI_TZ)
        last = start.date() + timedelta(days=span)
    except (ValueError, OverflowError):
        return None, _outcome("ungraded", "分析時間格式錯誤")
    return {
        "id": row["id"],
        "kind": kind,
        "code": str(row.get("symbol") or ""),
        "minutes": minutes,
        "start": start,
        "day_only": day_only,
        "summary": summary,
        "first": start.date(),
        "last": last,
    }, None


def grade(job: dict, bars: list[dict], *, now: datetime, data_complete: bool) -> dict:
    """Grade both sides of one analysis.

    ``data_complete`` says no more bars will arrive for this window (an expired
    contract, a halted stock); unresolved sides are then closed at the last bar.
    """
    start = bisect_left(bars, job["start"], key=lambda bar: bar["time"])
    if start >= len(bars):
        if data_complete:
            return _outcome("ungraded", "分析之後沒有行情資料")
        return _outcome("pending", "等待分析之後的行情")
    entry = bars[start]["open"]
    # Each interval bar holds at most `minutes` one-minute bars, so this covers the horizon.
    flags = closing_flags(bars, job["kind"], job["minutes"], now, start, (HORIZON_BARS + 1) * job["minutes"] + 1)
    summary = job["summary"]
    sides: dict[str, dict] = {}
    for side in SIDES:
        stop, reason = pick_stop(summary.get("levels"), side, entry)
        target = parse_target(summary.get(f"{side}_target"), side, entry)
        if stop is None:
            sides[side] = _skip(reason, target=target)
        elif target is None:
            sides[side] = _skip("缺目標價", stop=stop)
        elif abs(entry - stop) < entry * MIN_RISK_RATIO:
            sides[side] = _skip("停損距離太近", target=target, stop=stop)
        else:
            graded = grade_side(bars, flags, start, entry, stop, target, side)
            sides[side] = {"reason": None, "target": target, "stop": stop} | graded
    fields = {"entry": entry, "entry_time": bars[start]["time"].isoformat(), **sides}
    graded_sides = [result for result in sides.values() if result["result"] != "skip"]
    if not graded_sides:
        return _outcome("ungraded", "多空兩邊都缺可用的目標價或失效價", **fields)
    if any(result["result"] == "pending" for result in graded_sides):
        if not data_complete:
            return _outcome("pending", None, **fields)
        last = bars[start + len(flags) - 1]
        for side, result in sides.items():
            if result["result"] == "pending":
                sides[side] = result | {"result": "open", "exit": last["close"], "exit_time": last["time"].isoformat()}
        fields |= sides
        return _outcome("final", f"資料不足 {HORIZON_BARS} 根，以最後一根收盤計", **fields)
    return _outcome("final", None, **fields)


def _stats(results: list[dict]) -> dict:
    count = len(results)
    total = sum(result["r"] for result in results)
    return {
        "n": count,
        "target": sum(result["result"] == "target" for result in results),
        "stop": sum(result["result"] == "stop" for result in results),
        "open": sum(result["result"] == "open" for result in results),
        "avg_r": round(total / count, 2) if count else None,
        "sum_r": round(total, 2),
    }


def summarize(items: list[dict]) -> dict:
    """Totals over final outcomes: the side each analysis favoured, the other side, and breakdowns."""
    final = [item for item in items if item["status"] == "final"]
    favored: list[dict] = []
    opposite: list[dict] = []
    by_side: dict[str, list[dict]] = {side: [] for side in SIDES}
    groups: dict[str, dict[str, list[dict]]] = {"focus": {}, "provider": {}, "interval": {}}
    for item in final:
        for side in SIDES:
            if item[side]["result"] in RESULTS:
                by_side[side].append(item[side])
        side = FAVORED_SIDE.get(item["bias"])
        if side is None:
            continue
        other = "short" if side == "long" else "long"
        if item[other]["result"] in RESULTS:
            opposite.append(item[other])
        if item[side]["result"] not in RESULTS:
            continue
        favored.append(item[side])
        keys = {
            "focus": item["focus"],
            "provider": item["provider_label"] or item["provider"],
            "interval": item["interval"],
        }
        for name, key in keys.items():
            groups[name].setdefault(key, []).append(item[side])

    def breakdown(group: dict[str, list[dict]]) -> list[dict]:
        ordered = sorted(group.items(), key=lambda pair: (-len(pair[1]), pair[0]))
        return [{"key": key} | _stats(results) for key, results in ordered]

    return {
        "records": len(items),
        "final": len(final),
        "pending": sum(item["status"] == "pending" for item in items),
        "ungraded": sum(item["status"] == "ungraded" for item in items),
        "favored": _stats(favored),
        "opposite": _stats(opposite),
        "long": _stats(by_side["long"]),
        "short": _stats(by_side["short"]),
        "by_focus": breakdown(groups["focus"]),
        "by_provider": breakdown(groups["provider"]),
        "by_interval": breakdown(groups["interval"]),
    }


def _clusters(jobs: list[dict], today) -> list[tuple[Any, Any, list[dict]]]:
    """Merge overlapping fetch windows of one contract into as few reads as fit MAX_FETCH_DAYS."""
    clusters: list[tuple[Any, Any, list[dict]]] = []
    for job in sorted(jobs, key=lambda item: item["first"]):
        first, last = job["first"], max(job["first"], min(job["last"], today))
        if clusters:
            head, tail, members = clusters[-1]
            merged = max(tail, last)
            if first <= tail + timedelta(days=1) and (merged - head).days <= MAX_FETCH_DAYS:
                clusters[-1] = (head, merged, members + [job])
                continue
        clusters.append((first, last, [job]))
    return clusters


def _item(row: dict, outcome: dict) -> dict:
    return {
        "id": row["id"],
        "created_at": row["created_at"],
        "generated_at": row.get("generated_at") or row["created_at"],
        "symbol": row["symbol"],
        "name": row.get("name") or "",
        "interval": row["interval"],
        "session_mode": row.get("session_mode") or "all",
        "focus": row.get("focus") or "",
        "provider": row.get("provider") or "",
        "provider_label": row.get("provider_label") or "",
        "model": row.get("model") or "",
        "bias": row.get("bias") or "neutral",
        "status": outcome["status"],
        "reason": outcome.get("reason"),
        "entry": outcome.get("entry"),
        "entry_time": outcome.get("entry_time"),
        "long": outcome.get("long") or _skip(None),
        "short": outcome.get("short") or _skip(None),
    }


class ChartAnalysisScorecard:
    """Grade saved analyses, keep the final outcomes, and total them."""

    def __init__(
        self,
        store,
        fetch_bars: Callable[[str, str, str, str], list[dict]],
        *,
        clock: Callable[[], datetime] | None = None,
    ):
        self.store = store
        self.fetch_bars = fetch_bars
        self.clock = clock or (lambda: datetime.now(TAIPEI_TZ))

    def build(self, *, symbol: str | None = None, limit: int = 300) -> dict:
        now = self.clock().astimezone(TAIPEI_TZ)
        today = now.date()
        rows = self.store.scorecard_rows(symbol=symbol, limit=limit)
        outcomes: dict[str, dict] = {}
        finals: dict[str, dict] = {}
        jobs: dict[tuple[str, str], list[dict]] = {}
        for row in rows:
            cached = row.get("outcome")
            if (
                isinstance(cached, dict)
                and cached.get("v") == METHOD_VERSION
                and cached.get("status") in ("final", "ungraded")
            ):
                outcomes[row["id"]] = cached
                continue
            try:
                job, outcome = prepare(row)
            except Exception:
                # One odd record must not take the whole scorecard down; nothing is saved for it.
                LOG.exception("scorecard cannot prepare record %s", row.get("id"))
                outcomes[row["id"]] = _outcome("ungraded", "紀錄格式異常，無法評分")
                continue
            if outcome is not None:
                outcomes[row["id"]] = finals[row["id"]] = outcome
            else:
                jobs.setdefault((job["kind"], job["code"]), []).append(job)

        errors: list[str] = []
        fetches = 0
        for (kind, code), group in jobs.items():
            for first, last, members in _clusters(group, today):
                if fetches >= MAX_FETCHES:
                    for job in members:
                        outcomes[job["id"]] = _outcome("pending", "這次讀取的行情已達上限，稍後再評")
                    continue
                fetches += 1
                message = f"{code}：行情讀取失敗"
                try:
                    raw = self.fetch_bars(kind, code, first.isoformat(), last.isoformat())
                except ValueError as error:
                    # Plain broker ValueErrors are written for the user. Subclasses such as
                    # JSONDecodeError, and anything else, may carry SDK details.
                    if type(error) is ValueError:
                        message = f"{code}：{error}"
                    raw = None
                except Exception:
                    raw = None
                if not isinstance(raw, list):
                    if message not in errors:
                        errors.append(message)
                    for job in members:
                        outcomes[job["id"]] = _outcome("pending", "行情讀取失敗，稍後再評")
                    continue
                parsed = {flag: parse_bars(raw, day_only=flag) for flag in {job["day_only"] for job in members}}
                for job in members:
                    complete = job["last"] < today - timedelta(days=1)
                    try:
                        outcome = grade(job, parsed[job["day_only"]], now=now, data_complete=complete)
                    except Exception:
                        LOG.exception("scorecard cannot grade record %s", job["id"])
                        outcomes[job["id"]] = _outcome("pending", "評分時發生錯誤，稍後再評")
                        continue
                    outcomes[job["id"]] = outcome
                    if outcome["status"] != "pending":
                        finals[job["id"]] = outcome
        if finals:
            self.store.save_outcomes(finals)
        items = [_item(row, outcomes[row["id"]]) for row in rows]
        return {
            "method_version": METHOD_VERSION,
            "horizon_bars": HORIZON_BARS,
            "items": items,
            "summary": summarize(items),
            "errors": errors,
        }
