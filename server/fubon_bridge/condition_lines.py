"""Read-only view of broker 條件單 for the chart and the 條件單 list.

Fubon has no numeric trigger field. The price and the comparison exist only in
the text of ``condition_content`` (official query examples, stock and futures):

    當自2024/11/15至2024/11/20內台指期202412成交價大於21000點 全部成交為止

Nothing is guessed. A record whose product or price cannot be read is counted as
unreadable, so the chart can say so instead of looking unprotected or protected.
The list shows the broker's own words wherever a field cannot be read. Records
have no end date either: the period is read from the same text.
"""
from __future__ import annotations

import re

from .mapping import field

MONTH_LETTERS = "ABCDEFGHIJKL"
_PRICE = re.compile(r"(成交價|買進價|賣出價)(大於等於|小於等於|大於|小於)\s*(\d[\d,]*(?:\.\d+)?)\s*(?:元|點)?(?=\s|$)")
_COMPARISONS = {"大於等於": ">=", "小於等於": "<=", "大於": ">", "小於": "<"}
_AMOUNT = re.compile(r"(\d[\d,]*)\s*(張|口|股)")
_END = re.compile(r"(?:自|從)\s*\d{4}/\d{2}/\d{2}\s*(?:至|到)\s*(\d{4})/(\d{2})/(\d{2})")
_COMPARING = ("洗價中", "條件比對中")
_PARTIAL = ("部分成交", "部份成交")
# An entry that ended this way never filled, so exits attached to it cannot start.
_UNFILLED = ("刪除", "取消", "失效", "失敗", "過期", "到期")


def contract_month(code, today):
    """(product, YYYYMM) of a futures month code such as TMFL6; None otherwise."""
    match = re.fullmatch(r"([A-Z0-9]{3})([A-L])(\d)", str(code or "").strip().upper())
    if not match:
        return None
    year = next(y for y in range(today.year - 1, today.year + 9) if y % 10 == int(match[3]))
    return match[1], f"{year}{MONTH_LETTERS.index(match[2]) + 1:02d}"


def record_month(symbol, today, convert):
    """(product, YYYYMM) of a condition record, or None when it cannot be told.

    Seen as product + month (TMF202612). The official examples use the broker's
    own product names (FIMTX202411); only its SDK may translate those.
    """
    symbol = str(symbol or "").strip().upper()
    match = re.fullmatch(r"([A-Z0-9]{3,}?)(20\d{4})", symbol)
    if not match:
        return contract_month(symbol, today)
    if len(match[1]) == 3:
        return match[1], match[2]
    try:
        return contract_month(convert(match[1], match[2]), today)
    except Exception:
        return None


def condition_state(status, ended_words):
    """comparing / pending / unknown, or None when the condition is over."""
    if any(word in status for word in _PARTIAL):
        return "unknown"
    if any(word in status for word in ended_words):
        return None
    if any(word in status for word in _COMPARING):
        return "comparing"
    return "pending" if "未生效" in status else "unknown"


def price_triggers(content):
    """([(basis, comparison, price)], has other conditions) of one condition text."""
    clauses = re.split(r"[，,]\s*且", str(content or ""))
    found = []
    for clause in clauses:
        matches = _PRICE.findall(clause)
        if len(matches) == 1:
            basis, words, price = matches[0]
            found.append((basis, _COMPARISONS[words], float(price.replace(",", ""))))
    return found, len(clauses) > 1


def _amount(text):
    match = _AMOUNT.search(str(text or ""))
    return (int(match[1].replace(",", "")), match[2]) if match else (None, "")


def _side(text):
    buy, sell = "買" in text, "賣" in text
    return "Buy" if buy and not sell else "Sell" if sell and not buy else None


def _child_state(child, parent_state, parent_status, ended_words):
    """State of an exit attached to an entry; None when it cannot fire (any more)."""
    state = condition_state(_text(child, "status"), ended_words)
    if state == "pending" and not parent_state and any(word in parent_status for word in _UNFILLED):
        return None
    return state


def _text(row, key):
    return str(field(row, key, "") or "").strip()


def last_day(content):
    """The last valid day (YYYY-MM-DD) in one condition text, or None."""
    match = _END.search(str(content or ""))
    return "-".join(match.groups()) if match else None


def _lapsed(row, today):
    """True for a 條件單中止 record whose last valid day has passed.

    The broker keeps listing an expired record as 條件單中止(I) instead of a
    status that says it ended. 中止 alone is not taken to mean ended, and
    neither is the date alone: both must hold, and a record without a
    readable period stays. With more than one period in the text, the latest
    one counts.
    """
    ends = ["-".join(found) for found in _END.findall(str(field(row, "condition_content", "") or ""))]
    return bool(today and ends and max(ends) < today) and "中止" in _text(row, "status")


def _replaceable(row, state, kind, triggers, combined, quantity, unit):
    """True when the App could place this exit again as it is, at another price.

    Fubon cannot change a 條件單, so a new trigger price means a new record and
    the removal of this one. That is offered only for the shape the App itself
    creates: one 成交價 ≥ / ≤ trigger on the ordered product itself, closing at
    market until all is filled (futures IOC, stocks ROD). Anything else (limit
    price, FOK, another product's price, more conditions, 移動鎖利) would come
    back different, and whatever cannot be read is not assumed.
    """
    if state != "comparing" or kind not in ("stop", "take") or combined or len(triggers) != 1 or not quantity:
        return False
    basis, comparison, _price = triggers[0]
    content, price_text = _text(row, "condition_content"), _text(row, "condition_price")
    if basis != "成交價" or comparison not in ("<=", ">=") or not content.endswith("全部成交為止"):
        return False
    if "市價" not in price_text or f'({"IOC" if unit == "口" else "ROD"})' not in price_text:
        return False
    # The trigger may watch another product than the one ordered; the App always watches the ordered one.
    clauses = _clauses(content)
    watched = clauses[0].get("on") if len(clauses) == 1 else None
    return bool(watched) and _text(row, "condition_symbol").startswith(watched)


def _lines(row, state, session, trail, alone=False):
    """``alone``: a record of its own, with no exits attached to it."""
    content = field(row, "condition_content", "")
    triggers, combined = price_triggers(content)
    triggers = [t for t in triggers if t[2] > 0]
    if not triggers:
        return []
    side_text = str(field(row, "condition_buy_sell", "") or "")
    side = _side(side_text)
    closing = "平倉" in str(field(row, "action", "") or "") or "現股賣" in side_text
    quantity, unit = _amount(field(row, "condition_volume"))
    filled, filled_unit = _amount(field(row, "condition_filled_volume"))
    if quantity is not None and filled and filled_unit == unit:
        quantity = max(quantity - filled, 0)
    result = []
    guid = str(field(row, "guid", "") or "")
    for index, (basis, comparison, price) in enumerate(triggers):
        kind = "other"
        if trail:
            kind = "trail"
        elif closing and side:
            kind = "stop" if (side == "Sell") == comparison.startswith("<") else "take"
        result.append(dict(id=f"{guid}:{index}", guid=guid, kind=kind, basis=basis, comparison=comparison, price=price,
                           combined=combined, side=side, quantity=quantity, unit=unit, session=session, state=state, end=last_day(content),
                           status=str(field(row, "status", "") or "").strip() or "狀態不明",
                           adjustable=bool(alone and guid) and _replaceable(row, state, kind, triggers, combined, quantity, unit)))
    return result


def condition_lines(sessions, matches, ended_words, today=None):
    """Lines of every record that may still fire, and how many cannot be drawn.

    ``sessions`` is [(session, rows)]; ``matches(symbol)`` is True, False, or None
    when the record's product cannot be told. ``today`` (YYYY-MM-DD) leaves out
    the 條件單中止 records that expired before it.
    """
    lines, unreadable, seen = [], 0, {}
    for session, rows in sessions:
        for row in rows:
            matched = matches(field(row, "symbol", ""))
            if matched is False:
                continue
            status = str(field(row, "status", "") or "").strip()
            state = condition_state(status, ended_words)
            trail = "移動鎖利" in str(field(row, "condition_type", "") or "")
            # Exits attached to an entry start once that entry fills, and may
            # outlive it. They are left out only if it clearly ended without one.
            children = list(field(row, "TPSLRecord", None) or [])
            live = [(row, state, trail, not trail and not children)] if state else []
            if not state:
                children += list(field(row, "detail_records", None) or [])
            for child in children:
                child_state = _child_state(child, state, status, ended_words)
                if child_state:
                    live.append((child, child_state, False, False))
            for record, record_state, record_trail, alone in live:
                if _lapsed(record, today):
                    continue
                guid = str(field(record, "guid", "") or "")
                if guid and guid in seen:
                    for line in seen[guid][1]:
                        # A cancellation names one guid and one session: a guid that
                        # comes back twice (a stop and a take can share one, or both
                        # sessions return it) cannot be replaced on its own.
                        line["adjustable"] = False
                        # Returned for both sessions: the record itself does not say which.
                        if seen[guid][0] != session:
                            line["session"] = None
                    continue
                drawn = _lines(record, record_state, session, record_trail, alone) if matched else []
                unreadable += not drawn
                lines += drawn
                if guid:
                    seen[guid] = (session, drawn)
    return lines, unreadable


_PERIOD = re.compile(r"^\s*當?(?:自|從)\s*(\d{4}/\d{2}/\d{2})\s*(?:至|到)\s*(\d{4}/\d{2}/\d{2})\s*內?\s*當?")
_UNTIL = re.compile(r"\s*(?:全部|部份|部分)成交為止\s*$")


def _clauses(content):
    """The conditions of one text: a price comparison, or the broker's words for it."""
    found = []
    for clause in re.split(r"[，,]\s*且", _UNTIL.sub("", _PERIOD.sub("", content))):
        clause = clause.strip()
        matches = list(_PRICE.finditer(clause))
        if len(matches) == 1 and not clause[matches[0].end():].strip():
            basis, words, price = matches[0].groups()
            # The watched product may differ from the ordered one.
            found.append(dict(on=clause[:matches[0].start()].strip(), basis=basis,
                              comparison=_COMPARISONS[words], price=float(price.replace(",", ""))))
        elif clause:
            found.append(dict(text=clause))
    return found


def _described(row, state):
    content, action = _text(row, "condition_content"), _text(row, "action")
    period = _PERIOD.match(content)
    detail = re.search(r"\(([^()]+)\)", action)
    volume = _text(row, "condition_volume")
    quantity, unit = _amount(volume)
    filled, filled_unit = _amount(field(row, "condition_filled_volume"))
    side_text = _text(row, "condition_buy_sell")
    return dict(
        guid=_text(row, "guid"), state=state or "ended", status=_text(row, "status"),
        side=_side(side_text), side_text=side_text, action=detail[1].strip() if detail else "",
        triggers=_clauses(content), content=content, price_text=_text(row, "condition_price"),
        quantity=quantity, unit=unit, volume_text=volume, filled=filled if filled_unit == unit else None,
        start=period[1] if period else _text(row, "start_date"),
        end=period[2] if period else _text(row, "end_date"),
        error=_text(row, "error_message"))


def condition_records(sessions, ended_words):
    """Every record of an account, for the 條件單 list; ended ones included.

    ``sessions`` is [(session, from the trail query, rows)]. ``query_session`` is
    where the record was found, which is what a cancel has to name; ``session`` is
    None when both sessions returned it. ``active`` means it, or an exit attached
    to it, may still fire.
    """
    records, seen = [], {}
    for session, trail_query, rows in sessions:
        for row in rows:
            guid = _text(row, "guid")
            trail = trail_query or "移動鎖利" in _text(row, "condition_type")
            # A stop and a take can share one guid: only the same conditions are the same record.
            identity = (guid, _text(row, "condition_content"))
            if guid and identity in seen:
                known = seen[identity]
                known["trail"] = known["trail"] or trail
                if known["query_session"] != session:
                    known["session"] = None
                continue
            status = _text(row, "status")
            state = condition_state(status, ended_words)
            attached = [_described(child, _child_state(child, state, status, ended_words))
                        for child in field(row, "TPSLRecord", None) or []]
            if not state:  # Sub-orders matter only when one outlives its parent.
                live = ((child, _child_state(child, state, status, ended_words)) for child in field(row, "detail_records", None) or [])
                attached += [_described(child, child_state) for child, child_state in live if child_state]
            record = dict(_described(row, state), session=session, query_session=session, trail=trail,
                          type=_text(row, "condition_type"), symbol=_text(row, "symbol"),
                          # "台積電 現股賣", "國票金 (2889)", "台指期202411 買"
                          name=re.split(r"[\s(（]", _text(row, "condition_symbol"))[0],
                          created=_text(row, "create_time"), attached=attached,
                          active=bool(state) or any(child["state"] != "ended" for child in attached))
            records.append(record)
            if guid:
                seen[identity] = record
    return records
