"""Grade saved chart analyses against the bars that came after them.

Each side of an analysis (long, short) is treated as a trade entered when the
analysis finished: entry is the open of the first one-minute bar after
``generated_at``. The stop is that side's invalidation price, and it is hit only
when a bar of the analysed interval closes beyond it, because the prompt defines
invalidation by closes. The target is the first price in the side's target text
that lies beyond the entry; touching it fills there. A side still open when the
HORIZON_BARS-th bar of the interval closes is marked to market at that close,
so on a random walk the average result is about 0R.

A plan that names its own entry, stop and target prices (``trade_plans`` in the
summary) is graded as written instead. Each side waits for its entry price: it
is entered at the first one-minute bar that trades there, or at that bar's open
when price gaps across it, as an order resting at that price would be. A side
is not entered, and counts in no total, when HORIZON_BARS interval bars close
first or when a bar closes beyond the stop first. Price reaching the target
before the entry cancels nothing: plans do not say so, and their targets are
often a level price is already at. Once entered it is walked like any other
side, from the bar after the entry, with the plan's own stop and target. The
confirming close a plan may ask for is not simulated.

Plans without those prices wait for pullbacks or confirmations too; for them
this does not simulate the entry, only the direction, invalidation and target.

A stop a small part of the interval's ATR from the entry is no trade whose R
says anything: the close that takes it out lies several times that distance
away. Each graded stop's distance in ATRs is measured where the baseline is
worked out and kept with the grade; a side under MIN_RISK_ATR then reads as one
that was refused, whenever the scorecard is put together.

A near target and a far stop reach the target first most of the time wherever
they are entered. So each graded side also gets a baseline: the same stop and
target distances, in multiples of the interval's ATR, entered long and short at
random minutes of the weeks before the analysis and graded by the same rule.
Both directions are entered because the days before an analysis are what it
read: a side picked for the recent move would otherwise be held against that
move's own luck. The minutes are taken from the same time of day as the
analysis, because how often a walk reaches anything depends on the hour: over a
year of day sessions the same 3m distances reached the target four to six
points more often in the opening half hour than over the whole day.
"""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from datetime import date, datetime, time, timedelta
import logging
import math
import random
import re
import threading
import time as clock_time
from typing import Any, Callable, Iterable

from .chart_analysis import TAIPEI_TZ, _interval_minutes

LOG = logging.getLogger(__name__)

METHOD_VERSION = 1
HORIZON_BARS = 20
SIDES = ("long", "short")
RESULTS = ("target", "stop", "open")
# A planned side whose entry price never traded.
NO_FILL = "no_fill"
NO_PLAN = "這一邊沒有計畫"
NO_PLANS = "多空都沒有計畫可評"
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
# Days after a night session by which its bars are filed. They go under the next trading
# day, and the night before the Lunar New Year still trades: the exchange then stays
# closed for eleven days or so.
NIGHT_FILED_DAYS = 14
MAX_FETCHES = 40

# A number further than this from the entry is not a price on this chart.
MAX_TARGET_MOVE = 0.25
# Stops closer than this make R meaningless (a one-tick stop turns noise into ±50R).
MIN_RISK_RATIO = 0.0002
# A stop is acted on only when an interval bar closes beyond it, and such a bar ranges about
# one ATR: a stop a small part of an ATR away is passed by several times its own distance
# before that close. A 44-point stop on a four-hour chart was graded -10R for a fall that
# cost the analysis next to it 1.2R. The grade itself is kept: this is applied to the
# measured distance each time the scorecard is put together, so it can change at no cost.
MIN_RISK_ATR = 0.25
TOO_CLOSE = "停損距離太近"
NOTHING_GRADED = "多空兩邊都缺可用的目標價或失效價"
MAX_R = 10.0

# The baseline is kept with the grade; a new version works it out again.
BASELINE_VERSION = 3
# So is each graded stop's distance in ATRs, measured from the same bars; a new version
# measures it again, and until it has, the distance a grade has is still what its sides are
# held to. A grade settled before any was measured goes through once more, and keeps the
# baseline it has.
RISK_VERSION = 1
# Calendar days before an analysis whose minutes serve as random entries. Long
# intervals look further back, until the window holds about BASELINE_BARS of their bars.
BASELINE_DAYS = 30
BASELINE_MAX_DAYS = 45
BASELINE_BARS = 250
# Minutes entered per side, each one long and short.
BASELINE_ENTRIES = 300
# One-minute bars walked per side at most, so long intervals enter fewer minutes.
BASELINE_STEPS = 3_000_000
# Random entries come from this many minutes either side of the analysis's own time
# since its session opened. The hour sets how often a walk reaches anything: the open
# moves more than the ATR it inherits says, a quiet stretch less.
BASELINE_NEAR = 15
# Fewer sessions to enter on, or fewer entries, say too little to compare with.
BASELINE_MIN_SESSIONS = 5
BASELINE_MIN_ENTRIES = 30
# Seconds after which one request starts no more baseline reads, and as many again for
# working baselines out; the rest wait for the next one.
BASELINE_SECONDS = 8.0
# Minutes before a baseline that could not be worked out is tried again, longer each
# time, so bars the broker keeps refusing are not asked for on every request. A read
# that fails says nothing about the record and is tried for as long as it takes. Bars
# that come back and still give no baseline, because they stop short of the entry or
# hold too little before it, end the trying after BASELINE_TRIES of them, over two
# weeks at the least: longer than the exchange stays closed, and long enough for a
# part of the history that went missing to be served again.
BASELINE_RETRY_MINUTES = (1, 10, 60, 360, 1440)
BASELINE_TRIES = 20
ATR_BARS = 14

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


def _slot(at: datetime, kind: str) -> tuple[datetime, int]:
    """The session a bar belongs to, by its open, and the bar's minute within it."""
    opened = _session_open(at, kind)
    return opened, min(int((at - opened).total_seconds() // 60), _session_minutes(opened, kind) - 1)


def _bucket(at: datetime, kind: str, minutes: int) -> tuple[datetime, int]:
    opened, elapsed = _slot(at, kind)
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


def _plan_prices(plan: Any, side: str) -> tuple[float, float, float] | None:
    """A stored plan's entry, stop and target when they are prices in trade order."""
    if not isinstance(plan, dict):
        return None
    prices = [_price(plan.get(key)) for key in ("entry", "stop", "target")]
    if any(price is None for price in prices):
        return None
    entry, stop, target = prices
    if not ((stop < entry < target) if side == "long" else (target < entry < stop)):
        return None
    return entry, stop, target


def _unfilled(reason: str, entry: float, stop: float, target: float) -> dict:
    return _skip(reason, target=target, stop=stop) | {"result": NO_FILL, "how": "plan", "entry": entry, "entry_time": None}


def grade_plan(bars: list[dict], flags: list[bool], start: int, plan: Any, side: str) -> dict:
    """Grade one side of a plan as written: wait for its entry price, then walk its stop and target.

    ``flags`` covers bars from ``start`` on. The wait and the walk each last at
    most HORIZON_BARS closes of the interval.
    """
    prices = _plan_prices(plan, side)
    if prices is None:
        return _skip(NO_PLAN)
    entry, stop, target = prices
    if abs(entry - stop) < entry * MIN_RISK_RATIO:
        return _skip(TOO_CLOSE, target=target, stop=stop)
    sign = 1 if side == "long" else -1
    # Price comes down to an entry below it and up to one above it, whichever the side.
    from_above = bars[start]["open"] > entry
    closes = 0
    for offset, closing in enumerate(flags):
        bar = bars[start + offset]
        if (bar["low"] <= entry) if from_above else (bar["high"] >= entry):
            price = min(bar["open"], entry) if from_above else max(bar["open"], entry)
            if sign * (price - stop) <= 0 or sign * (target - price) <= 0:
                return _unfilled("開盤就跳過計畫的停損或目標", entry, stop, target)
            if abs(price - stop) < price * MIN_RISK_RATIO:
                return _skip(TOO_CLOSE, target=target, stop=stop)
            filled = {"reason": None, "target": target, "stop": stop, "how": "plan",
                      "entry": price, "entry_time": bar["time"].isoformat()}
            if closing and ((bar["close"] < stop) if side == "long" else (bar["close"] > stop)):
                # The bar that enters it also closes its interval beyond the stop.
                return filled | _exit("stop", bar["close"], bar, price, abs(price - stop), sign)
            rest = flags[offset + 1:]
            if not rest:
                # Entered on the last bar there is: nothing has happened to it yet.
                return filled | {"result": "pending", "exit": None, "exit_time": None, "r": 0.0}
            # Walked from the next bar: what the entry bar did before the fill is not known.
            return filled | grade_side(bars, rest, start + offset + 1, price, stop, target, side)
        if not closing:
            continue
        closes += 1
        if (bar["close"] < stop) if side == "long" else (bar["close"] > stop):
            return _unfilled("還沒到進場價就先失效", entry, stop, target)
        if closes >= HORIZON_BARS:
            return _unfilled(f"{HORIZON_BARS} 根內沒到進場價", entry, stop, target)
    return _unfilled(None, entry, stop, target) | {"result": "pending"}


def interval_atr(bars: list[dict], kind: str, minutes: int) -> list[float | None]:
    """For each one-minute bar, the Wilder ATR of the interval bars closed when its own began.

    None until ATR_BARS of them have closed. Nothing here looks ahead.
    """
    known: float | None = None
    ranges: list[float] = []
    previous: float | None = None
    key = None
    high = low = close = 0.0
    atr: list[float | None] = []
    for bar in bars:
        bucket = _bucket(bar["time"], kind, minutes)
        if bucket != key:
            if key is not None:
                span = high - low if previous is None else max(high, previous) - min(low, previous)
                if known is not None:
                    known = (known * (ATR_BARS - 1) + span) / ATR_BARS
                else:
                    ranges.append(span)
                    if len(ranges) == ATR_BARS:
                        known = sum(ranges) / ATR_BARS
                previous = close
            key, high, low = bucket, bar["high"], bar["low"]
        else:
            high, low = max(high, bar["high"]), min(low, bar["low"])
        close = bar["close"]
        atr.append(known)
    return atr


def baseline_days(minutes: int, per_day: int) -> int:
    """Calendar days of history a baseline reads for an interval."""
    trading_days = math.ceil(BASELINE_BARS * minutes / per_day)
    return max(BASELINE_DAYS, min(BASELINE_MAX_DAYS, math.ceil(trading_days * 7 / 5)))


def _in_night_session(at: datetime, kind: str) -> bool:
    """Whether a bar trades in a night session, which is filed under a later day than its own."""
    return _session_open(at, kind).time() != SESSION_OPENS[kind][0]


def baseline_window(job: dict, entered: datetime, today: date) -> tuple[datetime, date, date]:
    """When a record's random entries begin, and the first and last day of bars to read for them.

    A bar of the day session is filed under its own day, and the read ends
    there. One of a night session is filed under the next trading day, so a
    read up to an evening entry's own date stops at that afternoon's close: it
    runs on for as long as that day can be away. Bars after the entry change
    nothing, since a walk that counts is over before the analysis. The read also
    begins before the entries do, so that the first of them has an ATR whatever
    else is read with it.
    """
    since = job["start"] - timedelta(days=baseline_days(job["minutes"], job["per_day"]))
    entry_day = max(entered.date(), job["start"].date())
    pad = NIGHT_FILED_DAYS if _in_night_session(entered, job["kind"]) else 0
    last = max(entry_day, min(entry_day + timedelta(days=pad), today))
    warm = math.ceil((math.ceil(ATR_BARS * job["minutes"] / job["per_day"]) + 1) * 7 / 5) + 2
    first = max(since.date() - timedelta(days=warm), last - timedelta(days=MAX_FETCH_DAYS))
    return since, first, last


def baseline_frame(bars: list[dict], kind: str, minutes: int, now: datetime) -> dict:
    """The bars of one contract with what every random entry on them needs."""
    atr = interval_atr(bars, kind, minutes)
    opened: list[datetime] = []
    minute: list[int] = []
    slots: dict[tuple[time, int], list[int]] = {}
    for index, bar in enumerate(bars):
        session, elapsed = _slot(bar["time"], kind)
        opened.append(session)
        minute.append(elapsed)
        if atr[index]:
            slots.setdefault((session.time(), elapsed), []).append(index)
    return {
        "bars": bars,
        "minutes": minutes,
        "flags": closing_flags(bars, kind, minutes, now, 0, len(bars)),
        "atr": atr,
        # The session each bar belongs to, by its open, and the bar's minute within it.
        "opened": opened,
        "minute": minute,
        # Bars that have an ATR, by the session's time of day and the minute within it.
        "slots": slots,
    }


def baseline(
    frame: dict,
    start: int,
    entry: float,
    stop: float,
    target: float,
    *,
    since: datetime,
    seed: str,
) -> dict | None:
    """How the same stop and target distances did at random earlier minutes, entered long and short.

    The distances are taken in ATRs at ``start`` and put back in ATRs at each
    entry, so a quiet day is not held to a busy day's distances. Entries are
    minutes from ``since`` on, in the same session of the day and within
    BASELINE_NEAR minutes of the same time since its open, whose walk had ended
    before the analysis, so none shares its outcome. None when there is no ATR
    yet or too little to enter on.
    """
    bars, flags, atr, opened = frame["bars"], frame["flags"], frame["atr"], frame["opened"]
    own = atr[start]
    if not own:
        return None
    risk, reward = abs(entry - stop) / own, abs(target - entry) / own
    # A walk ends within this many one-minute bars, as in grade().
    reach = (HORIZON_BARS + 1) * frame["minutes"] + 1
    first = bisect_left(bars, since, key=lambda bar: bar["time"])
    session, minute = opened[start].time(), frame["minute"][start]
    pool: list[int] = []
    for near in range(minute - BASELINE_NEAR, minute + BASELINE_NEAR + 1):
        indexes = frame["slots"].get((session, near), [])
        pool += indexes[bisect_left(indexes, first):bisect_right(indexes, start - reach)]
    if len({opened[index] for index in pool}) < BASELINE_MIN_SESSIONS:
        return None
    pool.sort()
    take = max(BASELINE_MIN_ENTRIES, min(BASELINE_ENTRIES, BASELINE_STEPS // (2 * reach)))
    if len(pool) > take:
        pool = sorted(random.Random(seed).sample(pool, take))
    results = []
    for index in pool:
        price, away = bars[index]["open"], atr[index]
        for side, sign in (("long", 1), ("short", -1)):
            there_stop, there_target = price - sign * risk * away, price + sign * reward * away
            if min(there_stop, there_target) <= 0:
                continue
            graded = grade_side(bars, flags[index:index + reach], index, price, there_stop, there_target, side)
            if graded["result"] in RESULTS:
                results.append(graded)
    if len(results) < BASELINE_MIN_ENTRIES:
        return None
    return {
        "n": len(results),
        "target": sum(result["result"] == "target" for result in results),
        "stop": sum(result["result"] == "stop" for result in results),
        "open": sum(result["result"] == "open" for result in results),
        # Adding zero turns a rounded -0.0 into 0.0.
        "avg_r": round(sum(result["r"] for result in results) / len(results), 2) + 0.0,
    }


def _decided(outcome: dict) -> bool:
    """Whether a final outcome has had all that the weeks before its analysis are read for."""
    return outcome.get("base_v") == BASELINE_VERSION and outcome.get("risk_v") == RISK_VERSION


def _settled(outcome: dict, bases: dict[str, dict | None], risks: dict[str, float] | None = None) -> dict:
    """A final outcome whose baselines and stop distances are decided; it is not read for again.

    Each side has its baseline or none, and its stop's distance in ATRs or none.
    What it already has of today's versions stays: a later read may hold less
    of the history, and is not let to replace or to lose it.
    """
    kept = {key: value for key, value in outcome.items() if key != "base_try"}
    based = outcome.get("base_v") == BASELINE_VERSION
    measured = outcome.get("risk_v") == RISK_VERSION
    sides = {}
    for side in SIDES:
        graded = outcome.get(side) or _skip(None)
        base = (_base(graded.get("base")) if based else None) or bases.get(side)
        risk = _risk(graded.get("risk_atr")) if measured else None
        sides[side] = graded | {"base": base, "risk_atr": (risks or {}).get(side) if risk is None else risk}
    return kept | sides | {"base_v": BASELINE_VERSION, "risk_v": RISK_VERSION}


def _tries(outcome: dict, key: str = "n") -> int:
    """How often this outcome's baseline was tried in vain; with "got", how often the bars did come back."""
    tried = outcome.get("base_try")
    count = tried.get(key) if isinstance(tried, dict) else None
    return count if type(count) is int and count > 0 else 0


def _tried(
    outcome: dict, now: datetime, why: str, *, came_back: bool, risks: dict[str, float] | None = None
) -> dict:
    """A final outcome whose baseline could not be worked out just now.

    ``why`` is kept in words for the user, to show for as long as the next try
    is put off. ``came_back`` says the bars were read and still gave none: after
    BASELINE_TRIES of those the grade is left without a baseline. A read that
    failed says nothing about the record, so it never ends the trying.

    ``risks`` are the stop distances those bars gave. They are kept only when
    the trying ends, for bars too few to enter on may be a part of the history,
    and their ATR another than the whole would give.
    """
    got = _tries(outcome, "got") + came_back
    if got >= BASELINE_TRIES:
        return _settled(outcome, {}, risks)
    return outcome | {"base_try": {"n": _tries(outcome) + 1, "got": got, "at": now.isoformat(), "why": why}}


def _retry_at(outcome: dict) -> datetime | None:
    """When a baseline that could not be worked out is tried again; None when nothing holds it back."""
    count = _tries(outcome)
    if not count:
        return None
    try:
        at = datetime.fromisoformat(str(outcome["base_try"].get("at")))
    except ValueError:
        return None
    if at.tzinfo is None:
        return None
    return at + timedelta(minutes=BASELINE_RETRY_MINUTES[min(count, len(BASELINE_RETRY_MINUTES)) - 1])


def _entered(job: dict, frame: dict) -> int | None:
    """Where the frame holds the minute the analysis was entered in; None when it does not."""
    bars = frame["bars"]
    start = bisect_left(bars, job["start"], key=lambda bar: bar["time"])
    if start >= len(bars) or bars[start]["time"] - job["entered"] > timedelta(minutes=BASELINE_NEAR):
        return None
    return start


def _side_entry(outcome: dict, side: str) -> float:
    """Where a graded side was entered: a planned side at its own price, any other at the analysis."""
    own = _price(outcome[side].get("entry"))
    return outcome["entry"] if own is None else own


def stop_risks(job: dict, frame: dict, outcome: dict) -> dict[str, float]:
    """Each graded side's stop distance in ATRs of its interval at the entry; none while that ATR is unknown."""
    start = _entered(job, frame)
    own = frame["atr"][start] if start is not None else None
    if not own:
        return {}
    return {
        side: round(abs(_side_entry(outcome, side) - outcome[side]["stop"]) / own, 4)
        for side in SIDES
        if outcome[side]["result"] in RESULTS
    }


def side_baselines(job: dict, frame: dict, outcome: dict) -> dict[str, dict | None] | None:
    """Each graded side's baseline; a side has None when there is too little before the analysis.

    None for them all when the read does not hold the minutes the analysis was
    entered in. The grade proves there was a bar to enter on, so the read came
    back short and says nothing about how much there is to enter on.
    """
    start = _entered(job, frame)
    if start is None:
        return None
    return {
        side: baseline(frame, start, _side_entry(outcome, side), outcome[side]["stop"], outcome[side]["target"],
                       since=job["since"], seed=str(job["id"]))
        for side in SIDES
        if outcome[side]["result"] in RESULTS
    }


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
        # Set on an outcome whose sides were graded as their plans are written.
    } | ({"plans": True} if fields.get("plans") else {})


def _graded_another_way(row: dict, outcome: dict) -> bool:
    """Whether a stored outcome was graded at the analysis for a record whose plans name their prices.

    A server that knows nothing of plan prices grades such a record from its
    invalidation levels and keeps that as final. It shares this database, so
    the grade is taken up again here instead of standing for the plan.
    """
    return _plans(row.get("summary")) is not None and outcome.get("entry") is not None and not outcome.get("plans")


def _per_day(kind: str, day_only: bool) -> int:
    return TRADING_MINUTES["STK" if kind == "STK" else "FUT_DAY" if day_only else "FUT"]


def _bar_minutes(kind: str, minutes: int, day_only: bool) -> list[int]:
    """How long each interval bar of one day lasts, in order.

    Bars start again at every session's open, so a session's last bar is cut
    short: five hours of day session hold two 4h bars, of four hours and one.
    """
    opens = SESSION_OPENS[kind][:1] if day_only else SESSION_OPENS[kind]
    return [min(minutes, length - begun)
            for length in (SESSION_MINUTES[kind][opened] for opened in opens)
            for begun in range(0, length, minutes)]


def _plans(summary: Any) -> dict | None:
    """The plan prices a summary carries; None for one graded from its invalidation and target text."""
    plans = summary.get("trade_plans") if isinstance(summary, dict) else None
    return plans if isinstance(plans, dict) else None


def _horizons(summary: Any) -> int:
    """How many horizons a record's sides can last: one to wait for a planned entry, one to walk."""
    return 1 if _plans(summary) is None else 2


def _walk_days(row: dict) -> int:
    """Days a record's walk reaches from a usual entry, its entry day included.

    A walk is over when HORIZON_BARS interval bars have closed, the one it was
    entered in among them. How many days later that is depends on the bar
    entered in: this is the average over the minutes of a day, to the nearest
    day. Twenty 15m bars are a whole day session, so a walk entered after its
    first bar ends on the next day.
    """
    kind = row.get("security_type")
    minutes = _interval_minutes(str(row.get("interval") or ""))
    if kind not in SESSION_OPENS or minutes is None or minutes <= 0:
        return 1
    bars = _bar_minutes(kind, minutes, kind == "STK" or row.get("session_mode") == "day")
    # A plan graded as written may wait a whole horizon for its entry before its walk begins.
    horizon = HORIZON_BARS * _horizons(row.get("summary"))
    later = sum(length * ((bar + horizon - 1) // len(bars)) for bar, length in enumerate(bars))
    return 1 + math.floor(later / sum(bars) + 0.5)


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
    per_day = _per_day(kind, day_only)
    trading_days = math.ceil(HORIZON_BARS * _horizons(summary) * minutes / per_day) + 1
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
        "per_day": per_day,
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
    summary = job["summary"]
    plans = _plans(summary)
    # Each interval bar holds at most `minutes` one-minute bars, so this covers the horizon,
    # and the wait before it when the plan names its entry.
    reach = (HORIZON_BARS * _horizons(summary) + 1) * job["minutes"] + 1
    flags = closing_flags(bars, job["kind"], job["minutes"], now, start, reach)
    sides: dict[str, dict] = {}
    for side in SIDES:
        if plans is not None:
            sides[side] = grade_plan(bars, flags, start, plans.get(side), side)
            continue
        stop, reason = pick_stop(summary.get("levels"), side, entry)
        target = parse_target(summary.get(f"{side}_target"), side, entry)
        if stop is None:
            sides[side] = _skip(reason, target=target)
        elif target is None:
            sides[side] = _skip("缺目標價", stop=stop)
        elif abs(entry - stop) < entry * MIN_RISK_RATIO:
            sides[side] = _skip(TOO_CLOSE, target=target, stop=stop)
        else:
            graded = grade_side(bars, flags, start, entry, stop, target, side)
            sides[side] = {"reason": None, "target": target, "stop": stop} | graded
    fields = {"entry": entry, "entry_time": bars[start]["time"].isoformat(), "plans": plans is not None, **sides}
    graded_sides = [result for result in sides.values() if result["result"] != "skip"]
    if not graded_sides:
        return _outcome("ungraded", NOTHING_GRADED if plans is None else NO_PLANS, **fields)
    if any(result["result"] == "pending" for result in graded_sides):
        if not data_complete:
            return _outcome("pending", None, **fields)
        last = bars[start + len(flags) - 1]
        for side, result in sides.items():
            if result["result"] == "pending" and result.get("how") == "plan" and not result.get("entry_time"):
                sides[side] = result | {"result": NO_FILL, "reason": "行情結束前沒到進場價"}
            elif result["result"] == "pending":
                sides[side] = result | {"result": "open", "exit": last["close"], "exit_time": last["time"].isoformat()}
        fields |= sides
        return _outcome("final", f"資料不足 {HORIZON_BARS} 根，以最後一根收盤計", **fields)
    return _outcome("final", None, **fields)


def _entry_day(entry_time: Any) -> str:
    """The day an entry is grouped under; one night session is one day."""
    try:
        at = datetime.fromisoformat(str(entry_time)).astimezone(TAIPEI_TZ)
    except ValueError:
        return ""
    # The night session runs past midnight: six hours back keeps it with the day it opened on.
    return (at - timedelta(hours=6)).date().isoformat()


def _weekday_number(day: Any) -> int | None:
    """Weekdays since a fixed Monday, so a Friday and the Monday after it are neighbours."""
    try:
        number = date.fromisoformat(str(day)).toordinal() - 1
    except ValueError:
        return None
    return number // 7 * 5 + min(number % 7, 4)


def _versus_random(results: list[dict]) -> dict | None:
    """The sides that have a baseline, set against random entries of the same distances.

    ``excess`` is the share that reached the target minus the share random
    entries reached. Its standard error groups sides by entry day, because
    analyses made on one day rise and fall together; one day alone gives none,
    and a few days give a poor one, so ``days`` goes with it. A walk that lasts
    past its entry day also moves with the sides entered on the days it runs
    into, so those are added in, never making the error smaller. ``span`` is how
    many trading days a walk can last, on average: the longer, the more entry
    days it takes before the error can be trusted.
    """
    rated = [result for result in results if result.get("base")]
    if not rated:
        return None
    count = len(rated)
    shares = [result["base"]["target"] / result["base"]["n"] for result in rated]
    gaps = [(result["result"] == "target") - share for result, share in zip(rated, shares)]
    mean = sum(gaps) / count
    by_day: dict[Any, float] = {}
    # What the walks that outlast their entry day add up to, by that day and by how long they last.
    lasting: dict[Any, dict[int, float]] = {}
    walks = 0
    for result, gap in zip(rated, gaps):
        day, walk = result.get("day"), result.get("walk")
        walk = walk if type(walk) is int and walk > 1 else 1
        walks += walk
        by_day[day] = by_day.get(day, 0.0) + gap - mean
        if walk > 1:
            lasting.setdefault(day, {})[walk] = lasting.get(day, {}).get(walk, 0.0) + gap - mean
    days = len(by_day)
    spread = sum(total * total for total in by_day.values())
    numbered = {_weekday_number(day): total for day, total in by_day.items()} if lasting else {}
    shared = 0.0
    for day, lasts in lasting.items():
        number = _weekday_number(day)
        for later in range(1, max(lasts)) if number is not None else ():
            shared += numbered.get(number + later, 0.0) * sum(total for walk, total in lasts.items() if walk > later)
    spread += 2 * max(shared, 0.0)
    error = math.sqrt(spread * days / (days - 1)) / count if days > 1 else None
    return {
        "n": count,
        "target": sum(result["result"] == "target" for result in rated),
        "expected": round(sum(shares), 2),
        "avg_r": round(sum(result["base"]["avg_r"] for result in rated) / count, 2) + 0.0,
        "excess": round(mean, 4) + 0.0,
        "excess_se": None if error is None else round(error, 4),
        "days": days,
        "span": round(walks / count, 2),
    }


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
        "base": _versus_random(results),
    }


def summarize(items: list[dict]) -> dict:
    """Totals over final outcomes: the side each analysis favoured, the other side, and breakdowns."""
    final = [item for item in items if item["status"] == "final"]
    favored: list[dict] = []
    opposite: list[dict] = []
    by_side: dict[str, list[dict]] = {side: [] for side in SIDES}
    groups: dict[str, dict[str, list[dict]]] = {"focus": {}, "provider": {}, "interval": {}}
    planned = [item[side] for item in final for side in SIDES if item[side].get("how") == "plan"]
    for item in final:
        # The entry day, and how many days the walk can last, group sides that moved together
        # when the baseline gap gets its error.
        day = _entry_day(item.get("entry_time"))
        graded = {side: item[side] | {"day": day, "walk": item.get("walk_days")}
                  for side in SIDES if item[side]["result"] in RESULTS}
        for side, result in graded.items():
            by_side[side].append(result)
        side = FAVORED_SIDE.get(item["bias"])
        if side is None:
            continue
        other = "short" if side == "long" else "long"
        if other in graded:
            opposite.append(graded[other])
        if side not in graded:
            continue
        favored.append(graded[side])
        keys = {
            "focus": item["focus"],
            "provider": item["provider_label"] or item["provider"],
            "interval": item["interval"],
        }
        for name, key in keys.items():
            groups[name].setdefault(key, []).append(graded[side])

    def breakdown(group: dict[str, list[dict]]) -> list[dict]:
        ordered = sorted(group.items(), key=lambda pair: (-len(pair[1]), pair[0]))
        return [{"key": key} | _stats(results) for key, results in ordered]

    return {
        "records": len(items),
        "final": len(final),
        "pending": sum(item["status"] == "pending" for item in items),
        "ungraded": sum(item["status"] == "ungraded" for item in items),
        # Sides graded as their plan was written, and how many of them reached their entry price.
        "plans": {
            "sides": len(planned),
            "filled": sum(side["result"] in RESULTS for side in planned),
        },
        "favored": _stats(favored),
        "opposite": _stats(opposite),
        "long": _stats(by_side["long"]),
        "short": _stats(by_side["short"]),
        "by_focus": breakdown(groups["focus"]),
        "by_provider": breakdown(groups["provider"]),
        "by_interval": breakdown(groups["interval"]),
    }


def _report(errors: list[str], message: Any) -> None:
    if isinstance(message, str) and message and message not in errors:
        errors.append(message)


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


def _base(value: Any) -> dict | None:
    """A stored baseline, or None when it is not one the totals can be worked out from."""
    if not isinstance(value, dict):
        return None
    counts = [value.get(key) for key in ("n", "target", "stop", "open")]
    if any(type(count) is not int or count < 0 for count in counts) or not counts[0] or sum(counts[1:]) != counts[0]:
        return None
    average = value.get("avg_r")
    if isinstance(average, bool) or not isinstance(average, (int, float)) or not math.isfinite(average):
        return None
    return value


def _risk(value: Any) -> float | None:
    """A stored stop distance in ATRs, or None when it is not one."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        return None
    return value


def _too_close(value: Any) -> bool:
    """Whether a graded side's stop was measured nearer the entry than MIN_RISK_ATR ATRs."""
    if not isinstance(value, dict) or value.get("result") not in RESULTS:
        return False
    risk = _risk(value.get("risk_atr"))
    return risk is not None and risk < MIN_RISK_ATR


def _side(value: Any, based: bool) -> dict:
    side = value if isinstance(value, dict) and value else _skip(None)
    if _too_close(side):
        # Its grade stays as it was kept; it reads as a side grade() refused, with its prices.
        side = _skip(TOO_CLOSE, target=side.get("target"), stop=side.get("stop")) | {"base": None}
    side = {key: kept for key, kept in side.items() if key != "risk_atr"}
    if "base" not in side:
        return side
    if not based:
        # A baseline of an earlier version is being worked out again: until it is, the side has
        # none to show, or the totals would mix two methods and count a record that still waits.
        return {key: kept for key, kept in side.items() if key != "base"}
    # One odd stored baseline must not take the whole scorecard down; it reads as none.
    return side | {"base": _base(side["base"])}


def _item(row: dict, outcome: dict) -> dict:
    based = outcome.get("base_v") == BASELINE_VERSION
    sides = {side: _side(outcome.get(side), based) for side in SIDES}
    status, reason = outcome["status"], outcome.get("reason")
    if status == "final" and any(_too_close(outcome.get(side)) for side in SIDES):
        results = [sides[side]["result"] for side in SIDES]
        if all(result == "skip" for result in results):
            status, reason = "ungraded", NOTHING_GRADED
        elif "open" not in results:
            # What is said of a final record is that a side was closed at the last bar
            # there was, and no such side is left.
            reason = None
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
        "status": status,
        "reason": reason,
        "entry": outcome.get("entry"),
        "entry_time": outcome.get("entry_time"),
        "walk_days": _walk_days(row),
        **sides,
    }


class ChartAnalysisScorecard:
    """Grade saved analyses, keep the final outcomes, and total them."""

    def __init__(
        self,
        store,
        fetch_bars: Callable[[str, str, str, str], list[dict]],
        *,
        clock: Callable[[], datetime] | None = None,
        timer: Callable[[], float] = clock_time.monotonic,
    ):
        self.store = store
        self.fetch_bars = fetch_bars
        self.clock = clock or (lambda: datetime.now(TAIPEI_TZ))
        # Seconds that only ever go forward, to keep baselines within BASELINE_SECONDS.
        self.timer = timer
        # One build at a time: a second request waits, then finds the first one's grades saved
        # instead of reading the same bars again.
        self.building = threading.Lock()

    def _read(self, kind: str, code: str, first, last) -> list[dict] | str:
        """One contract's bars for a window, or why they could not be read, in words for the user."""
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
        return raw if isinstance(raw, list) else message

    def _add_baselines(self, rows, outcomes, finals, errors, fetches, now) -> None:
        """Give final grades that lack them a baseline and their stops' distances, from the weeks before each analysis.

        Those weeks are read only here, once per record, so a scorecard that is
        waiting on today's analyses keeps reading just today. No read starts
        once BASELINE_SECONDS have passed, and working the baselines out stops
        once it has taken that long; what is left waits for the next request.
        Bars that have come back are still used however long the broker took,
        or a slow read would be made again on every request. A grade whose bars
        cannot be read, or come back without its entry or with too little before
        it, is tried again later, a little later each time.

        The same bars give the ATR at the entry, so each graded stop's distance
        in ATRs is measured here too, and kept once the bars have proved enough
        to enter on or are all there will be. Bars with a hole in them still
        pass for enough, and give the stops a wrong ATR as they give the
        baseline one; the grade is kept, so a new RISK_VERSION mends it.
        """
        due: dict[tuple[str, str], list[dict]] = {}
        for row in rows:
            outcome = outcomes[row["id"]]
            if outcome.get("status") != "final" or _decided(outcome):
                continue
            if not any((outcome.get(side) or {}).get("result") in RESULTS for side in SIDES):
                # No side was entered, so there is no stop or target to hold random entries to.
                outcomes[row["id"]] = finals[row["id"]] = _settled(outcome, {})
                continue
            again = _retry_at(outcome)
            if again is not None and now < again:
                continue
            try:
                job, _ = prepare(row)
                if job is None:
                    raise ValueError("a graded record no longer prepares")
                entered = datetime.fromisoformat(str(outcome.get("entry_time"))).astimezone(TAIPEI_TZ)
                since, first, last = baseline_window(job, entered, now.date())
            except Exception:
                # Nothing can be read for a record like this; it has no baseline.
                LOG.exception("scorecard cannot place the baseline of record %s", row.get("id"))
                outcomes[row["id"]] = finals[row["id"]] = _settled(outcome, {})
                continue
            due.setdefault((job["kind"], job["code"]), []).append(
                job | {"since": since, "entered": entered, "first": first, "last": last})

        def put_off(job: dict, why: str, came_back: bool, risks: dict[str, float] | None = None) -> None:
            outcome = _tried(outcomes[job["id"]], now, why, came_back=came_back, risks=risks)
            # Once the trying has ended there is nothing left to wait for, or to explain.
            if "base_try" in outcome:
                _report(errors, why)
            outcomes[job["id"]] = finals[job["id"]] = outcome

        began = self.timer()
        worked = 0.0
        for (kind, code), group in due.items():
            for first, last, members in _clusters(group, now.date()):
                if fetches >= MAX_FETCHES or self.timer() - began >= BASELINE_SECONDS:
                    return
                fetches += 1
                raw = self._read(kind, code, first, last)
                if isinstance(raw, str):
                    for job in members:
                        put_off(job, raw, False)
                    continue
                parsed: dict[bool, list[dict]] = {}
                frames: dict[tuple[bool, int], dict] = {}
                for job in members:
                    if worked >= BASELINE_SECONDS:
                        return
                    key = (job["day_only"], job["minutes"])
                    started = self.timer()
                    problem = f"{code}：讀回的行情不完整"
                    bases = None
                    risks: dict[str, float] = {}
                    try:
                        if key not in frames:
                            if job["day_only"] not in parsed:
                                parsed[job["day_only"]] = parse_bars(raw, day_only=job["day_only"])
                            frames[key] = baseline_frame(parsed[job["day_only"]], kind, job["minutes"], now)
                        # Measured first, so that a baseline that fails does not take it along.
                        risks = stop_risks(job, frames[key], outcomes[job["id"]])
                        bases = side_baselines(job, frames[key], outcomes[job["id"]])
                    except Exception:
                        LOG.exception("scorecard cannot add a baseline to record %s", job["id"])
                        problem = f"{code}：隨機對照計算失敗"
                    finally:
                        worked += self.timer() - started
                    if bases is not None and any(bases.values()):
                        # A side that has one shows there was enough to enter on; one without it
                        # has distances that are no price there, and more bars would hardly change that.
                        # The stops are held against the ATR of those same bars.
                        outcomes[job["id"]] = finals[job["id"]] = _settled(outcomes[job["id"]], bases, risks)
                        continue
                    if bases is not None:
                        # There may be no more to read, or a part of the history went missing this
                        # time: the broker's reads skip a month it cannot find. A grade that has
                        # its baseline waits for its stops' distances alone.
                        based = outcomes[job["id"]].get("base_v") == BASELINE_VERSION
                        problem = f"{code}：分析之前的行情不夠，" + ("停損距離還量不出來" if based else "隨機對照還算不出來")
                    put_off(job, problem, True, risks)

    def build(self, *, symbol: str | None = None, limit: int = 300) -> dict:
        with self.building:
            return self._build(symbol=symbol, limit=limit)

    def _build(self, *, symbol: str | None, limit: int) -> dict:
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
                and not _graded_another_way(row, cached)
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
                raw = self._read(kind, code, first, last)
                if isinstance(raw, str):
                    _report(errors, raw)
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
        self._add_baselines(rows, outcomes, finals, errors, fetches, now)
        if finals:
            self.store.save_outcomes(finals)
        items = [_item(row, outcomes[row["id"]]) for row in rows]
        unsettled = [
            outcome for outcome in outcomes.values()
            if outcome["status"] == "final" and not _decided(outcome)
        ]
        later = [outcome for outcome in unsettled if (_retry_at(outcome) or now) > now]
        for outcome in later:
            # Why the last try failed stays on show until the next one.
            _report(errors, outcome["base_try"].get("why"))
        return {
            "method_version": METHOD_VERSION,
            "horizon_bars": HORIZON_BARS,
            "baseline_days": [BASELINE_DAYS, BASELINE_MAX_DAYS],
            "baseline_near": BASELINE_NEAR,
            "min_risk_atr": MIN_RISK_ATR,
            # Final grades still without a baseline or their stops' distances: those the next
            # request takes up, and those whose bars gave none and are tried again later.
            "baseline_pending": len(unsettled) - len(later),
            "baseline_waiting": len(later),
            "items": items,
            "summary": summarize(items),
            "errors": errors,
        }
