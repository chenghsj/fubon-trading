"""Chart lines of broker 條件單. Texts follow the official query examples
(smart-condition and smart-condition-future GetConditionOrder/GetConditionById);
the TMF202612 symbol form is what the official sandbox returned."""
from dataclasses import replace
from datetime import datetime
from types import SimpleNamespace as NS

import pytest

from fubon_bridge.condition_lines import contract_month, last_day, price_triggers, record_month
from fubon_bridge.mapping import TAIPEI
from test_bridge import fake_live_broker

AT = datetime(2026, 11, 10, 10, tzinfo=TAIPEI)


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    import fubon_bridge.broker as module
    monkeypatch.setattr(module, "now", lambda: AT)


def row(guid="G1", symbol="TXF202611", content="成交價小於等於22280點", status="洗價中(Y)", **extra):
    return NS(**{**dict(guid=guid, symbol=symbol, condition_type="觸價",
        condition_content=f"當自2026/11/10至2026/11/17內台指期202611{content} 全部成交為止",
        action="下單(平倉)", condition_buy_sell="賣", condition_volume="2口", condition_filled_volume="0口",
        status=status, detail_records=[], TPSLRecord=[]), **extra})


def read(day=(), night=(), code="TXFK6", mode="live"):
    broker, _, _ = fake_live_broker()
    broker.config = replace(broker.config, mode=mode)
    calls = []
    def query(_account, **params):
        calls.append(params)
        answer = night if "Night" in str(params.get("market_type")) else day
        return answer if isinstance(answer, NS) else NS(is_success=True, data=list(answer))
    broker.sdk.futopt.get_condition_order = query
    broker.sdk.futopt.convert_symbol = lambda root, month: {("FITX", "202611"): "TXFK6", ("FIMTX", "202611"): "MXFK6"}[root, month]
    return broker.condition_lines(broker.account_rows()[0], code), calls


def test_line_carries_direction_price_quantity_and_the_queried_session():
    result, calls = read(day=[row()], night=[row("G2", content="成交價大於等於22,500.5點", condition_volume="3口", condition_filled_volume="1口")])
    stop, take = result["conditions"]
    assert (stop["kind"], stop["comparison"], stop["price"], stop["side"], stop["quantity"], stop["unit"], stop["session"], stop["state"]) == (
        "stop", "<=", 22280, "Sell", 2, "口", "regular", "comparing")
    assert (take["kind"], take["comparison"], take["price"], take["quantity"], take["session"]) == ("take", ">=", 22500.5, 2, "afterhours")
    assert stop["end"] == take["end"] == "2026-11-17"
    assert result["unreadable"] == 0 and result["failed"] == [] and len(calls) == 2


def test_last_day_is_read_from_the_text_or_unknown():
    assert last_day("當自2024/11/15至2024/11/20內台指期") == "2024-11-20"
    assert last_day("成交價大於21000點") is None and last_day(None) is None


def test_short_position_exits_are_the_other_way_round():
    result, _ = read(day=[row(condition_buy_sell="買"), row("G2", content="成交價大於22500點", condition_buy_sell="買")])
    assert [(line["kind"], line["comparison"]) for line in result["conditions"]] == [("take", "<="), ("stop", ">")]


def test_only_the_same_contract_month_is_drawn():
    result, _ = read(day=[row(), row("G2", symbol="TXF202612"), row("G3", symbol="MXF202611"),
                          row("G4", symbol="FITX202611"), row("G5", symbol="FIMTX202611")])
    assert [line["guid"] for line in result["conditions"]] == ["G1", "G4"]
    assert result["unreadable"] == 0


def test_continuous_alias_uses_the_month_the_broker_resolves():
    broker, _, _ = fake_live_broker()
    broker.sdk.futopt.get_condition_order = lambda *_a, **_k: NS(is_success=True, data=[row()])
    broker.contract = lambda key: dict(code=key["code"], target_code="TXFK6")
    assert len(broker.condition_lines(broker.account_rows()[0], "TXFR1")["conditions"]) == 1


@pytest.mark.parametrize("status", ["條件單已刪除(C)", "觸發-委託失敗(X)", "已失效", "全部成交", "已過期"])
def test_ended_conditions_are_not_drawn(status):
    assert read(day=[row(status=status)])[0]["conditions"] == []


def expiring(day, status="條件單中止(I)"):
    return row(status=status, condition_content=f"當自2026/11/03至{day}內台指期202611成交價小於等於22280點 全部成交為止")


def test_a_suspended_condition_past_its_last_day_is_not_drawn():
    result = read(day=[expiring("2026/11/09")])[0]
    assert result["conditions"] == [] and result["unreadable"] == 0


@pytest.mark.parametrize("record", [
    expiring("2026/11/10"),                              # the last day itself
    expiring("2026/11/09", status="條件比對中"),          # the date alone does not end it
    expiring("2026/11/09", status=""),
    row(status="條件單中止(I)", condition_content="台指期202611成交價小於等於22280點 全部成交為止")])  # no period to read
def test_suspended_or_past_its_day_alone_stays_visible(record):
    assert len(read(day=[record])[0]["conditions"]) == 1


def test_before_the_night_session_closes_yesterday_is_not_past(monkeypatch):
    import fubon_bridge.broker as module
    monkeypatch.setattr(module, "now", lambda: datetime(2026, 11, 10, 4, 59, tzinfo=TAIPEI))
    assert len(read(night=[expiring("2026/11/09")])[0]["conditions"]) == 1
    monkeypatch.setattr(module, "now", lambda: datetime(2026, 11, 10, 5, tzinfo=TAIPEI))
    assert read(night=[expiring("2026/11/09")])[0]["conditions"] == []


def test_the_latest_period_in_a_combined_text_counts():
    text = "當自2026/11/03至2026/11/09內台指期202611成交價小於等於22280點，且自2026/11/03至2026/11/12內台指期202611成交價大於等於22000點 全部成交為止"
    assert len(read(day=[row(status="條件單中止(I)", condition_content=text)])[0]["conditions"]) == 2


def test_an_expired_suspended_exit_attached_to_a_filled_entry_is_not_drawn():
    exits = [expiring("2026/11/09"), expiring("2026/11/12", status="未生效(W)")]
    lines = read(day=[row(status="全部成交", TPSLRecord=exits)])[0]["conditions"]
    assert [line["end"] for line in lines] == ["2026-11-12"]


@pytest.mark.parametrize("status,state", [("條件比對中", "comparing"), ("未生效(W)", "pending"), ("", "unknown"), ("觸發-委託處理中", "unknown"), ("部份成交", "unknown")])
def test_unrecognised_status_stays_visible_as_unknown(status, state):
    line, = read(day=[row(status=status)])[0]["conditions"]
    assert line["state"] == state and line["status"] == (status or "狀態不明")


def test_what_cannot_be_read_is_counted_not_dropped():
    result, _ = read(day=[row(content="時間大於等於10:30:00"), row("G2", content="成交價低於某值"),
                          row("G3", symbol="FIXYZ202611"), row("G4", symbol="")])
    assert result["conditions"] == [] and result["unreadable"] == 4


def test_combined_conditions_are_marked():
    line, = read(day=[row(content="成交價大於等於575元，且 台指期202611成交總量大於等於1001口")])[0]["conditions"]
    assert line["combined"] is True and line["price"] == 575


def test_price_text_parser_does_not_read_volume_time_or_a_longer_number():
    assert price_triggers("台積電成交價大於等於580元 全部成交為止") == ([("成交價", ">=", 580.0)], False)
    assert price_triggers("台指期202411成交價小於20000點 全部成交為止")[0] == [("成交價", "<", 20000.0)]
    for text in ("成交總量大於等於1001張", "時間大於等於10:30:00", "成交價大於等於10:30", "成交價大於等於5%", None, ""):
        assert price_triggers(text)[0] == []


def child(guid, content, status):
    return NS(guid=guid, condition_content=f"當自2026/11/10至2026/11/17內台指期202611{content} 全部成交為止", action="下單(平倉)",
              condition_buy_sell="賣", condition_volume="2口", condition_filled_volume="0口", status=status)


def test_attached_exits_outlive_a_filled_entry_but_not_a_deleted_one():
    exits = [child("T1", "買進價大於等於22340元", "未生效(W)"), child("T2", "買進價小於等於22280元", "未生效(W)")]
    entry = dict(action="下單(新倉)", condition_buy_sell="買", TPSLRecord=exits)
    waiting = read(day=[row(**entry)])[0]["conditions"]
    assert [(line["guid"], line["kind"], line["state"]) for line in waiting] == [("G1", "other", "comparing"), ("T1", "take", "pending"), ("T2", "stop", "pending")]
    assert waiting[1]["basis"] == "買進價"
    for status in ("全部成交", "已完成", "已結束"):
        assert [line["guid"] for line in read(day=[row(status=status, **entry)])[0]["conditions"]] == ["T1", "T2"]
    for status in ("條件單已刪除(C)", "觸發-委託失敗(X)", "已失效"):
        assert read(day=[row(status=status, **entry)])[0]["conditions"] == []


def test_a_record_returned_for_both_sessions_is_drawn_once_without_a_session():
    line, = read(day=[row()], night=[row()])[0]["conditions"]
    assert line["session"] is None


def test_trailing_order_is_not_called_a_stop():
    line, = read(day=[row(condition_type="移動鎖利")])[0]["conditions"]
    assert line["kind"] == "trail"


def test_one_failed_session_is_reported_and_the_other_still_drawn():
    result, calls = read(day=[row()], night=NS(is_success=False, message="業務系統流量控管"))
    assert len(result["conditions"]) == 1 and len(calls) == 2
    assert result["failed"] == [dict(session="afterhours", message="業務系統流量控管")]


def test_no_data_reply_is_a_confirmed_none():
    empty = NS(is_success=False, message="查無資料")
    result, _ = read(day=empty, night=empty)
    assert result["conditions"] == [] and result["failed"] == []


def test_paper_never_asks_the_broker():
    with pytest.raises(ValueError, match="Paper"):
        read(day=[row()], mode="paper")


def test_waiting_for_the_quota_does_not_hold_the_order_lock(monkeypatch):
    import threading
    import fubon_bridge.broker as module
    broker, _, _ = fake_live_broker()
    broker.sdk.futopt.get_condition_order = lambda *_a, **_k: NS(is_success=True, data=[])
    free = []
    def wait():
        def attempt():
            got = broker.lock.acquire(blocking=False)
            free.append(got)
            if got:
                broker.lock.release()
        thread = threading.Thread(target=attempt)
        thread.start(); thread.join()
    monkeypatch.setattr(module.ACCOUNT_READS, "wait", wait)
    broker.condition_lines(broker.account_rows()[0], "TXFK6")
    assert free == [True, True]


def test_charts_asking_together_share_one_account_read(monkeypatch):
    import threading
    import time
    import fubon_bridge.broker as module
    monkeypatch.setattr(module.ACCOUNT_READS, "wait", lambda: None)
    broker, _, _ = fake_live_broker()
    calls = []
    def query(_account, **params):
        calls.append(params)
        time.sleep(0.02)
        return NS(is_success=True, data=[row(), row("G2", symbol="MXF202611")])
    broker.sdk.futopt.get_condition_order = query
    account, found = broker.account_rows()[0], {}
    def ask(code):
        found[code] = [line["guid"] for line in broker.condition_lines(account, code)["conditions"]]
    threads = [threading.Thread(target=ask, args=(code,)) for code in ("TXFK6", "MXFK6", "TMFK6")]
    [t.start() for t in threads]; [t.join() for t in threads]
    assert found == {"TXFK6": ["G1"], "MXFK6": ["G2"], "TMFK6": []} and len(calls) == 2
    key = next(iter(broker.condition_reads))
    broker.condition_reads[key] = (time.monotonic() - 1, *broker.condition_reads[key][1:])
    ask("TXFK6")
    assert len(calls) == 4


def test_stock_matches_by_code_in_lots():
    broker, _, _ = fake_live_broker()
    account = dict(account_type="S", broker_id="15901", account_id="9")
    broker.accounts_raw[("S", "15901", "9")] = NS()
    rows = [NS(guid="S1", symbol="2330", condition_type="多條件", condition_content="當自2024/03/14至2024/07/04內台積電成交價小於等於570元 全部成交為止",
               action="下單(當沖) ", condition_buy_sell="現股賣", condition_volume="5張", condition_filled_volume="0張", status="洗價中(Y)"),
            NS(guid="S2", symbol="2317", condition_content="", status="")]
    broker.sdk.stock = NS(get_condition_order=lambda _account: NS(is_success=True, data=rows))
    result = broker.condition_lines(account, "2330")
    line, = result["conditions"]
    assert (line["kind"], line["price"], line["quantity"], line["unit"], line["session"]) == ("stop", 570, 5, "張", "regular")
    assert result["unreadable"] == 0


def test_contract_months():
    assert contract_month("TMFL6", AT) == ("TMF", "202612")
    assert contract_month("TMFA7", AT) == ("TMF", "202701")
    assert contract_month("MX4L6", AT) == ("MX4", "202612")
    assert contract_month("TMFR1", AT) is None
    assert record_month("MX4202612", AT, None) == ("MX4", "202612")


MARKET = dict(condition_price="範圍市價(IOC)", condition_symbol="台指期202611 賣")


def adjustable(*rows, **sessions):
    return [line["adjustable"] for line in read(**(sessions or dict(day=list(rows))))[0]["conditions"]]


def test_an_exit_the_app_could_place_again_is_adjustable():
    assert adjustable(row(**MARKET), row("G2", content="成交價大於等於22500點", **MARKET)) == [True, True]


def test_a_stock_exit_at_market_until_the_close_is_adjustable():
    from fubon_bridge.broker import Broker
    from fubon_bridge.condition_lines import condition_lines
    def stock(**change):
        record = NS(**{**dict(guid="S1", symbol="2330", condition_type="觸價", condition_symbol="台積電 (2330)",
            condition_content="當自2026/11/10至2026/11/17內台積電成交價小於等於575元 全部成交為止", action="下單",
            condition_buy_sell="現股賣", condition_price="市價(ROD)", condition_volume="5張", condition_filled_volume="0張",
            status="洗價中(Y)", detail_records=[], TPSLRecord=[]), **change})
        return [line["adjustable"] for line in condition_lines([("regular", [record])], lambda _symbol: True, Broker._ENDED_CONDITION_WORDS)[0]]
    assert stock() == [True]
    assert stock(condition_price="市價(IOC)") == [False]  # the App places stock exits as ROD
    assert stock(condition_buy_sell="融資賣") == [False]


@pytest.mark.parametrize("change", [
    dict(condition_price="22,270點(ROD)"),  # limit exit: the limit price would be lost
    dict(condition_price=""),  # unknown: never assumed to be market
    dict(condition_price="市價(FOK)"),  # the App places futures exits as IOC
    dict(condition_price="市價(ROD)"),
    dict(content="成交價小於22280點"),  # only ≥ and ≤ can be placed
    dict(content="買進價小於等於22280點"),
    dict(content="成交價小於等於22280點，且 台指期202611成交總量大於等於1001口"),
    dict(condition_content="當自2026/11/10至2026/11/17內台指期202611成交價小於等於22280點 部份成交為止"),
    dict(condition_symbol="小型台指202611 賣"),  # fires on another product's price than the one it trades
    dict(condition_symbol=""),  # the ordered product cannot be told: not assumed to be the watched one
    dict(condition_content="當自2026/11/10至2026/11/17內成交價小於等於22280點 全部成交為止"),
    dict(status="未生效(W)"),
    dict(status="部份成交"),
    dict(condition_volume=""),
    dict(condition_volume="2口", condition_filled_volume="2口"),
    dict(action="下單(新倉)"),  # an entry, not an exit
    dict(condition_type="移動鎖利"),
    dict(guid=""),
])
def test_anything_that_would_come_back_different_is_not_adjustable(change):
    assert adjustable(row(**{**MARKET, **change})) == [False]


def test_entries_with_attached_exits_and_the_exits_themselves_are_not_adjustable():
    exits = [child("T1", "成交價大於等於22340點", "洗價中(Y)")]
    assert adjustable(row(TPSLRecord=exits, **MARKET)) == [False, False]
    assert adjustable(row(status="全部成交", TPSLRecord=exits, **MARKET)) == [False]


def test_a_record_of_unknown_session_is_not_adjustable():
    assert adjustable(day=[row(**MARKET)], night=[row(**MARKET)]) == [False]
    # One session unread: the other cannot rule out that it returns the record too.
    lost = NS(is_success=False, message="逾時")
    assert adjustable(day=[row(**MARKET)], night=lost) == [False]
    assert adjustable(day=lost, night=[row(**MARKET)]) == [False]


def test_a_guid_shared_by_two_conditions_is_not_adjustable():
    """Cancelling is by guid: replacing the stop would take the take with it."""
    assert adjustable(row(**MARKET), row(content="成交價大於等於22500點", **MARKET)) == [False]
