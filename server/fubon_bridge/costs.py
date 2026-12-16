"""Fee and tax estimation shared by paper trading and trade review.

The TypeScript twin is ``src/lib/costs.ts``. Both load
``server/tests/fixtures/costs.json`` in their tests, so a change here needs the
same change there.
"""
from decimal import Decimal, ROUND_HALF_UP
import math

# 臺指、小台、微台：paper 與策略預設計入費稅的商品
INDEX_FUTURES = ('TXF', 'MXF', 'TMF')
FEE_KEYS = (*INDEX_FUTURES, 'STOCK_FUT', 'OTHER_FUT')

# 每口單邊手續費預設值（元）。依 d48a2ac7「期貨手續費依商品分別設定」的來回
# 微台 28／股期 40／其他期貨 28 換算為單邊；使用者保存的費率優先。
DEFAULT_FEE_PER_SIDE = {'TXF': 14.0, 'MXF': 14.0, 'TMF': 14.0, 'STOCK_FUT': 20.0, 'OTHER_FUT': 14.0}
# 股價類期貨期交稅率（單邊，契約價值的比例）
INDEX_FUTURES_TAX_RATE = 0.00002

STOCK_FEE_RATE = 0.001425
STOCK_MIN_FEE_ROUND = 20
STOCK_MIN_FEE_ODD = 1


def default_fee_per_side(product: str) -> float:
    return DEFAULT_FEE_PER_SIDE.get(product, DEFAULT_FEE_PER_SIDE['OTHER_FUT'])


def fee(fee_per_side: float, quantity: float) -> float:
    """One side's fee: per-lot fee × lots, rounded half-up to the cent."""
    return float((Decimal(str(fee_per_side)) * Decimal(str(quantity))).quantize(Decimal('.01'), rounding=ROUND_HALF_UP))


def round_half_up(x: float) -> int:
    """Round a non-negative number half-up. ``round`` would round half to even;
    the TypeScript twin uses the same ``floor(x + .5)`` expression, not ``Math.round``."""
    return math.floor(x + .5)


def futures_tax(price: float, multiplier: float, tax_rate: float, quantity: int = 1) -> int:
    """One side's futures transaction tax: each lot rounded half-up to a whole TWD, then × lots.
    Keep the operation order (price × multiplier × rate) identical to src/lib/costs.ts."""
    return round_half_up(price * multiplier * tax_rate) * quantity


def _apply_rate_yuan(notional_cents: int, rate: float) -> int:
    # Integer arithmetic so .5 boundaries round the same way as src/lib/costs.ts.
    if not notional_cents > 0 or not rate > 0:
        return 0
    scaled = round_half_up(rate * 1e10)
    a, b = int(notional_cents) * scaled, 100 * 10_000_000_000
    return (a * 2 + b) // (2 * b)


def stock_trade_fee(notional_cents: int, *, odd: bool, discount: float = 1, min_fee: int | None = None) -> int:
    """One stock order's brokerage fee in whole TWD, with the broker minimum."""
    if not notional_cents > 0:
        return 0
    value = _apply_rate_yuan(notional_cents, STOCK_FEE_RATE * discount)
    return max(min_fee if min_fee is not None else (STOCK_MIN_FEE_ODD if odd else STOCK_MIN_FEE_ROUND), value)


def stock_sell_tax(notional_cents: int, tax_rate: float) -> int:
    """Securities transaction tax on one sell, in whole TWD."""
    return _apply_rate_yuan(notional_cents, tax_rate)
