"""The 條件單 list of one account. Texts follow the official query examples
(GetConditionOrder, GetTrailOrder, stock and futures). All brokers are fake."""
from datetime import datetime
from types import SimpleNamespace as NS

import pytest

from fubon_bridge.condition_lines import condition_records
from fubon_bridge.mapping import TAIPEI
from test_bridge import fake_live_broker

AT = datetime(2026, 11, 10, 10, tzinfo=TAIPEI)
ENDED = ("刪除", "取消", "失效", "失敗", "成交", "過期", "到期", "結束", "完成")


def row(guid="G1", content="台指期202611成交價小於等於22,280點", status="洗價中(Y)", **extra):
    return NS(**{**dict(guid=guid, symbol="FITX202611", condition_type="觸價", condition_symbol="台指期202611 賣",
        condition_content=f"當自2026/11/10至2026/11/17內{content} 全部成交為止", action="下單(平倉)", condition_buy_sell="賣",
        condition_price="市價(IOC)", condition_volume="2口", condition_filled_volume="0口", create_time="2026-11-10 09:00:00",
        start_date="2026/11/10", status=status, error_message=None, detail_records=[], TPSLRecord=[]), **extra})


def one(**kwargs):
    record, = condition_records([("regular", False, [row(**kwargs)])], ENDED)
    return record


def listed(replies, kind="F"):
    """replies: {(method, night)} -> rows, or an error message."""
    broker, _, _ = fake_live_broker()
    calls = []
    def answer(method):
        def query(_account, **params):
            night = "Night" in str(params.get("market_type"))
            calls.append((method, night, bool(params)))
            reply = replies.get((method, night), [])
            return NS(is_success=False, message=reply) if isinstance(reply, str) else NS(is_success=True, data=reply)
        return query
    client = NS(get_condition_order=answer("get_condition_order"), get_trail_order=answer("get_trail_order"))
    broker.sdk = NS(stock=client, futopt=client)
    broker.accounts_raw[(kind, "15901", "123")] = NS()
    return broker.condition_list(dict(account_type=kind, broker_id="15901", account_id="123")), calls


def test_record_is_split_into_readable_fields():
    record = one()
    assert (record["name"], record["symbol"], record["side"], record["action"]) == ("台指期202611", "FITX202611", "Sell", "平倉")
    assert record["triggers"] == [dict(on="台指期202611", basis="成交價", comparison="<=", price=22280)]
    assert (record["quantity"], record["unit"], record["filled"], record["price_text"]) == (2, "口", 0, "市價(IOC)")
    assert (record["start"], record["end"]) == ("2026/11/10", "2026/11/17")
    assert (record["state"], record["active"], record["status"]) == ("comparing", True, "洗價中(Y)")


def test_conditions_that_are_not_prices_keep_the_brokers_words():
    record = one(content="台積電成交價大於等於575元，且 台積電成交總量大於等於1001張，且 台積電時間大於等於10:30:00")
    assert record["triggers"] == [dict(on="台積電", basis="成交價", comparison=">=", price=575),
                                  dict(text="台積電成交總量大於等於1001張"), dict(text="台積電時間大於等於10:30:00")]


def test_trail_text_has_a_period_but_no_invented_price():
    record = one(condition_content="從2026/08/02到2026/08/09內當國票金從1000(原始基準價)，下跌達10%，持續至預定張數全部成交或期限到達為止",
                 condition_symbol="國票金 (2889)", condition_type=None)
    assert record["name"] == "國票金" and (record["start"], record["end"]) == ("2026/08/02", "2026/08/09")
    assert record["triggers"] == [dict(text="國票金從1000(原始基準價)，下跌達10%，持續至預定張數全部成交或期限到達為止")]


def test_unreadable_fields_stay_empty_instead_of_guessed():
    record = one(condition_content=None, condition_buy_sell="", condition_volume="", condition_symbol=None, start_date="2026/11/10")
    assert record["triggers"] == [] and record["side"] is None and record["quantity"] is None
    assert (record["start"], record["end"]) == ("2026/11/10", "")


@pytest.mark.parametrize("status,state,active", [
    ("未生效(W)", "pending", True), ("條件單中止(I)", "unknown", True), ("", "unknown", True), ("部份成交", "unknown", True),
    ("條件單已刪除(C)", "ended", False), ("觸發-委託失敗(X)", "ended", False), ("全部成交", "ended", False)])
def test_only_a_clearly_ended_record_is_inactive(status, state, active):
    record = one(status=status)
    assert (record["state"], record["active"]) == (state, active)


def test_attached_exits_keep_a_filled_entry_active_but_not_a_deleted_one():
    exits = [row("T1", status="未生效(W)"), row("T1", content="台指期202611成交價大於等於22400點", status="未生效(W)")]
    filled, deleted = one(status="全部成交", TPSLRecord=exits), one(status="條件單已刪除(C)", TPSLRecord=exits)
    assert filled["state"] == "ended" and filled["active"] and [c["state"] for c in filled["attached"]] == ["pending"] * 2
    assert not deleted["active"] and [c["state"] for c in deleted["attached"]] == ["ended"] * 2


def test_both_futures_sessions_and_trails_are_read_once_and_labelled():
    result, calls = listed({("get_condition_order", False): [row("DAY")], ("get_condition_order", True): [row("NIGHT")],
                            ("get_trail_order", True): [row("TRAIL")]})
    assert [(r["guid"], r["session"], r["trail"]) for r in result["records"]] == [
        ("DAY", "regular", False), ("NIGHT", "afterhours", False), ("TRAIL", "afterhours", True)]
    assert result["failed"] == []
    assert sorted(calls) == sorted([(m, n, True) for m in ("get_condition_order", "get_trail_order") for n in (False, True)])


def test_stock_account_has_one_session():
    result, calls = listed({("get_condition_order", False): [row()]}, kind="S")
    assert len(result["records"]) == 1 and calls == [("get_condition_order", False, False), ("get_trail_order", False, False)]


def test_a_failed_part_is_reported_and_the_rest_is_kept():
    result, _ = listed({("get_condition_order", False): [row()], ("get_condition_order", True): "業務系統流量控管", ("get_trail_order", False): "查無資料"})
    assert [r["guid"] for r in result["records"]] == ["G1"]
    assert result["failed"] == [dict(session="afterhours", message="業務系統流量控管", trail=False)]


def test_a_trail_returned_by_both_queries_is_listed_once():
    result, _ = listed({("get_condition_order", True): [row("T")], ("get_trail_order", True): [row("T")]})
    record, = result["records"]
    assert record["trail"] is True and record["session"] == "afterhours"


def test_a_record_returned_for_both_sessions_does_not_claim_one():
    record, = condition_records([("regular", False, [row()]), ("afterhours", False, [row()])], ENDED)
    assert record["session"] is None and record["query_session"] == "regular"


def test_charts_and_the_list_share_one_read():
    broker, _, _ = fake_live_broker()
    calls = []
    broker.sdk.futopt.get_condition_order = lambda *_a, **k: calls.append(k) or NS(is_success=True, data=[row()])
    broker.sdk.futopt.get_trail_order = lambda *_a, **_k: NS(is_success=True, data=[])
    account = broker.account_rows()[0]
    broker.condition_lines(account, "TXFK6")
    assert len(broker.condition_list(account)["records"]) == 1 and len(calls) == 2


def test_the_chart_is_told_which_exits_it_may_move():
    """Through the real query: only what the App could place again as it is."""
    broker, _, _ = fake_live_broker()
    day = [row("G1", condition_price="範圍市價(IOC)"), row("G2", condition_price="22270點(ROD)")]
    broker.sdk.futopt.get_condition_order = lambda *_a, **k: NS(
        is_success=True, data=[] if "Night" in str(k.get("market_type")) else day)
    broker.sdk.futopt.get_trail_order = lambda *_a, **_k: NS(is_success=True, data=[])
    lines = broker.condition_lines(broker.account_rows()[0], "TXFK6")["conditions"]
    assert [(line["guid"], line["session"], line["adjustable"]) for line in lines] == [
        ("G1", "regular", True), ("G2", "regular", False)]


def test_two_conditions_sharing_one_guid_are_both_listed():
    pair = [row("G"), row("G", content="台指期202611成交價大於等於22400點")]
    assert len(condition_records([("regular", False, pair), ("afterhours", False, pair)], ENDED)) == 2
