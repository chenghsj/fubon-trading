"""Golden cases shared with src/lib/costs.test.ts."""
import json
from pathlib import Path

import pytest

from fubon_bridge import costs

FIXTURE = json.loads((Path(__file__).parent / "fixtures/costs.json").read_text())


def test_defaults_match_typescript():
    assert costs.DEFAULT_FEE_PER_SIDE == FIXTURE["defaults"]["fee_per_side"]
    assert costs.INDEX_FUTURES_TAX_RATE == FIXTURE["defaults"]["index_futures_tax_rate"]
    assert set(costs.FEE_KEYS) == set(FIXTURE["defaults"]["fee_per_side"])


@pytest.mark.parametrize("case", FIXTURE["round_half_up"], ids=lambda c: repr(c["x"]))
def test_round_half_up(case):
    assert costs.round_half_up(case["x"]) == case["expected"]


@pytest.mark.parametrize("case", FIXTURE["futures_tax"], ids=lambda c: c["name"])
def test_futures_tax(case):
    assert costs.futures_tax(case["price"], case["multiplier"], case["tax_rate"], case["quantity"]) == case["expected"]


@pytest.mark.parametrize("case", FIXTURE["futures_tax_pct"], ids=lambda c: c["name"])
def test_trade_review_percent_rate(case):
    # trade_review receives the rate in percent and converts it once before futures_tax.
    assert costs.futures_tax(case["price"], case["multiplier"], case["tax_rate_pct"] / 100.0) == case["expected"]


@pytest.mark.parametrize("case", FIXTURE["fee"], ids=lambda c: c["name"])
def test_fee(case):
    assert costs.fee(case["fee_per_side"], case["quantity"]) == case["expected"]


@pytest.mark.parametrize("case", FIXTURE["stock_trade_fee"], ids=lambda c: c["name"])
def test_stock_trade_fee(case):
    assert costs.stock_trade_fee(case["notional_cents"], odd=case["odd"], discount=case["discount"], min_fee=case["min_fee"]) == case["expected"]


@pytest.mark.parametrize("case", FIXTURE["stock_sell_tax"], ids=lambda c: c["name"])
def test_stock_sell_tax(case):
    assert costs.stock_sell_tax(case["notional_cents"], case["tax_rate"]) == case["expected"]


def test_paper_default_policy_uses_shared_defaults():
    from fubon_bridge.paper import PaperBook
    book = PaperBook(lambda *_: None, costs=True)
    for root in costs.INDEX_FUTURES:
        policy = book._policy({"code": f"{root}L6", "security_type": "FUT"}, None)
        assert policy == dict(fee_per_side=costs.DEFAULT_FEE_PER_SIDE[root], tax_rate=costs.INDEX_FUTURES_TAX_RATE,
                              fee_source="assumed", configured=True)
