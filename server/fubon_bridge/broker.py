from copy import deepcopy
from datetime import date, datetime, time as datetime_time, timedelta
import json
import logging
from types import SimpleNamespace
import math
import re
import threading
import time
import uuid

from .account_rate import ACCOUNT_READS, ACCOUNT_WINDOW_SECONDS
from .condition_lines import condition_lines, condition_records, contract_month, record_month
from .config import Config, SANDBOX_URL
from .mapping import (TAIPEI, contract_from_ticker, enum_name, field, market_events, market_trades,
                      normalize_trade, now, number, snapshot, stamp, symbol_alias, unwrap)
from .paper import ACTIVE, PaperBook
from .option_catalog import OptionCatalog
from .portfolio_data import trading_date
from .market_session import MarketSessions
from .market_link import Attempt, Link, MarketConnectionError, RETRY_DELAYS, connect_within


# Whole-message replies Fubon uses for "no rows"; see Broker._order_results.
_EMPTY_ORDER_REPLIES = frozenset({"查無資料", "無資料", "無此資料", "查無紀錄", "查無委託資料"})

# Refused order changes and cancels (written to a file by the service entry point).
MUTATION_LOG = logging.getLogger("fubon_bridge.mutations")
LOG = logging.getLogger(__name__)


# Chart reads to Fubon's market-data service in flight at once, over all charts.
_CANDLE_READS = threading.BoundedSemaphore(8)


def _side_by_side(calls):
    """Run `(function, args)` calls at the same time; their results, in order.

    Daemon threads: a read the service never answers does not keep the process alive.
    The caller still waits for it, as it did when the reads ran one by one.
    """
    if len(calls) < 2:
        return [function(*args) for function, args in calls]
    results = [None] * len(calls)

    def run(index, function, args):
        with _CANDLE_READS:
            try:
                results[index] = (function(*args), None)
            except Exception as error:
                results[index] = (None, error)

    threads = [threading.Thread(target=run, args=(index, function, args), name="fubon-candles", daemon=True)
               for index, (function, args) in enumerate(calls)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    for _, error in results:
        if error:
            raise error
    return [result for result, _ in results]

# Seconds Broker.close() waits for the market-data sockets to finish closing.
MARKET_CLOSE_WAIT = 1.0


class OrderNotSent(ValueError):
    """An order this service refused before calling the SDK: it was certainly not sent."""


# Fubon's reply to a cancel or change of an order it no longer holds.
ORDER_GONE_CODE = "[8481800]"


def _gone_trade(trade):
    """The order as shown once the broker has said it does not exist: nothing left working."""
    status = trade["status"]
    status.update(status="Cancelled", cancel_quantity=max(0, status["order_quantity"] - status["deal_quantity"]),
                  msg="券商回覆委託單不存在；這筆已不在券商委託中")
    return trade


def _row_progress(row, account):
    """What the broker's own row says about an order: its status code and filled count."""
    return int(field(row, "status", 0)), int(field(row, "filled_lot" if account["account_type"] == "F" else "filled_qty", 0))


SDK_BROKEN_MESSAGE = "富邦 SDK 內部發生錯誤，已無法使用（常見原因是磁碟空間不足）；請騰出空間後重新啟動服務"


def is_sdk_panic(error):
    """True for a panic raised from the Fubon SDK's native code.

    pyo3 raises it as `pyo3_runtime.PanicException`, a BaseException, so no
    `except Exception` sees it; a thread-pool endpoint may wrap it in a group.
    After the first one the SDK's internal locks stay poisoned: every later
    call panics too, until the process is restarted.
    """
    if isinstance(error, BaseExceptionGroup):
        return any(is_sdk_panic(inner) for inner in error.exceptions)
    kind = type(error)
    return kind.__name__ == "PanicException" and kind.__module__.startswith("pyo3_runtime")



def _masked_trade_id(ident):
    """broker:account:date:seq with only the account's last 3 characters kept."""
    parts = str(ident).split(":")
    if len(parts) == 4:
        parts[1] = "*" + parts[1][-3:]
    return ":".join(parts)


# Allow for small differences between request and arrival times at Fubon.


class Broker:
    def __init__(self, config: Config, emit=lambda *_: None, sdk_factory=None, *, paper_store=None):
        self.config = config
        self.emit = emit
        self.sdk_factory = sdk_factory
        self.sdk = None
        # Set once the SDK has panicked; cleared only by building a new SDK object.
        self.sdk_broken = False
        self.lock = threading.RLock()
        self.accounts_raw = {}
        self.catalog = {}
        self.night_baselines = {}
        # The last two night sessions seen per (code, bar minutes). See `_previous_night`.
        self.night_rows = {}
        self.catalog_loaded = set()
        self.catalog_full = set()
        self.future_product_catalog = None
        self.quotes = {}
        self.raw_orders = {}
        self.trades = {}
        # Broker row id -> the id this order was first published under.
        self.order_aliases = {}
        # Fill callbacks, recorded on the SDK thread and applied under `lock`.
        self.fill_lock = threading.Lock()
        self.pending_fills = {}
        self.pushed_fills = {}
        # order id -> (filled quantity, executions summing to it)
        self.order_deals = {}
        self.cache_health = {}
        self.baseline_ids = {}
        # Orders the broker refused to cancel or change as nonexistent while its
        # order query still lists them as working (a day order after the close):
        # order id -> the row's status and filled count at that moment. Any later
        # movement of the row, or a pushed fill, shows the order is alive after all.
        self.gone_orders = {}
        self.subscriptions = {}
        self.sockets = {}
        self.connected_sockets = set()
        self.links = {}
        self.connect_timeout = 10
        self._retry_clock = time.monotonic
        self.error = None
        self.transitioning = False
        self.paper = PaperBook(emit,paper_store,costs=config.mode=='paper')
        self.instance_id = uuid.uuid4().hex
        self.options = OptionCatalog(self)
        self.market_sessions = MarketSessions(lambda **params: self._client('FUT').intraday.ticker(**params), clock=lambda: now())
        self.session_error = None
        self.pending_session_changes = set()
        self.tick_history_cache = {}
        self.tick_history_lock = threading.RLock()
        self.condition_reads = {}
        self.condition_read_lock = threading.Lock()
        if config.mode == "demo":
            self._demo_catalog()

    def connect(self):
        if self.config.mode == "demo":
            return
        try:
            cfg = self.config.with_credentials()
            self.config = cfg
            if cfg.mode != "sandbox" and not all((cfg.personal_id, cfg.api_key, cfg.cert_path, cfg.cert_password)):
                self.error = "尚未設定富邦連線資料；請開啟「富邦連線設定」儲存至 Keychain 並重新連線"
                return
            factory = self.sdk_factory
            if factory is None:
                from fubon_neo.sdk import FubonSDK
                factory = FubonSDK
            self.sdk_broken = False
            if cfg.mode == "sandbox":
                self.sdk = factory(30, 2, url=SANDBOX_URL)
                accounts = unwrap(self.sdk.login(cfg.personal_id, "12345678", cfg.cert_path, cfg.cert_password))
            else:
                self.sdk = factory()
                accounts = unwrap(self.sdk.apikey_login(cfg.personal_id, cfg.api_key, cfg.cert_path, cfg.cert_password))
            for account in accounts:
                kind = "F" if field(account, "account_type") == "futopt" else "S"
                key = (kind, str(field(account, "branch_no")), str(field(account, "account")))
                self.accounts_raw[key] = account
            if not self.accounts_raw:
                raise ValueError("登入未回傳可用帳戶")
            self.sdk.init_realtime()
            # Fills invalidate the baseline even when a callback has too little
            # data to safely reconstruct a Trade. Never invent a Filled row.
            self.sdk.set_on_futopt_order(self._on_order)
            self.sdk.set_on_order(self._on_order)
            self.sdk.set_on_futopt_filled(self._on_fill)
            self.sdk.set_on_filled(self._on_fill)
            self.sdk.set_on_order_futopt_changed(self._on_order)
            self.sdk.set_on_order_changed(self._on_order)
            self.sdk.set_on_event(self._on_sdk_event)
            if cfg.mode=='paper':
                self.paper.refresh()
                for trade in list(self.paper.orders.values()):
                    if trade['status']['status'] in ACTIVE:
                        # Expire old ROD before allowing a fresh quote to reach it.
                        self.paper.tick(trade['contract']['code'],{})
                        if self.paper.orders[trade['order']['id']]['status']['status'] in ACTIVE:
                            for quote_type in ('Tick','BidAsk'):
                                try:
                                    self.subscribe(trade['contract'],quote_type)
                                except MarketConnectionError:
                                    pass  # Registered; recovery replays it. Login itself succeeded.
        except Exception:
            # SDK errors can contain identity/certificate details. Keep them out
            # of browser responses and logs; diagnose login locally with the SDK.
            self.error = "富邦登入或行情初始化失敗；請檢查 SDK、API 權限及憑證設定"
            self.close()

    def close(self):
        # fugle-marketdata's disconnect() waits up to three seconds per socket for the
        # server to answer the close handshake. Nothing is read after this point, so the
        # feeds close side by side and a slow answer is not waited for: it finishes on
        # its own thread or ends with the process.
        closers = [threading.Thread(target=self._drop_socket, args=(socket,), name='fubon-market-close', daemon=True)
                   for socket in self.sockets.values()]
        for closer in closers:
            closer.start()
        deadline = time.monotonic() + MARKET_CLOSE_WAIT
        for closer in closers:
            closer.join(max(0.0, deadline - time.monotonic()))
        self.connected_sockets.clear()
        if self.sdk:
            self.sdk.shutdown()
        self.sdk = None

    @staticmethod
    def _drop_socket(socket):
        try:
            socket.disconnect()
        except Exception:
            pass

    def ready(self):
        if self.config.mode != "demo" and (self.error or not self.sdk):
            raise ValueError(self.error or "富邦尚未連線")

    def market_connected(self):
        if self.config.mode == "demo":
            return True
        needed = {sub["kind"] for sub in list(self.subscriptions.values())} | getattr(self,'extra_socket_requirements',set())
        return not self.session_error and bool(needed) and needed.issubset(self.connected_sockets)

    def account_rows(self):
        if not self.config.broker_orders:
            rows = [dict(account_type=kind, broker_id="LOCAL", account_id=f"{self.config.mode.upper()}-{kind}",
                person_id="", username="展示模擬帳戶" if self.config.mode == "demo" else "富邦行情／本機模擬帳戶",
                signed=self.config.mode == "demo" or bool(self.sdk and not self.error)) for kind in ("F", "S")]
            if self.config.mode=='paper':
                rows.append(dict(rows[0],account_id='PAPER-AUTO-F',username='Paper 策略專用模擬帳戶'))
            return rows
        return [dict(account_type=kind, broker_id=branch, account_id=account_id,
                person_id="", username=field(raw, "name", "富邦帳戶"), signed=True)
                for (kind, branch, account_id), raw in self.accounts_raw.items()]

    def account(self, selector):
        keys = ("account_type", "broker_id", "account_id")
        selected = [a for a in self.account_rows() if all(str(selector.get(k, "")) == str(a[k]) for k in keys)]
        if len(selected) != 1:
            raise ValueError("請選擇本服務目前環境的明確帳戶")
        if not selected[0]["signed"]:
            raise ValueError("富邦尚未連線，帳戶不可交易")
        return selected[0]

    def raw_account(self, account):
        return self.accounts_raw[(account["account_type"], account["broker_id"], account["account_id"])]

    def _client(self, security_type):
        self.ready()
        return self.sdk.marketdata.rest_client.stock if security_type == "STK" else self.sdk.marketdata.rest_client.futopt

    def session_for(self, contract):
        if contract['security_type'] == 'STK':
            return 'regular'
        if self.config.session != 'auto':
            return self.config.session
        return contract.get('market_session', 'regular')

    def _session_args(self, kind, listing=False, contract=None):
        if kind == "STK":
            return {}
        # Auto listings use the complete regular-session universe. Routing is
        # resolved separately for each concrete instrument, never globally.
        session = self.session_for(contract) if contract else self.config.session
        if listing:
            return {"session": "AFTERHOURS" if session == "afterhours" else "REGULAR"}
        return {"session": "afterhours"} if session == "afterhours" else {}

    def prime_night_reference(self, key):
        """Read the day session behind a futures night baseline.

        Market-data reads call this before they take the broker lock. Order
        placement never does: it only sees what has already been cached.
        """
        if self.config.session != 'auto' or self.config.mode == 'demo':
            return
        try:
            with self.lock:
                contract = self.market_contract(key)
                if contract['security_type'] != 'FUT' or contract.get('market_session') != 'afterhours':
                    return
                code = contract.get('target_code') or contract['code']
                cache_key = (code, contract['market_open'])
                entry = self.night_baselines.setdefault(cache_key, dict(retry_at=0, close=0, stale=set()))
                if time.monotonic() < entry['retry_at']:
                    return
                entry['retry_at'] = time.monotonic() + 30
                client = self._client('FUT').intraday
            quote = client.quote(symbol=code)
            ticker = client.ticker(symbol=code)
            close, previous = number(quote.get('closePrice')), number(quote.get('previousClose'))
            day = stamp(cache_key[1]).date().isoformat()
            if quote.get('date') != day or close <= 0 or previous <= 0:
                return
            with self.lock:
                entry['close'] = close
                # Fubon can roll the day quote and the day ticker at different times.
                entry['stale'] |= {previous, number(ticker.get('referencePrice'))} - {0}
                self.market_contract(key)
        except Exception:
            pass  # keep the last good read; without one the quote's own baseline stands

    def _night_entry(self, contract):
        code = contract.get('target_code') or contract['code']
        return self.night_baselines.get((code, contract.get('market_open')), {})

    def market_contract(self, key):
        with self.lock:
            contract = self.contract(key)
            if self.config.session != 'auto' or self.config.mode == 'demo' or contract['security_type'] == 'STK':
                return contract
            code = contract['code']
            row = self.market_sessions.resolve(symbol_alias(code))
            info = contract_from_ticker(row, contract['security_type'])
            info.update({k: row[k] for k in ('market_session', 'market_open', 'market_close')})
            entry = self._night_entry(info)
            if entry.get('close'):
                stale = info['reference'] <= 0 or info['reference'] in entry['stale']
                if stale:
                    # Price limits come from the same ticker row as the stale reference.
                    info['reference'], info['limits_stale'] = entry['close'], True
                entry['reference'] = info['reference']
            if row.get('settleDate'):
                info['delivery_month'] = row['settleDate'].replace('-', '')
            if info['security_type'] == 'OPT':
                info = self.options.enrich(info)
            self.catalog[info['code']] = info
            self.catalog_full.add(info['code'])
            if info['code'] != code:
                info = dict(info, code=code, target_code=info['code'])
            self.catalog[code] = info
            return self._future_info(deepcopy(info))

    def _demo_catalog(self):
        at = now()
        # Synthetic instruments use explicit DEMO names, never exchange quotes.
        month = at.month
        year = at.year
        for root, name, multiplier in [("TXF", "臺指期", 200), ("MXF", "小臺指", 50), ("TMF", "微型臺指", 10)]:
            code = f'{root}{"ABCDEFGHIJKL"[month-1]}{year%10}'
            row = contract_from_ticker(dict(symbol=code, name=f"{name}（展示資料）", referencePrice=25000,
                limitUpPrice=27500, limitDownPrice=22500,
                settlementDate=f"{year}-{month:02d}-28"), "FUT")
            row["multiplier"] = multiplier
            self.catalog[code] = row
            self.catalog[root+"R1"] = dict(row, code=root+"R1", target_code=code)
            self.catalog[root+"1!"] = dict(row, code=root+"1!", target_code=code)
        for code, name, price in [("2330", "台積電", 1000), ("2881", "富邦金", 80), ("0050", "元大台灣50", 50)]:
            self.catalog[code] = contract_from_ticker(dict(symbol=code, name=f"{name}（展示資料）",
                referencePrice=price, limitUpPrice=price*1.1, limitDownPrice=price*0.9), "STK")

    def contracts(self, kind):
        if kind not in {"STK", "FUT", "OPT"}:
            return []
        if self.config.mode == "demo":
            if kind == 'FUT':
                self._future_products()
            return [self._future_info(deepcopy(x)) for x in self.catalog.values() if x["security_type"] == kind and not x.get("target_code")]
        with self.lock:
            if kind == 'FUT':
                self._future_products()
            if kind not in self.catalog_loaded:
                client = self._client(kind)
                if kind == "STK":
                    for market in ("TSE", "OTC"):
                        rows = client.intraday.tickers(type="EQUITY", market=market).get("data", [])
                        for row in rows:
                            self.catalog[row["symbol"]] = contract_from_ticker(dict(row, exchange=market), kind)
                else:
                    rows = client.intraday.tickers(type="FUTURE" if kind == "FUT" else "OPTION",
                        exchange="TAIFEX", **self._session_args(kind, True)).get("data", [])
                    for row in rows:
                        if not row.get("isSpread"):
                            self.catalog[row["symbol"]] = contract_from_ticker(row, kind)
                self.catalog_loaded.add(kind)
            return [self._future_info(deepcopy(x)) for x in self.catalog.values() if x["security_type"] == kind and not x.get("target_code")]

    def _future_products(self):
        if self.future_product_catalog is None:
            if self.config.mode == 'demo':
                rows = [dict(symbol=row['root'], name=row['name'], contractSize=row.get('multiplier'),
                             underlyingSymbol=row.get('underlying_code', ''), tradingCurrency=row['currency'])
                        for row in self.catalog.values() if row['security_type'] == 'FUT' and not row.get('target_code')]
            else:
                rows = self._client('FUT').intraday.products(type='FUTURE', exchange='TAIFEX',
                                                          **self._session_args('FUT', True)).get('data', [])
            self.future_product_catalog = {row['symbol']: row for row in rows}
        return self.future_product_catalog

    def _future_info(self, row):
        if row['security_type'] != 'FUT':
            return row
        # Cached order reconciliation must not add a market REST dependency.
        product = (self.future_product_catalog or {}).get(row['root'])
        if product:
            # Products owns the stock relationship and contract specification;
            # Tickers owns the listed month. Never infer a stock from its name.
            underlying = product.get('underlyingSymbol') or ('IX0001' if row['root'] in {'TXF', 'MXF', 'TMF'} else None)
            row['underlying_code'] = underlying
            if product.get('contractType') in {'I', 'R', 'B', 'C', 'S', 'E'}:
                row['underlying_kind'] = product['contractType']
            if number(product.get('contractSize')) > 0:
                row['multiplier'] = number(product['contractSize'])
            if product.get('tradingCurrency'):
                row['currency'] = product['tradingCurrency']
        return row

    def future_roots(self):
        with self.lock:
            return [dict(root=root, name=product.get('name') or root)
                    for root, product in self._future_products().items()]

    def futures(self, root='', underlying_code='', delivery_month=''):
        with self.lock:
            self._future_products()
            return [row for row in self.contracts('FUT') if (not root or row['root'] == root)
                    and (not underlying_code or row.get('underlying_code') == underlying_code)
                    and (not delivery_month or row.get('delivery_month') == delivery_month)]

    def contract_info(self, key):
        """Public market lookup includes specifications even on a cold direct code."""
        with self.lock:
            row = self.market_contract(key)
            if row['security_type'] == 'FUT':
                self._future_products()
            if row['security_type'] == 'OPT':
                self.options._products()
                row = self.options.enrich(row)
                self.catalog[row['code']] = deepcopy(row)
                return row
            return self._future_info(row)

    def contract(self, key, *, refresh=False):
        code = key["code"].strip().upper()
        kind = key.get("security_type")
        if not re.fullmatch(r"[A-Z0-9!]{2,24}", code):
            raise ValueError("無效商品代碼")
        if kind is None:
            kind = self.catalog.get(code, {}).get('security_type') or (
                'STK' if code.isdigit() else 'OPT' if re.fullmatch(r'[A-Z0-9]{3}\d+[A-X]\d', code) else 'FUT')
        if kind not in {"STK", "FUT", "OPT"}:
            raise ValueError("此富邦轉接器支援股票、期貨與選擇權行情")
        with self.lock:
            cached = self.catalog.get(code)
            if cached and not refresh and not cached.get("target_code") and (self.config.mode == "demo" or code in self.catalog_full):
                if cached["security_type"] != kind:
                    raise ValueError("商品類型不符")
                return self._future_info(deepcopy(cached))
            if self.config.mode == "demo":
                if cached:
                    return self._future_info(deepcopy(cached))
                raise ValueError("展示模式僅提供自選清單中的展示商品")
            # Resolve aliases from Fubon, never trust a client-supplied target.
            row = (self.market_sessions.resolve(symbol_alias(code)) if self.config.session == 'auto' and kind != 'STK'
                   else self._client(kind).intraday.ticker(symbol=symbol_alias(code), **self._session_args(kind)))
            info = contract_from_ticker(row, kind)
            if row.get("settleDate"):
                info["delivery_month"] = row["settleDate"].replace("-", "")
            if kind == 'OPT':
                info = self.options.enrich(info)
            self.catalog[info["code"]] = info
            self.catalog_full.add(info["code"])
            if info["code"] != code:
                info = dict(info, code=code, target_code=info["code"])
            self.catalog[code] = info
            return self._future_info(deepcopy(info))

    def quote(self, contract, *, resolve_session=True):
        with self.lock:
            if resolve_session and self.config.session == 'auto':
                contract = self.market_contract(contract)
            if self.config.mode == "demo":
                ref = contract["reference"]
                step = .01 if ref < 100 else .5 if contract["security_type"] == "STK" else 1
                value = round((ref + math.sin(now().timestamp()/15)*step*15)/step)*step
                return dict(code=contract["code"], exchange=contract["exchange"], datetime=now().isoformat(),
                    reference=ref,
                    open=ref, high=ref+step*20, low=ref-step*20, close=value, average_price=ref,
                    buy_price=value-step, sell_price=value+step, buy_volume=10, sell_volume=10,
                    volume=1, total_volume=1000, amount=0, total_amount=0, change_price=value-ref,
                    change_rate=(value-ref)/ref*100, change_type="", tick_type="0", volume_ratio=0, yesterday_volume=0)
            row = self._client(contract["security_type"]).intraday.quote(
                symbol=contract.get("target_code") or contract["code"], **self._session_args(contract["security_type"], contract=contract))
            result = snapshot(row, contract["code"])
            reference = self._night_entry(contract).get("reference")
            if reference:
                result["reference"] = reference
                if result["close"] > 0:
                    result["change_price"] = result["close"] - reference
                    result["change_rate"] = result["change_price"] / reference * 100
            self.quotes[contract["code"]] = result
            return result

    @staticmethod
    def _day_session(at):
        """True when a futures bar starting at `at` belongs to the day session.

        The night session's last print is stamped 05:00, the minute the session
        ends, so the day side starts after it. As a day bar it would sit 225
        minutes before the 08:45 open: off the grid at 10, 30 and 60 minutes,
        and labelled into the day's first bar.
        """
        return 300 < at.hour * 60 + at.minute < 900

    @classmethod
    def _session_offset(cls, at):
        """Minutes since the futures session open: 08:45 day, 15:00 night."""
        minute = at.hour * 60 + at.minute
        return minute - 525 if cls._day_session(at) else (minute - 900) % 1440

    @classmethod
    def _session_label(cls, at, minutes):
        """Close label of the session-aligned bar holding a bar starting at `at`."""
        offset = cls._session_offset(at)
        opened = (at - timedelta(minutes=offset)).replace(second=0, microsecond=0)
        length = 300 if cls._day_session(at) else 840
        index = max(1, math.ceil((offset + 1) / minutes))
        return min(opened + timedelta(minutes=index * minutes), opened + timedelta(minutes=length))

    def _previous_night(self, code, timeframe, by_time):
        """Put back the night session Fubon has not published yet. True while it is still incomplete.

        At 15:00 the intraday night feed moves on to the new night. The night
        before it (part of today's trading date) reaches the history only later
        that evening. Until then a chart would join today's day session straight
        to the previous one, and every average reaching back that far is off.
        Each answer's latest night is kept, so that one can be put back.
        """
        at_call = now()
        minute = at_call.hour * 60 + at_call.minute
        stamps = sorted(by_time)
        nights = [at for at in stamps if not self._day_session(at)]
        with self.lock:
            # Two nights per key: tonight's must not push out the one it is needed beside.
            kept = self.night_rows.pop((code, timeframe), dict(seen=None, nights={}))
            if nights:
                last = nights[-1]
                opened = (last - timedelta(minutes=self._session_offset(last))).replace(second=0, microsecond=0)
                rows = {at: by_time[at] for at in nights if at >= opened}
                if len(kept["nights"].get(opened, dict(rows=()))["rows"]) <= len(rows):
                    kept["nights"][opened] = dict(
                        opened=opened, rows=rows, complete=at_call >= opened + timedelta(minutes=840))
                    kept["nights"] = {at: kept["nights"][at] for at in sorted(kept["nights"])[-2:]}
            if 300 <= minute < 900:
                # Between the sessions the intraday feed still holds last night: what was kept is all of it.
                kept["seen"] = at_call.date()
            self.night_rows[(code, timeframe)] = kept
            while len(self.night_rows) > 24:
                self.night_rows.pop(next(iter(self.night_rows)))
        if minute < 900:
            return False
        # This evening, with a day session today: the bar before that session should be a night bar.
        tonight = at_call.replace(hour=15, minute=0, second=0, microsecond=0)
        day_open = tonight.replace(hour=8, minute=45)
        if not any(day_open <= at < tonight for at in stamps):
            return False
        before = [at for at in stamps if at < day_open]
        if not before or not self._day_session(before[-1]):
            return False
        with self.lock:
            usable = [each for (kept_code, minutes), each in self.night_rows.items()
                      if kept_code == code and timeframe % minutes == 0]
        found = [night for each in usable for night in each["nights"].values() if before[-1] < night["opened"] < day_open]
        if not found:
            # Looked at earlier today and there was no such night: it did not trade, nothing is due.
            return not any(each["seen"] == at_call.date() for each in usable)
        best = max(found, key=lambda night: (night["complete"], max(night["rows"])))
        for at, row in best["rows"].items():
            by_time.setdefault(at, row)
        return not best["complete"]

    @staticmethod
    def _off_grid(response, period, grid):
        rows = response.get("data", [])
        return period > 1 and bool(rows) and (
            str(response.get("timeframe")) != str(period)
            or any(grid(stamp(row["date"])) % period for row in rows))

    @staticmethod
    def _off_grid_reason(response, period, grid):
        """What `_off_grid` objected to, for the server log."""
        if str(response.get("timeframe")) != str(period):
            return f"answered at timeframe {response.get('timeframe')!r}"
        return "bar at %s" % next(row["date"] for row in response["data"] if grid(stamp(row["date"])) % period)

    @classmethod
    def _candle_rows(cls, queries, session, grid=None):
        # Retry the whole session at 1m if a response is off-grid. Mixing
        # widths on overlapping historical/intraday rows double-counts volume.
        grid = grid or (lambda at: at.minute)
        native = int(session["timeframe"])
        for period in (native, 1) if native > 1 else (1,):
            combined = []
            for fetch, params, allow_missing in queries:
                try:
                    response = fetch(**params, **dict(session, timeframe=str(period)))
                except Exception as error:
                    if not allow_missing or getattr(error, "status_code", None) != 404:
                        raise
                    continue
                if cls._off_grid(response, period, grid):
                    break
                combined.extend(response.get("data", []))
            else:
                return combined

    @classmethod
    def _chart_candle_rows(cls, queries, sessions, grid=None):
        """`_candle_rows` of every session, with the reads sent side by side.

        A chart needs up to four reads (day and night, history and today). They
        do not depend on each other, so the wait is the slowest one, not the sum.
        """
        grid = grid or (lambda at: at.minute)

        def read(query, session, period):
            fetch, params, allow_missing = query
            try:
                return fetch(**params, **dict(session, timeframe=str(period))), None
            except Exception as error:
                if allow_missing and getattr(error, "status_code", None) == 404:
                    return None, None
                return None, error

        def collect(session, period, answers):
            # Same order and same stop as `_candle_rows`: an off-grid answer ends
            # the pass before a later read's error would be looked at.
            combined = []
            for response, error in answers:
                if error:
                    raise error
                if response is None:
                    continue
                if cls._off_grid(response, period, grid):
                    # Reading a session again at 1m is many times the rows. Say what
                    # caused it, so a slow chart can be traced to the answer behind it.
                    logging.getLogger("uvicorn.error").info(
                        "kbars: %s %sm answer is off the grid (%s), reading that session again at 1m",
                        session.get("session", "regular"), period, cls._off_grid_reason(response, period, grid))
                    return None
                combined.extend(response.get("data", []))
            return combined

        periods = [int(session["timeframe"]) for session in sessions]
        answers = iter(_side_by_side([(read, (query, session, period))
                                      for session, period in zip(sessions, periods) for query in queries]))
        rows = [collect(session, period, [next(answers) for _ in queries])
                for session, period in zip(sessions, periods)]
        again = [index for index, found in enumerate(rows) if found is None]
        answers = iter(_side_by_side([(read, (query, sessions[index], 1)) for index in again for query in queries]))
        for index in again:
            rows[index] = collect(sessions[index], 1, [next(answers) for _ in queries])
        return [row for found in rows for row in found]

    def _is_near_month(self, contract):
        """True when a concrete monthly future is today's near month (R1)."""
        code = contract["code"]
        if contract["security_type"] != "FUT" or contract.get("target_code") or not re.fullmatch(r"[A-Z0-9]+[A-L]\d", code):
            return False
        try:
            near = self.contract(dict(code=f"{code[:-2]}R1", security_type="FUT"))
        except Exception:
            return False
        return near.get("target_code") == code

    def kbars(self, key, start, end, *, all_sessions=False, timeframe=1, session_aligned=False, near_month_history=False):
        if type(timeframe) is not int or timeframe not in (1, 3, 5, 10, 15, 30, 60):
            raise ValueError("不支援的分 K 週期")
        contract = self.market_contract(key)
        # 近月合約的圖表歷史改讀近月連續（1!）：換月後兩者是同一個合約，
        # 換月前則接上前一個近月，和富邦 App 的「近月」一致。
        near_month = bool(near_month_history) and all_sessions and self.config.mode != "demo" and self._is_near_month(contract)
        start_date, end_date = date.fromisoformat(start), date.fromisoformat(end)
        if end_date < start_date or (end_date-start_date).days > 365:
            raise ValueError("歷史資料區間須為 0–365 天")
        result = dict(datetime=[], Open=[], High=[], Low=[], Close=[], Volume=[], Amount=[])
        if self.config.mode == "demo":
            # Synthetic one-minute candles. No real calendar/performance claims.
            for day in range((end_date-start_date).days+1):
                current = start_date+timedelta(days=day)
                if current.weekday() >= 5:
                    continue
                for minute in range(300):
                    at = datetime.combine(current, datetime.min.time(), TAIPEI)+timedelta(hours=8, minutes=45+minute)
                    if at > now():
                        break
                    price = contract["reference"] + round(math.sin(at.timestamp()/300)*10)
                    result["datetime"].append((at+timedelta(minutes=1)).isoformat())
                    for column, value in [("Open", price), ("High", price+2), ("Low", price-2), ("Close", price+1), ("Volume", 10), ("Amount", 0)]:
                        result[column].append(value)
            return result
        with self.lock:
            kind = contract["security_type"]
            client = self._client(kind)
            today = now().date()
            # Chart history spans both sessions, independent of the quote/order
            # session. Strategy callers keep their single-session feed.
            include_both_sessions = all_sessions and kind == "FUT"
            if not all_sessions or kind not in ("STK", "FUT") or (kind == "FUT" and timeframe == 3):
                timeframe = 1
            # 富邦原生期貨分 K 從開盤起算（日盤 08:45、夜盤 15:00）。session_aligned
            # 直接沿用，label 為「開盤 + N 根」；否則維持整點對齊。
            session_aligned = bool(session_aligned) and include_both_sessions
            grid = self._session_offset if session_aligned else None
            if include_both_sessions:
                # Native day bars start at 08:45. For wall-clock boundaries use
                # the largest aligned divisor.
                day_period = timeframe if session_aligned else math.gcd(timeframe, 45)
                sessions = ({"timeframe": str(day_period)},
                            {"session": "afterhours", "timeframe": str(timeframe)})
            else:
                sessions = (dict(self._session_args(kind, contract=contract), timeframe=str(timeframe)),)
            if timeframe > 1:
                result["timeframe"] = timeframe
            # Night history is indexed by the next trading day. Include today's
            # published bars even if intraday already serves the next night.
            history_end = min(end_date, today if include_both_sessions else today - timedelta(days=1))
            queries = []
            if start_date <= history_end:
                if kind == "STK":
                    params = dict(symbol=contract["code"], **{"from": start, "to": history_end.isoformat()}, sort="asc")
                else:
                    resolved = contract.get("target_code") or contract["code"]
                    # Adjusted futures can have digits in the root (e.g. JZ1).
                    # Do not treat an option strike as part of the root.
                    pattern = r"([A-Z0-9]+)([A-L])(\d)" if kind == "FUT" else r"([A-Z]+)([A-L])(\d)"
                    match = re.fullmatch(pattern, resolved)
                    if not match:
                        raise ValueError("此商品尚未支援歷史分 K 轉換")
                    root, month, digit = match.groups()
                    # Derive decade from the authoritative expiry metadata.
                    expiry_year = contract.get("delivery_date", "")[:4]
                    year = int(expiry_year) if expiry_year.isdigit() else now().year//10*10+int(digit)
                    alias = symbol_alias(contract["code"])
                    continuous = re.fullmatch(r"([A-Z]+)([123]!)", alias)
                    if continuous:
                        root, contract_month = continuous.groups()
                    elif near_month:
                        contract_month = "1!"
                        result["near_month_continuous"] = True
                    else:
                        contract_month = f'{year}{"ABCDEFGHIJKL".index(month)+1:02d}'
                    params = dict(product=root, contractMonth=contract_month,
                                  **{"from": start, "to": history_end.isoformat()}, sort="asc")
                queries.append((client.historical.candles, params, True))
            if end_date >= today:
                params = dict(symbol=contract.get("target_code") or contract["code"], sort="asc")
                queries.append((client.intraday.candles, params, include_both_sessions))
        # The reads run outside the lock: quotes and orders do not wait behind a
        # chart, and a chart does not wait behind them.
        began = time.monotonic()
        rows = self._chart_candle_rows(queries, sessions, grid)
        # The server log is uvicorn's; a slow chart shows there how long Fubon took to answer.
        logging.getLogger("uvicorn.error").info(
            "kbars %s %sm %s..%s: %d reads, %d rows, %.0f ms", contract["code"], timeframe, start, end,
            len(queries) * len(sessions), len(rows), (time.monotonic() - began) * 1000)
        # Prefer a valid intraday update on overlap. Empty placeholders
        # cannot erase a published minute or create an artificial bar.
        by_time = {stamp(r["date"]): r for r in rows
                   if all(r.get(k) is not None for k in ("open", "high", "low", "close"))}
        if include_both_sessions and end_date >= today and self._previous_night(contract["code"], timeframe, by_time):
            result["pending_night"] = True
        for at, row in sorted(by_time.items()):
            # Fubon labels the start. Group only after de-duplicating
            # history/intraday overlaps, then label by the closing time.
            close = (self._session_label(at, timeframe) if session_aligned
                     else at + timedelta(minutes=timeframe - at.minute % timeframe))
            label = close.isoformat()
            if result["datetime"] and result["datetime"][-1] == label:
                result["High"][-1] = max(result["High"][-1], number(row["high"]))
                result["Low"][-1] = min(result["Low"][-1], number(row["low"]))
                result["Close"][-1] = number(row["close"])
                result["Volume"][-1] += number(row.get("volume"))
                continue
            result["datetime"].append(label)
            for column in ("Open", "High", "Low", "Close", "Volume"):
                result[column].append(number(row.get(column.lower())))
            result["Amount"].append(0)
        return result

    def outcome_candles(self, kind, code, start, end):
        """One-minute bars of one contract, to grade saved chart analyses.

        A concrete future reads the contract month its code names, so expired
        months still load without a live ticker. Rows carry their start time
        and the session they came from.
        """
        code = str(code or "").strip().upper()
        if kind not in ("FUT", "STK") or not re.fullmatch(r"[A-Z0-9!]{2,24}", code):
            raise ValueError("無效商品代碼")
        start_date, end_date = date.fromisoformat(start), date.fromisoformat(end)
        if end_date < start_date or (end_date - start_date).days > 62:
            raise ValueError("驗證區間須為 0–62 天")
        if self.config.mode == "demo":
            # Synthetic bars would grade real saved analyses, and final grades are kept.
            raise ValueError("示範模式沒有真實行情，無法評分")
        today = now().date()
        live = code
        if kind == "STK":
            history = dict(symbol=code)
        else:
            continuous = re.fullmatch(r"([A-Z]+)([123]!)", symbol_alias(code))
            match = re.fullmatch(r"([A-Z0-9]+)([A-L])(\d)", code)
            if continuous:
                product, month = continuous.groups()
                live = None
                if end_date >= today:
                    # Today's bars come from the contract the alias points to now.
                    live = self.contract(dict(code=code, security_type=kind)).get("target_code")
            elif match:
                product, letter, digit = match.groups()
                # The code holds the year's last digit; the analysis date fixes the decade.
                year = start_date.year // 10 * 10 + int(digit)
                if year < start_date.year:
                    year += 10
                month_number = "ABCDEFGHIJKL".index(letter) + 1
                month = f"{year}{month_number:02d}"
                first = date(year, month_number, 1)
                if today > first + timedelta(days=(2 - first.weekday()) % 7 + 14):
                    # Past the third Wednesday the month has settled: no intraday bars to ask for.
                    live = None
            else:
                raise ValueError("此商品尚未支援歷史分 K 轉換")
            history = dict(product=product, contractMonth=month)
        history_end = min(end_date, today if kind == "FUT" else today - timedelta(days=1))
        sessions = ({"timeframe": "1"}, {"session": "afterhours", "timeframe": "1"}) if kind == "FUT" else ({"timeframe": "1"},)
        with self.lock:
            client = self._client(kind)

        def locked(read):
            # One call at a time holds the lock, so an order never waits behind a whole window.
            def call(**params):
                with self.lock:
                    return read(**params)
            return call

        queries = []
        piece = start_date
        while piece <= history_end:
            # One-minute history is read a month at a time, as the learning download does.
            piece_end = min(history_end, piece + timedelta(days=30))
            params = dict(history, sort="asc", **{"from": piece.isoformat(), "to": piece_end.isoformat()})
            queries.append((locked(client.historical.candles), params, True))
            piece = piece_end + timedelta(days=1)
        if end_date >= today and live:
            queries.append((locked(client.intraday.candles), dict(symbol=live, sort="asc"), True))
        rows = {}
        try:
            for session in sessions:
                tag = session.get("session", "regular")
                # Later queries win on overlap, so intraday replaces a stale history row.
                for row in self._candle_rows(queries, session):
                    if all(row.get(k) is not None for k in ("open", "high", "low", "close")):
                        at = stamp(row["date"])
                        rows[at] = dict(time=at.isoformat(), open=number(row["open"]), high=number(row["high"]),
                                        low=number(row["low"]), close=number(row["close"]), session=tag)
        except Exception as error:
            # SDK and payload errors can carry vendor details; the scorecard shows this text.
            LOG.warning("outcome candles failed code=%s: %s", code, type(error).__name__)
            raise ValueError("歷史行情查詢失敗；請確認行情權限、連線與日期") from None
        return [rows[at] for at in sorted(rows)]

    def research_candles(self, kind, symbol, month, start, end):
        """Read explicit expired contract months without resolving a live ticker."""
        if self.config.mode == "demo":
            rows = []
            first, last = date.fromisoformat(start), date.fromisoformat(end)
            for day in range((last-first).days+1):
                current = first+timedelta(days=day)
                if current.weekday() >= 5:
                    continue
                base = 25000 if kind == "FUT" else 100 + int(symbol) % 400
                for minute in range(270):
                    at = datetime.combine(current, datetime.min.time(), TAIPEI)+timedelta(hours=9, minutes=minute)
                    # Synthetic correlated paths exercise both filter outcomes, never market performance.
                    x = minute / 12 + current.toordinal() % 7
                    scale = 1 if kind == "FUT" else base / 25000
                    o = base + scale * (30*math.sin(x)+minute*.15)
                    c = base + scale * (30*math.sin(x+.09)+minute*.15)
                    if kind == "FUT":
                        o, c = round(o), round(c)
                    rows.append(dict(date=at.isoformat(), open=o, high=max(o,c)+2*scale,
                        low=min(o,c)-2*scale, close=c, volume=10+minute%17))
            return rows
        with self.lock:
            client = self._client(kind)
            params = dict(timeframe="1", sort="asc", **{"from": start, "to": end})
            if kind == "STK":
                params["symbol"] = symbol
            else:
                params.update(product=symbol, contractMonth=month, session="regular")
            try:
                return client.historical.candles(**params).get("data", [])
            except Exception as error:
                if getattr(error, "status_code", None) == 404:
                    return []
                raise ValueError(f"{symbol} 歷史行情查詢失敗；請確認行情權限、連線與日期") from None

    def learning_candles(self, kind, symbol, start, end, *, session='regular'):
        """Read-only continuous history, preserving actual contract months per row."""
        if self.config.mode == 'demo':
            if kind == 'FUT':
                from .strategy_session import schedule
                profile = 'afterhours' if session == 'afterhours' else 'regular'
                spec = schedule(profile)
                rows = []
                first, last = date.fromisoformat(start), date.fromisoformat(end)
                for n in range((last-first).days+1):
                    trading_day = first+timedelta(days=n)
                    if trading_day.weekday() >= 5:
                        continue
                    opening_day = trading_day
                    if profile == 'afterhours':
                        opening_day -= timedelta(days=1)
                        while opening_day.weekday() >= 5:
                            opening_day -= timedelta(days=1)
                    begin = spec.window(opening_day)[0]
                    for minute in range(spec.duration):
                        x = minute/12+opening_day.toordinal()%7
                        o,c = round(25000+30*math.sin(x)+minute*.04),round(25000+30*math.sin(x+.09)+minute*.04)
                        rows.append(dict(date=(begin+timedelta(minutes=minute)).isoformat(),open=o,high=max(o,c)+2,low=min(o,c)-2,close=c,volume=10+minute%17,contractMonth=trading_day.strftime('%Y%m')))
                return rows
            rows = self.research_candles(kind,symbol,'',start,end)
            return [dict(row,contractMonth=row['date'][:7].replace('-','')) for row in rows] if kind=='FUT' else rows
        with self.lock:
            params = dict(timeframe='1',sort='asc',**{'from':start,'to':end})
            params.update(dict(symbol=symbol) if kind=='STK' else dict(product=symbol,contractMonth='1!',session=session))
            try:
                return self._client(kind).historical.candles(**params).get('data',[])
            except Exception as error:
                if getattr(error,'status_code',None)==404:
                    return []
                raise ValueError('跨月歷史下載失敗，請檢查行情權限、日期或稍後重試；已保存批次可續傳') from None

    def ticks(self, key, requested_date, count=500, *, all_day=False):
        contract = self.market_contract(key)
        result = dict(datetime=[], close=[], volume=[], bid_price=[], bid_volume=[], ask_price=[], ask_volume=[], tick_type=[])
        requested = date.fromisoformat(requested_date)
        if abs((requested - now().date()).days) > 4:
            raise ValueError("富邦此介接的逐筆查詢僅支援當日；歷史分析請使用分 K")
        if not isinstance(count, int) or isinstance(count, bool) or not 1 <= count <= 500:
            raise ValueError('最近逐筆筆數須為 1–500')
        cache_key = (contract['security_type'], contract['code'], requested_date, self.session_for(contract))
        if self.config.mode == "demo":
            if requested != now().date():
                raise ValueError('展示逐筆僅提供當日合成資料')
            q = self.quote(contract)
            rows = [dict(price=q["close"], size=1, bid=q["buy_price"], ask=q["sell_price"], time=int(now().timestamp()*1e6))]
            source_date, limited = now().date().isoformat(), False
        else:
            with self.tick_history_lock:
                cached = self.tick_history_cache.get(cache_key)
                if all_day and cached and time.monotonic() - cached[0] < 15:
                    return deepcopy(cached[1])
                params = dict(symbol=contract.get('target_code') or contract['code'], limit=500 if all_day else count,
                              sort='asc' if all_day else 'desc', **self._session_args(contract['security_type'], contract=contract))
                client = self._client(contract['security_type']).intraday
                rows, previous_end, source_date, limited = [], None, None, False
                while True:
                    payload = client.trades(**params, **({'offset': len(rows)} if all_day else {}))
                    current_date = date.fromisoformat(payload['date']).isoformat()
                    if current_date != requested_date:
                        raise ValueError(f'富邦逐筆目前僅提供 {current_date} 交易日，無法查詢指定歷史日')
                    if source_date is not None and source_date != current_date:
                        raise ValueError('逐筆來源已換日，請重新載入')
                    source_date = current_date
                    page = payload['data']
                    if not isinstance(page, list):
                        raise ValueError('富邦逐筆回傳格式不完整')
                    if page:
                        end = (page[-1].get('time'), page[-1].get('serial'))
                        if all_day and end == previous_end:
                            raise ValueError('逐筆分頁沒有前進，已停止以避免重複資料')
                        previous_end = end
                    rows.extend(page)
                    if not all_day or len(page) < 500:
                        break
                    if len(rows) >= 50_000:
                        limited = True
                        break
        seen = {}
        for row in sorted(rows, key=lambda item: (item['time'], str(item.get('serial', '')))):
            if row.get('isTrial'):
                continue
            if isinstance(row.get('price'), bool) or isinstance(row.get('size'), bool) or not isinstance(row.get('price'), (int, float)) or not math.isfinite(row['price']) or row['price'] <= 0 or not isinstance(row.get('size'), (int, float)) or not math.isfinite(row['size']) or row['size'] < 0:
                raise ValueError('富邦逐筆回傳缺少有效成交價量')
            if row.get('serial') is not None:
                identity = (row['time'], row['serial'])
                if identity in seen:
                    if seen[identity] != row:
                        raise ValueError('富邦逐筆分頁內容衝突，請重新載入')
                    continue
                seen[identity] = row
            result["datetime"].append(stamp(row["time"]).isoformat())
            for key_, value in [("close", row['price']), ("volume", row['size']),
                    ("bid_price", row.get("bid", 0)), ("ask_price", row.get("ask", 0)),
                    ("bid_volume", 0), ("ask_volume", 0), ("tick_type", 0)]:
                result[key_].append(value)
        result.update(source_date=source_date, limited=limited, complete=bool(all_day and not limited),
                      message=f'{source_date} 交易日逐筆；'+('已達 50,000 筆上限，未確認完整性' if limited else '僅提供目前交易日，非歷史逐筆服務'))
        if all_day:
            with self.tick_history_lock:
                if len(self.tick_history_cache) >= 12:
                    self.tick_history_cache.pop(next(iter(self.tick_history_cache)))
                self.tick_history_cache[cache_key] = (time.monotonic(), deepcopy(result))
        return result

    def _on_sdk_event(self, code, *args):
        if str(code) in {"300", "301", "302", "303", "304", "500"}:
            self.error = "富邦交易連線已中斷，請重啟服務並重新登入；委託結果請向券商核對"
            self.emit("fubon_reconcile_required", {"reason": "broker_disconnected"})
        # Account connection events require manual re-establishment rather than
        # silently keeping a trading session marked healthy.
        for key in self.cache_health:
            self.cache_health[key] = False

    def _on_fill(self, *args):
        for key in self.cache_health:
            self.cache_health[key] = False
        # SDK thread: only record. The broker lock may be held by a slow query.
        try:
            self._record_fill(args[-1] if args else None)
        except Exception:
            pass  # An unreadable callback still triggers reconciliation below.
        # The terminal consumes this event to request authoritative reconciliation.
        self.emit("fubon_reconcile_required", {"reason": "broker_fill"})

    def _record_fill(self, row):
        def text(name):
            return str(field(row, name, "") or "").strip()
        order_no, filled_no = text("order_no"), text("filled_no")
        if not order_no or not filled_no.strip("0") or not text("account"):
            return
        if text("symbol_leg2"):
            return  # One leg of a spread does not say how much of the order is done.
        quantity = next((v for name in ("filled_lots", "filled_lot", "filled_qty")
                         if (v := field(row, name, None))), 0)
        quantity = float(quantity)
        if not math.isfinite(quantity) or quantity <= 0:
            return
        key = (text("branch_no"), text("account"), text("date"), order_no, filled_no)
        with self.fill_lock:
            self.pending_fills.setdefault(key, (row, quantity))
            while len(self.pending_fills) > 1024:
                self.pending_fills.pop(next(iter(self.pending_fills)))

    def _apply_fills(self):
        """Advance orders by fills the broker pushed. Caller holds `lock`.

        Only a fill that names exactly one known order (account, order number,
        side and contract) is used; anything else waits for an order query.
        """
        with self.fill_lock:
            pending = list(self.pending_fills.items())
        for key, (row, quantity) in pending:
            branch, number_, _, order_no, _ = key
            found = []
            for trade in self.trades.values():
                order, account = trade["order"], trade["order"]["account"]
                if (order["ordno"] != order_no or str(account["broker_id"]) != branch
                        or str(account["account_id"]) != number_
                        or order["action"] != enum_name(field(row, "buy_sell", ""))):
                    continue
                try:
                    if self._row_contract(row, account)["code"] != trade["contract"]["code"]:
                        continue
                except Exception:
                    continue
                found.append(trade)
            if len(found) != 1:
                continue
            order = found[0]["order"]
            if found[0]["contract"]["security_type"] == "STK" and order["order_lot"] == "Common":
                quantity /= 1000
            self.pushed_fills.setdefault(order["id"], {})[key] = quantity
            if self.gone_orders.pop(order["id"], None):
                # A fill pushed after "does not exist": the order was real; show the broker's row again.
                self._remember(self.raw_orders[order["id"]], found[0]["contract"], order["account"])
            with self.fill_lock:
                self.pending_fills.pop(key, None)
        for ident, fills in self.pushed_fills.items():
            trade = self.trades.get(ident)
            if not trade or trade["status"]["status"] not in ACTIVE:
                continue
            status = trade["status"]
            total = sum(fills.values())
            open_quantity = status["order_quantity"] - status["cancel_quantity"]
            if total <= status["deal_quantity"] or total > open_quantity + 1e-9:
                continue
            if float(total).is_integer():
                total = int(total)
            status["deal_quantity"] = total
            status["status"] = "Filled" if math.isclose(total, open_quantity) else "PartFilled"

    def _row_contract(self, row, account):
        if account["account_type"] == "S":
            return self.contract(dict(code=str(field(row, "stock_no", field(row, "symbol", ""))), security_type="STK"))
        symbol = self.sdk.futopt.convert_symbol(field(row, "symbol"), str(field(row, "expiry_date")),
            **({"strike_price": field(row, "strike_price"), "call_put": field(row, "call_put")} if field(row, "asset_type", field(row, "position_kind", 1)) == 2 else {}))
        return self.contract(dict(code=symbol, security_type="OPT" if field(row, "asset_type", field(row, "position_kind", 1)) == 2 else "FUT"))

    def _on_order(self, *args):
        for key in self.cache_health:
            self.cache_health[key] = False
        try:
            self._report_rejection(args[-1] if args else None)
        except Exception:
            pass  # An unreadable callback still triggers reconciliation below.
        self.emit("fubon_reconcile_required", {"reason": "broker_order"})

    # user_def Fubon's 條件單 service puts on the order it sends when a condition
    # triggers: G and five digits. Orders from this service or a phone carry others.
    _CONDITION_ORDER_TAG = re.compile(r"G\d{5}")

    def _report_rejection(self, row):
        """Tell the terminal that a triggered 條件單 was refused (status 90).

        The broker only pushes it: no request of this service fails, so a stop
        that did not go out is otherwise silent. SDK thread: the broker lock is
        never taken and the symbol lookup runs on a thread of its own.
        """
        if int(number(field(row, "status", 0))) != 90:
            return
        def text(name):
            return str(field(row, name, "") or "").strip()
        tag, reason = text("user_def"), text("error_message")
        # Every pushed refusal is logged, so a changed tag can be recognised later.
        MUTATION_LOG.warning("order rejected by broker tag=%s symbol=%s action=%s mode=%s: %s", tag[:12] or "-",
                             (text("symbol") or text("stock_no"))[:24], enum_name(field(row, "buy_sell", "")), self.config.mode, reason[:120])
        if not self._CONDITION_ORDER_TAG.fullmatch(tag):
            return
        futures = field(row, "lot") is not None
        # Same id as normalize_trade, so the order list reports it only once.
        payload = dict(id=f'{text("branch_no")}:{text("account")}:{text("date")}:{text("seq_no") or text("order_no") or text("last_time")}',
            code=text("symbol") or text("stock_no"), action=enum_name(field(row, "buy_sell", "")),
            quantity=int(number(field(row, "lot" if futures else "quantity", 0))), unit="口" if futures else "股", reason=reason)

        def deliver():
            if futures:
                try:
                    payload["code"] = str(self.sdk.futopt.convert_symbol(text("symbol"), text("expiry_date"))) or payload["code"]
                except Exception:
                    payload["code"] = f'{text("symbol")} {text("expiry_date")}'.strip()
            self.emit("fubon_condition_failed", payload)
        threading.Thread(target=deliver, name="fubon-condition-failed", daemon=True).start()

    def subscribe(self, key, quote_type):
        self.ready()
        contract = self.market_contract(key)
        if quote_type not in {"Tick", "BidAsk"}:
            raise ValueError("此介接僅支援 Tick 與 BidAsk 訂閱")
        channel = "trades" if quote_type == "Tick" else "books"
        with self.lock:
            registry_key = (contract["code"], quote_type)
            kind = "stock" if contract["security_type"] == "STK" else "futopt"
            known = registry_key in self.subscriptions
            if not known:
                self.subscriptions[registry_key] = dict(contract=contract, channel=channel, kind=kind)
            if self.config.mode == "demo":
                return
            self.ready()
            if kind in self.connected_sockets:
                if not known:
                    try:
                        self.sockets[kind].subscribe(self._subscribe_args(self.subscriptions[registry_key]))
                    except Exception:
                        self.subscriptions.pop(registry_key, None)
                        raise
                return
            # A failed connection keeps the registration, so a later attempt replays it.
            attempt = self._start_connect(kind)
        attempt.wait(self.connect_timeout)

    def _subscribe_args(self, sub):
        args = dict(channel=sub["channel"], symbol=sub["contract"].get("target_code") or sub["contract"]["code"])
        if sub["kind"] == "futopt":
            args["afterHours"] = self.session_for(sub["contract"]) == "afterhours"
        return args

    def _socket_for(self, kind):
        with self.lock:
            link = self.links.setdefault(kind, Link())
            socket = self.sockets.get(kind)
            if socket is None:
                socket = getattr(self.sdk.marketdata.websocket_client,kind)
                self.sockets[kind] = socket
                socket.on('message',lambda raw,k=kind:self._on_market(k,raw))
                socket.on('disconnect',lambda *_,k=kind:self._on_market_down(k))
                socket.on('error',lambda *_,k=kind:self._on_market_down(k,failed=True))
            return link, socket

    def _on_market_down(self, kind, *, failed=False):
        # SDK callback thread: never take the broker lock here.
        self.connected_sockets.discard(kind)
        link = self.links.get(kind)
        if link:
            link.epoch += 1
            attempt = link.attempt
            if failed and attempt:
                attempt.failed.set()

    def _start_connect(self, kind):
        """Join or start the single connection attempt for `kind`. Never blocks on the network."""
        with self.lock:
            link, socket = self._socket_for(kind)
            if link.attempt:
                return link.attempt
            if self._retry_clock() < link.retry_at:
                raise MarketConnectionError('富邦行情連線中斷，服務會自動重試')
            attempt = link.attempt = Attempt()
        threading.Thread(target=self._connect_market, args=(kind, link, socket, attempt),
                         name=f'fubon-market-{kind}', daemon=True).start()
        return attempt

    def _connect_market(self, kind, link, socket, attempt):
        try:
            # Also resets the authentication state left over from a remote close.
            socket.disconnect()
            attempt.failed.clear()
            connect_within(socket, self.connect_timeout, attempt.failed)
            epoch = link.epoch
            with self.lock:
                if not self.sdk or self.error:
                    raise ValueError(self.error or "富邦尚未連線")
                replayed = set()
                for sub in self.subscriptions.values():
                    if sub["kind"] != kind:
                        continue
                    args = self._subscribe_args(sub)
                    identity = (args["channel"], args["symbol"])
                    if identity not in replayed:
                        socket.subscribe(args)
                        replayed.add(identity)
                if link.epoch != epoch:
                    raise ConnectionError('market websocket closed during replay')
                self.connected_sockets.add(kind)
                link.opened = True
                link.failures, link.retry_at, link.attempt = 0, 0.0, None
        except Exception as error:
            attempt.error = error
            try:
                socket.disconnect()
            except Exception:
                pass
            with self.lock:
                delay = RETRY_DELAYS[min(link.failures, len(RETRY_DELAYS)-1)]
                link.failures += 1
                link.retry_at = self._retry_clock() + delay
                link.attempt = None
        finally:
            attempt.done.set()

    def market_connecting(self, kind):
        link = self.links.get(kind)
        return bool(link and link.attempt)

    def market_opening(self, kind):
        """The feed is making its first connection: nothing was lost yet, a page has nothing to catch up on."""
        link = self.links.get(kind)
        return bool(link and link.attempt and not link.opened)

    def market_socket(self, kind):
        """Shared, connected native socket. May wait for the network: call without the broker lock."""
        self.ready()
        with self.lock:
            _, socket = self._socket_for(kind)
            if kind in self.connected_sockets:
                return socket
            attempt = self._start_connect(kind)
        attempt.wait(self.connect_timeout)
        return socket

    def recover_market_sockets(self):
        """Periodic, non-blocking retry for feeds that dropped; needs no browser attached."""
        if self.config.mode == 'demo' or not self.sdk or self.error:
            return
        with self.lock:
            if self.transitioning:
                return
            needed = {sub["kind"] for sub in self.subscriptions.values()} | getattr(self,'extra_socket_requirements',set())
            for kind in needed - self.connected_sockets:
                if kind == 'futopt' and self.session_error:
                    continue  # refresh_market_sessions owns this retry.
                try:
                    self._start_connect(kind)
                except ValueError:
                    pass  # Backing off.

    def unsubscribe(self, key, quote_type):
        # Upstream panels share process-level subscriptions. Retain until the
        # bridge restarts so one panel/window cannot unsubscribe another's feed.
        pass

    @staticmethod
    def _session_identity(contract):
        return tuple(contract.get(k) for k in ('target_code', 'market_session', 'market_open', 'market_close'))

    def refresh_market_sessions(self, *, wait=True):
        """Replay the futures socket at a per-instrument session boundary.

        The process, Passkey session, accounts and working orders survive.
        Failed schedule lookups suspend futures consumption until recovery.
        Callers holding the broker lock pass `wait=False`: the reconnect then
        finishes in the background and a later refresh announces the change.
        """
        if self.config.session != 'auto' or self.config.mode == 'demo' or not self.sdk or self.error:
            return
        failure = '期權自動盤別更新失敗，正在重試；期權行情與新增委託暫停'
        attempt = None
        with self.lock:
            if self.transitioning:
                return
            pending, changed = [], set()
            try:
                resolved = {}
                for sub in self.subscriptions.values():
                    if sub['kind'] != 'futopt':
                        continue
                    old = sub['contract']
                    code = old['code']
                    if code not in resolved:
                        resolved[code] = self.market_contract(old)
                    current = resolved[code]
                    pending.append((sub, current))
                    if self._session_identity(old) != self._session_identity(current):
                        changed.add(code)
                recovering = bool(self.session_error)
                if not changed and not recovering and not self.pending_session_changes:
                    return
                for sub, current in pending:
                    sub['contract'] = current
                self.pending_session_changes.update(changed)
                for code in changed:
                    self.quotes.pop(code, None)
                if changed or recovering:
                    self.tick_history_cache.clear()
                    self.connected_sockets.discard('futopt')
                if 'futopt' in self.sockets and 'futopt' not in self.connected_sockets:
                    attempt = self._start_connect('futopt')
            except Exception:
                self.session_error = failure
                self.connected_sockets.discard('futopt')
                return
        if attempt:
            if not wait:
                return
            try:
                attempt.wait(self.connect_timeout)
            except ValueError:
                with self.lock:
                    self.session_error = failure
                return
        with self.lock:
            self.session_error = None
            if self.pending_session_changes:
                self.emit('fubon_session_changed', dict(codes=sorted(self.pending_session_changes)))
                self.pending_session_changes.clear()

    def session_is_regular(self, key):
        with self.lock:
            return self.session_for(self.market_contract(key)) == 'regular'

    def _on_market(self, kind, raw):
        try:
            message = json.loads(raw) if isinstance(raw, str) else raw
            if message.get("event") not in {"data", "snapshot"}:
                return
            channel, data = message.get("channel"), message.get("data", {})
            with self.lock:
                if kind == 'futopt' and self.session_error:
                    return
                for subscription in list(self.subscriptions.values()):
                    contract = subscription["contract"]
                    if subscription["kind"] != kind or subscription["channel"] != channel or data.get("symbol") != (contract.get("target_code") or contract["code"]):
                        continue
                    if kind == 'futopt' and self.config.session == 'auto':
                        current = self.catalog.get(contract['code'], contract)
                        if self._session_identity(current) != self._session_identity(contract):
                            continue
                        at = stamp(data['time'])
                        if not stamp(contract['market_open']) <= at <= stamp(contract['market_close']):
                            continue
                    enriched = dict(data, type="EQUITY" if kind == "stock" else "FUTURE")
                    quote = self.quotes.get(contract["code"], {})
                    # Only subscribed contracts are cleared at a session switch.
                    if quote.get("datetime") and contract.get("market_open") and stamp(quote["datetime"]) < stamp(contract["market_open"]):
                        quote = {}
                    # A session switch drops the cached quote, and a snapshot can precede the
                    # first trade with zero fields: take the baseline from the session's contract.
                    previous = {k: v for k, v in quote.items() if k not in {"open", "high", "low"} or number(v)}
                    previous.pop("reference", None)
                    reference = (self._night_entry(contract).get("reference")
                                 or number(quote.get("reference")) or contract["reference"])
                    if reference:
                        previous["reference"] = reference
                    for event, payload in market_events(channel, enriched, contract["code"], previous):
                        self.emit(event, payload)
                    trades = market_trades(data) if channel == "trades" else []
                    if trades and not data.get("isTrial"):
                        price = number(trades[-1].get("price"))
                        if price > 0:
                            prices = [p for p in (number(t.get("price")) for t in trades) if p > 0]
                            # Keep the baseline and running range for the next frame.
                            self.quotes[contract["code"]] = dict(previous, close=price,
                                open=previous.get("open", prices[0]),
                                high=max(previous.get("high", price), *prices),
                                low=min(previous.get("low", price), *prices),
                                datetime=stamp(data["time"]).isoformat(), is_trial=False,
                                buy_price=number(trades[-1].get("bid")), sell_price=number(trades[-1].get("ask")))
                            if self.config.mode == "paper":
                                self.paper.tick(contract["code"], self.quotes[contract["code"]])
                                if contract.get("target_code"):
                                    self.paper.tick(contract["target_code"], self.quotes[contract["code"]])
        except Exception:
            self.emit("fubon_reconcile_required", {"reason": "market_mapping_error"})

    def demo_events(self):
        if self.config.mode != "demo":
            return
        with self.lock:
            for sub in list(self.subscriptions.values()):
                contract = sub["contract"]
                q = self.quote(contract)
                data = dict(symbol=contract["code"], type="EQUITY" if contract["security_type"] == "STK" else "FUTURE",
                    time=int(now().timestamp()*1e6), trades=[dict(price=q["close"], size=1)], total=dict(tradeVolume=1000),
                    bids=[dict(price=q["buy_price"]-i, size=10+i) for i in range(5)],
                    asks=[dict(price=q["sell_price"]+i, size=10+i) for i in range(5)])
                for event, payload in market_events(sub["channel"], data, contract["code"], q):
                    self.emit(event, payload)
                self.paper.tick(contract["code"], q)
                if contract.get("target_code"):
                    self.paper.tick(contract["target_code"], q)

    def _known_order_id(self, trade, listed):
        """The id an order was first published under.

        The id is built from the booking date and sequence number, and a
        placement response can carry different ones (or none yet) than later
        order results. Without this the placed row stays working forever next
        to its own fill. `listed` are ids the same broker response reports as
        their own rows, which are never merged.
        """
        ident = trade["order"]["id"]
        if ident in self.trades:
            return ident
        if ident in self.order_aliases:
            return self.order_aliases[ident]
        order = trade["order"]
        def same(known):
            other = known["order"]
            if (known["status"]["status"] not in ACTIVE or other["id"] in listed
                    or other["id"] in self.order_aliases.values()
                    or other["account"] != order["account"] or other["action"] != order["action"]
                    or known["contract"]["code"] != trade["contract"]["code"]):
                return False
            if other["ordno"] and order["ordno"]:
                return other["ordno"] == order["ordno"]
            return bool(other["seqno"]) and other["seqno"] == order["seqno"]
        found = [known["order"]["id"] for known in self.trades.values() if same(known)]
        if len(found) != 1:
            return ident
        self.order_aliases[ident] = found[0]
        return found[0]

    def _remember(self, row, contract, account, *, listed=None):
        trade = normalize_trade(row, contract, account)
        if listed is not None:
            ident = self._known_order_id(trade, listed)
            if ident != trade["order"]["id"]:
                trade = normalize_trade(row, contract, account, trade_id=ident)
        ident = trade["order"]["id"]
        if ident in self.gone_orders:
            if self.gone_orders[ident] == _row_progress(row, account):
                trade = _gone_trade(trade)
            else:
                del self.gone_orders[ident]
        cached = self.order_deals.get(ident)
        if cached and cached[0] == trade["status"]["deal_quantity"]:
            trade["status"]["deals"] = deepcopy(cached[1])
        self.raw_orders[ident] = row
        self.trades[ident] = trade
        return deepcopy(trade)

    def _attach_deals(self, account, client, raw_account, idents):
        """Read executions for orders whose filled quantity changed.

        Order results only carry a filled count. Executions are published only
        when they add up to that count; a lagging or failed read is retried by
        the next reconciliation and never fails the order list.
        """
        from .trade_review import _active_taifex_trading_date, _actual_futopt_fill_date, _extract_hms
        futures = account["account_type"] == "F"
        groups = {}
        for ident in idents:
            trade = self.trades[ident]
            filled = trade["status"]["deal_quantity"]
            if filled <= 0 or self.order_deals.get(ident, (None,))[0] == filled:
                continue
            row = self.raw_orders[ident]
            market = field(row, "market_type") if futures else None
            groups.setdefault(enum_name(market) if futures else "", (market, []))[1].append(ident)
        for name, (market, pending) in groups.items():
            night = futures and "Night" in name
            try:
                dates = {ident: trading_date(str(field(self.raw_orders[ident], "date"))[:10]) for ident in pending}
                start, last = min(dates.values()), max(dates.values())
                ends = [last]
                if night:
                    # Night executions can be booked on the next trading day.
                    ends.insert(0, max(last, _active_taifex_trading_date(now())))
                rows = None
                for end in dict.fromkeys(ends):
                    args = (raw_account, *((market,) if futures else ()), start.strftime("%Y%m%d"), end.strftime("%Y%m%d"))
                    try:
                        rows = unwrap(self._account_read(lambda: client.filled_history(*args))) or []
                        break
                    except Exception:
                        continue
                if not isinstance(rows, list):
                    continue
            except Exception:
                continue
            for ident in pending:
                trade = self.trades[ident]
                try:
                    deals = {}
                    for row in rows:
                        if (str(field(row, "order_no", "")) != trade["order"]["ordno"]
                                or enum_name(field(row, "buy_sell")) != trade["order"]["action"]
                                or self._row_contract(row, account)["code"] != trade["contract"]["code"]):
                            continue
                        booked = trading_date(str(field(row, "date"))[:10])
                        clock = _extract_hms(field(row, "filled_time", ""))
                        actual = _actual_futopt_fill_date(booked, "afterhours" if night else "regular", clock)
                        at = datetime.combine(actual, datetime_time.fromisoformat(clock), TAIPEI)
                        if futures:
                            quantity = number(field(row, "filled_lot", field(row, "filled_lots", 0)))
                        else:
                            quantity = number(field(row, "filled_qty", 0)) / (1000 if trade["order"]["order_lot"] == "Common" else 1)
                        price, seq = number(field(row, "filled_price")), str(field(row, "filled_no", ""))
                        if not seq or price <= 0 or quantity <= 0:
                            raise ValueError("incomplete execution")
                        if float(quantity).is_integer():
                            quantity = int(quantity)
                        deals[booked, seq] = dict(seq=seq, price=price, quantity=quantity, ts=at.timestamp())
                except Exception:
                    continue
                filled = trade["status"]["deal_quantity"]
                # Order numbers can repeat across booking days; prefer the order's own day.
                for found in ([d for (day, _), d in deals.items() if day == dates[ident]], list(deals.values())):
                    if found and math.isclose(sum(d["quantity"] for d in found), filled):
                        found.sort(key=lambda d: (d["ts"], d["seq"]))
                        self.order_deals[ident] = (filled, found)
                        trade["status"]["deals"] = deepcopy(found)
                        break

    @staticmethod
    def _account_read(query):
        """One paced 帳務查詢. Fubon allows five a second per login, shared by
        every account read in this process (ACCOUNT_READS: native panels, trade
        review, mode switch). A 流量控管 reply is retried once after one window,
        so a cancel's pre-check read is not refused by a passing burst. Reads
        only: an order or a change is never sent through here.
        """
        result = None
        for attempt in range(2):
            ACCOUNT_READS.wait()
            result = query()
            if field(result, "is_success", False) or "業務系統流量控管" not in str(field(result, "message", "") or ""):
                return result
            if attempt == 0:
                time.sleep(ACCOUNT_WINDOW_SECONDS)
        return result

    @staticmethod
    def _order_result_markets(account, *, options=False):
        """Extra arguments for each get_order_results call that covers this account.

        Fubon's futopt query without a market type returns only day-session
        orders; night orders appear only under FutureNight. Missing them leaves
        a cancelled or filled night order working on screen and makes every
        cancel from this terminal fail as "not in the latest broker query".
        `options` adds OptionNight: this terminal cannot trade options, but an
        option order from another device still blocks a mode switch.
        """
        if account["account_type"] != "F":
            return [()]
        names = ["FutureNight"] + (["OptionNight"] if options else [])
        try:
            from fubon_neo.constant import FutOptMarketType
            nights = [getattr(FutOptMarketType, name) for name in names]
        except ImportError:  # Test doubles without the SDK installed.
            nights = names
        return [()] + [(night,) for night in nights]

    @staticmethod
    def _order_results(client, raw_account, market):
        """One get_order_results call; an empty night session is an empty list.

        The day query is unchanged. The added FutureNight query must not turn
        a "no data" reply into a failed order list when nothing traded at night.
        """
        result = client.get_order_results(raw_account, *market)
        # Exact replies only: a longer error that merely mentions "無資料"
        # (permissions, access) must stay a failure.
        if (market and not field(result, "is_success", False)
                and str(field(result, "message", "") or "").strip() in _EMPTY_ORDER_REPLIES):
            return SimpleNamespace(is_success=True, data=[])
        return result

    def order_list(self, account, refresh=True):
        if not self.config.broker_orders:
            return self.paper.order_rows(account)
        with self.lock:
            if refresh:
                raw_account = self.raw_account(account)
                client = self.sdk.futopt if account["account_type"] == "F" else self.sdk.stock
                rows = []
                for market in self._order_result_markets(account):
                    rows += unwrap(self._account_read(lambda m=market: self._order_results(client, raw_account, m))) or []
                seen = set()
                contracts = [self._row_contract(row, account) for row in rows]
                sessions = {}
                for row, contract in zip(rows, contracts):
                    ident = normalize_trade(row, contract, account)["order"]["id"]
                    market = enum_name(field(row, "market_type", ""))
                    # Day and night results are merged by id; one id in two sessions
                    # would let a cancel reach the other session's order.
                    if sessions.setdefault(ident, market) != market:
                        raise ValueError("日盤與夜盤委託序號重複，無法辨識委託；請到券商 App 核對後再操作")
                listed = set(sessions)
                # Rebuild one account only; a missing broker order is not a cancellation.
                for row, contract in zip(rows, contracts):
                    trade = self._remember(row, contract, account, listed=listed)
                    seen.add(trade["order"]["id"])
                self.baseline_ids[(account["account_type"], account["broker_id"], account["account_id"])] = seen
                self.cache_health[account["account_id"]] = True
                self._attach_deals(account, client, raw_account, seen)
            # After the rebuild: a lagging order result must not undo a pushed fill.
            self._apply_fills()
            return [deepcopy(t) for t in self.trades.values() if t["order"]["account"] == account]

    def place(self, contract_key, order, account, *, client_tag=None, paper_cost=None, strategy_day=None):
        """Send one order; a refusal of this service is written to the mutation log.

        The front end may show only the HTTP status; this line explains a
        close or an order that never reached the broker.
        """
        reached = [False]
        try:
            return self._place(contract_key, order, account, client_tag=client_tag, paper_cost=paper_cost, strategy_day=strategy_day, reached=reached)
        except ValueError as error:
            if reached[0] or type(error) is not ValueError:
                raise
            MUTATION_LOG.warning("place refused code=%s action=%s qty=%s mode=%s: %s", str(contract_key.get("code", ""))[:24],
                                 order.get("action"), order.get("quantity"), self.config.mode, error)
            # refused here, before the SDK was called: certainly not sent
            raise OrderNotSent(str(error)) from error

    def _refuse_if_sdk_broken(self):
        """Called right before an order, change or cancel goes to the SDK."""
        if self.sdk_broken:
            raise OrderNotSent(SDK_BROKEN_MESSAGE + "；這次要求沒有送出")

    def _place(self, contract_key, order, account, *, client_tag=None, paper_cost=None, strategy_day=None, reached=None):
        reached = reached if reached is not None else [False]
        with self.lock:
            if self.transitioning:
                raise ValueError("交易模式正在切換，請重新解鎖後確認帳戶")
            if client_tag is not None and (self.config.mode not in {"sandbox","paper"} or not re.fullmatch(r"FA[a-f0-9]{8}", client_tag)):
                raise ValueError("策略委託識別碼僅供 sandbox 或 paper 使用")
            if paper_cost is not None and self.config.mode!='paper':
                raise ValueError('paper 成本設定僅供本機模擬')
            if self.config.mode=='paper' and (account.get('account_id')=='PAPER-AUTO-F') != (client_tag is not None):
                raise ValueError('策略專用模擬帳戶只接受策略委託；手動請選 PAPER-F')
            if client_tag is not None and (self.config.session=="afterhours" and self.config.mode!='paper' or account.get("account_type")!="F"
                or not re.fullmatch(r"TMF[A-L]\d",contract_key.get("code","")) or order.get("quantity")!=1
                or order.get("price_type")!="LMT" or order.get("order_type")!="IOC"
                or order.get("octype") not in {"New","Cover"} or not float(order.get("price",0)).is_integer() or order.get("price",0)<=0):
                raise ValueError("策略委託僅支援日盤微台單口限價 IOC")
            self.ready()
            self.refresh_market_sessions(wait=False)
            contract = self.market_contract(contract_key)
            kind = contract["security_type"]
            session = self.session_for(contract)
            if kind != 'STK' and self.session_error:
                raise ValueError(self.session_error)
            if client_tag is not None and session != 'regular' and self.config.mode != 'paper':
                raise ValueError('策略委託僅支援 Sandbox 日盤或 Paper 日／夜盤微台單口限價 IOC')
            if self.config.session == 'auto' and kind != 'STK' and self.config.mode != 'demo' and not (
                stamp(contract['market_open']) <= now() <= stamp(contract['market_close'])
            ):
                raise ValueError('此商品目前不在交易時段，請等待開盤後重新確認委託')
            if kind == 'OPT':
                raise ValueError('富邦選擇權交易級距尚未完成；目前僅提供唯讀行情')
            if kind == 'FUT' and not contract.get('multiplier'):
                self._future_products()
                contract = self._future_info(contract)
                if not contract.get('multiplier'):
                    raise ValueError('合約乘數尚未確認，拒絕建立委託')
            if kind == "STK" and order.get("price_type") not in {"LMT", "MKT"}:
                raise ValueError("股票只支援限價（LMT）或市價（MKT），不支援範圍市價（MKP）")
            if account["account_type"] != ("S" if kind == "STK" else "F"):
                raise ValueError("商品與帳戶類型不符")
            # Never let an alias or browser-provided target choose a real order.
            if contract.get("target_code") or "!" in contract["code"] or re.search(r"R[123]$", contract["code"]):
                raise ValueError("請選擇具體月份合約下單，連續月代碼僅供看盤")
            if not self.config.broker_orders:
                local_order=dict(order,custom_field=client_tag) if client_tag else order
                quote = self.quote(contract, resolve_session=False) if self.config.session == 'auto' else self.quote(contract)
                return self.paper.place(contract,local_order,account,quote,cost=paper_cost,strategy_tag=client_tag,strategy_day=strategy_day,session=session)
            if self.config.mode == "live" and not self.config.live_enabled:
                raise ValueError("正式下單未啟用")
            socket_kind = "stock" if kind == "STK" else "futopt"
            if socket_kind not in self.connected_sockets:
                raise ValueError("富邦即時行情未連線，拒絕新增正式委託；既有委託仍可查詢與取消")
            from fubon_neo.sdk import FutOptOrder, Order
            from fubon_neo.constant import BSAction, TimeInForce, FutOptMarketType, FutOptPriceType, FutOptOrderType, MarketType, PriceType, OrderType
            shared = dict(buy_sell=getattr(BSAction, order["action"]), symbol=contract["code"],
                          time_in_force=getattr(TimeInForce, order["order_type"]),
                          # a market order carries no price: the broker answers "Price should be empty"
                          price=None if order["price_type"] in {"MKT", "MKP"} else str(order["price"]),
                          user_def=client_tag or (("FW" + uuid.uuid4().hex[:8]) if self.config.mode == "sandbox" else "FubonWeb"))
            if kind == "STK":
                lot = order.get("order_lot", "Common")
                if lot not in {"Common", "IntradayOdd", "Odd"} or order.get("order_cond", "Cash") != "Cash" or order.get("daytrade_short", False):
                    raise ValueError("目前股票下單只支援現股整股與零股，不支援信用或先賣當沖")
                obj = Order(**shared, quantity=order["quantity"]*(1000 if lot == "Common" else 1),
                    market_type=getattr(MarketType, {"Common": "Common", "IntradayOdd": "IntradayOdd", "Odd": "Odd"}[lot]),
                    price_type=getattr(PriceType, {"LMT": "Limit", "MKT": "Market"}[order["price_type"]]), order_type=OrderType.Stock)
                self._refuse_if_sdk_broken()
                reached[0] = True
                row = unwrap(self.sdk.stock.place_order(self.raw_account(account), obj))
            else:
                market = "Option" if kind == "OPT" else "Future"
                if session == "afterhours":
                    market += "Night"
                obj = FutOptOrder(**shared, lot=order["quantity"], market_type=getattr(FutOptMarketType, market),
                    price_type=getattr(FutOptPriceType, {"LMT": "Limit", "MKT": "Market", "MKP": "RangeMarket"}[order["price_type"]]),
                    order_type=getattr(FutOptOrderType, {"New": "New", "Cover": "Close", "Auto": "Auto", "DayTrade": "FdayTrade"}[order.get("octype", "Auto")]))
                self._refuse_if_sdk_broken()
                reached[0] = True
                row = unwrap(self.sdk.futopt.place_order(self.raw_account(account), obj))
            trade = self._remember(row, contract, account)
            # A marketable order can be filled before this response exists.
            try:
                self._apply_fills()
            except Exception:
                return trade  # Display only: never fail an order the broker accepted.
            return deepcopy(self.trades[trade["order"]["id"]])

    def automation_orders(self, account):
        """Fresh authoritative rows only; absence from this response is never a cancellation."""
        if self.config.mode=='paper':
            return [dict(t,automation_day=(t['paper'].get('strategyDay') or t['paper']['day']).replace('-','')) for t in self.paper.order_rows(account)]
        if self.config.mode != "sandbox":
            raise ValueError("自動交易僅支援官方 sandbox")
        with self.lock:
            rows = unwrap(self._account_read(lambda: self.sdk.futopt.get_order_results(self.raw_account(account))))
            if not isinstance(rows,list):
                raise ValueError("委託查詢未回傳完整清單")
            fresh, ids = [],set()
            for row in rows:
                trade = self._remember(row,self._row_contract(row,account),account)
                ident = trade["order"]["id"]
                if ident in ids:
                    raise ValueError("本輪委託查詢出現重複識別")
                ids.add(ident)
                fresh.append(dict(trade,automation_day=re.sub(r"\D","",str(field(row,"date","")))))
            self.baseline_ids[(account["account_type"],account["broker_id"],account["account_id"])] = ids
            self.cache_health[account["account_id"]] = True
            return fresh

    def automation_fill_price(self, account, trade, day):
        """Use explicit execution prices, never infer them from order limits or filled_money."""
        if self.config.mode=='paper':
            rows=[t for t in self.paper.order_rows(account) if t['order']['id']==trade['order']['id']]
            if len(rows)!=1 or (rows[0].get('paper',{}).get('strategyDay') or rows[0].get('paper',{}).get('filledDay'))!=day or rows[0]['status']['deal_quantity']!=1:
                raise ValueError('paper 成交明細尚未對齊')
            deals=rows[0]['status']['deals']
            if len(deals)!=1 or deals[0]['quantity']!=1:
                raise ValueError('paper 成交明細數量不符')
            return deals[0]['price']
        if self.config.mode != "sandbox":
            raise ValueError("自動交易僅支援官方 sandbox")
        from fubon_neo.constant import FutOptMarketType
        with self.lock:
            rows = unwrap(self._account_read(lambda: self.sdk.futopt.filled_history(self.raw_account(account), FutOptMarketType.Future, day.replace("-", ""))))
            if not isinstance(rows, list):
                raise ValueError("成交明細尚未取得")
            fills = {}
            for row in rows:
                if (str(field(row, "order_no", "")) != trade["order"]["ordno"]
                    or re.sub(r"\D", "", str(field(row, "date", ""))) != day.replace("-", "")
                    or str(field(row,"branch_no",""))!=str(account["broker_id"])
                    or str(field(row,"account",""))!=str(account["account_id"])
                    or enum_name(field(row, "buy_sell")) != trade["order"]["action"]):
                    continue
                if self._row_contract(row, account)["code"] != trade["contract"]["code"]:
                    continue
                ident = str(field(row, "filled_no", ""))
                price, qty = number(field(row, "filled_price")), number(field(row, "filled_lot"))
                if not ident or not math.isfinite(price) or price <= 0 or not float(qty).is_integer() or qty <= 0:
                    raise ValueError("成交明細無法確認")
                value = (price, int(qty))
                if ident in fills and fills[ident] != value:
                    raise ValueError("成交明細衝突")
                fills[ident] = value
            quantity = sum(q for _, q in fills.values())
            if quantity != trade["status"]["deal_quantity"] or quantity <= 0:
                raise ValueError("成交明細口數尚未對齊")
            return sum(p*q for p, q in fills.values()) / quantity

    def mutate(self, ident, action, value=None, *, client_tag=None):
        """Change or cancel one order; every refusal is written to the mutation log.

        A refusal happens before anything reaches the broker, so the SDK's own
        log never shows it; this line is what explains a cancel that failed.
        """
        try:
            return self._mutate(ident, action, value, client_tag=client_tag)
        except Exception as error:
            # Only this service's own refusal texts are written out; anything else
            # (a KeyError naming an account, broker text) is logged by type alone.
            reason = str(error) if type(error) is ValueError else type(error).__name__
            MUTATION_LOG.warning("%s refused trade=%s mode=%s: %s", action, _masked_trade_id(ident),
                                 self.config.mode, reason)
            raise

    def _mutate(self, ident, action, value=None, *, client_tag=None):
        with self.lock:
            if self.transitioning:
                raise ValueError("交易模式正在切換，請重新解鎖後確認帳戶")
            if client_tag is not None and (self.config.mode not in {"sandbox","paper"} or not re.fullmatch(r"FA[a-f0-9]{8}",client_tag) or action!="cancel"):
                raise ValueError("策略改刪僅支援取消自有模擬委託")
            if not self.config.broker_orders:
                self.paper.refresh()
                trade = self.paper.orders.get(ident)
                if not trade:
                    raise ValueError("找不到本服務的委託")
                if self.config.mode=='paper' and trade['order']['account']['account_id']=='PAPER-AUTO-F' and (not client_tag or trade.get('paper',{}).get('strategyTag')!=client_tag):
                    raise ValueError('策略專用模擬帳戶請使用自動交易面板停止與退出')
                if action == "cancel":
                    return self.paper.cancel(ident)
                return self.paper.update(ident, "price" if action == "price" else "quantity", value, self.quote(trade["contract"]))
            self.ready()
            if self.config.mode == "live" and not self.config.live_enabled:
                raise ValueError("正式改刪單未啟用")
            # Before the fresh order read below: with a broken SDK that read panics too.
            self._refuse_if_sdk_broken()
            trade = self.trades.get(ident)
            if not trade:
                raise ValueError("請先重新整理委託，無法辨識此委託")
            account = self.account(trade["order"]["account"])
            self.order_list(account, refresh=True)
            if ident not in self.baseline_ids.get((account["account_type"], account["broker_id"], account["account_id"]), set()):
                raise ValueError("最新券商委託查詢未包含此單，拒絕使用舊快取改刪單")
            current = self.trades[ident]
            if client_tag is not None and current["order"].get("custom_field")!=client_tag:
                raise ValueError("此委託不屬於本策略，不可取消")
            if current["status"]["status"] not in ACTIVE:
                raise ValueError("此委託已無可改刪數量")
            raw = self.raw_orders[ident]
            client = self.sdk.futopt if account["account_type"] == "F" else self.sdk.stock
            try:
                if action == "cancel":
                    row = unwrap(client.cancel_order(self.raw_account(account), raw))
                elif action == "price":
                    obj = client.make_modify_price_obj(raw, str(value))
                    row = unwrap(client.modify_price(self.raw_account(account), obj))
                else:
                    effective = current["status"]["order_quantity"] - current["status"]["cancel_quantity"]
                    remaining = effective - current["status"]["deal_quantity"]
                    if value <= 0 or value >= remaining:
                        raise ValueError("減少量須小於未成交量；全部取消請使用刪單")
                    if account["account_type"] == "S":
                        raise ValueError("股票改量尚未驗證，請使用刪單後重新委託")
                    obj = client.make_modify_lot_obj(raw, int(effective - value))
                    row = unwrap(client.modify_lot(self.raw_account(account), obj))
            except ValueError as error:
                if type(error) is not ValueError or ORDER_GONE_CODE not in str(error):
                    raise
                # The order query still lists it as working, so every later try
                # would fail the same way and its line would stay on the chart.
                self.gone_orders[ident] = _row_progress(raw, account)
                _gone_trade(self.trades[ident])
                raise ValueError(f"{error}；券商已無這筆委託，不再列為委託中") from error
            return self._remember(row, current["contract"], account)

    def assert_mode_switch_idle(self):
        if not self.config.broker_orders:
            book = self.paper.overview()
            if book['positions'] or any(t['status']['status'] in ACTIVE for t in book['orders']):
                raise ValueError("模擬帳簿仍有持倉或未完成委託，請先平倉與取消委託再切換")
            return
        if not self.accounts_raw and not self.trades:
            # Login never established an account in this process.
            return
        self.ready()

        retried = False

        def read(query, raw):
            nonlocal retried
            while True:
                ACCOUNT_READS.wait()
                self.ready()
                result = query(raw)
                if field(result, 'is_success', False) or '業務系統流量控管' not in str(field(result, 'message', '')):
                    return unwrap(result)
                # Other clients may share the quota. Retry only this read, once
                # per transition, never a mutation or the entire account scan.
                if retried:
                    raise ValueError("富邦帳務查詢仍受流量控管，無法確認委託與持倉。設定未變更，請稍後再試")
                retried = True
                time.sleep(ACCOUNT_WINDOW_SECONDS)

        for account in self.account_rows():
            raw = self.raw_account(account)
            futures = account['account_type'] == 'F'
            client = self.sdk.futopt if futures else self.sdk.stock
            orders = []
            for market in self._order_result_markets(account, options=True):
                part = read(lambda r, m=market: self._order_results(client, r, m), raw)
                if not isinstance(part, list):
                    orders = None
                    break
                orders += part
            positions = self.sdk.futopt_accounting.query_single_position if futures else self.sdk.accounting.inventories
            inventory = read(positions, raw)
            if not isinstance(orders, list) or not isinstance(inventory, list):
                raise ValueError("無法確認券商委託與庫存，請恢復連線並核對後再切換")
            if inventory or any(int(field(row, 'status', -1)) not in {30, 40, 50, 90} for row in orders):
                raise ValueError("券商帳戶仍有庫存或未完成委託，請先處理並核對後再切換")
        self.ready()

    # Status texts of a broker 條件單 that can no longer fire. Anything else,
    # including a status this service does not recognise, counts as live.
    _ENDED_CONDITION_WORDS = ("刪除", "取消", "失效", "失敗", "成交", "過期", "到期", "結束", "完成")

    @staticmethod
    def _condition_product(symbol, futures):
        """The product a 條件單 or a position code is on.

        Fubon reports a futures 條件單 as product + delivery month (TMF202612),
        while positions and aliases use month codes (TMFL6, TXFR1): both are
        reduced to the product (TMF, TXF). Every month of a product matches,
        on purpose. Stocks match by their code.
        """
        symbol = str(symbol or "").strip().upper()
        if not futures:
            return symbol
        month = re.fullmatch(r"([A-Z0-9]+?)\d{6}(?:\d{2})?", symbol)
        if month:
            return month.group(1)
        coded = re.fullmatch(r"([A-Z0-9]+?)(?:[A-X]\d|R[123])", symbol)
        return coded.group(1) if coded else symbol

    @staticmethod
    def _condition_sessions(futures):
        """[(session, query parameters)]: Fubon answers for one futures session at a time."""
        if not futures:
            return [("regular", {})]
        try:
            from fubon_neo.constant import FutOptConditionMarketType
            day, night = FutOptConditionMarketType.Future, FutOptConditionMarketType.FutureNight
        except ImportError:  # Test doubles without the SDK installed.
            day, night = "Future", "FutureNight"
        return [("regular", {"market_type": day}), ("afterhours", {"market_type": night})]

    def _condition_rows(self, client, raw, params, method="get_condition_order"):
        """One 條件單 query; raises unless Fubon answered with a full list or 查無資料."""
        result = getattr(client, method)(raw, **params)
        reply = str(field(result, "message", "") or "").strip()
        if not field(result, "is_success", False) and (
                reply in _EMPTY_ORDER_REPLIES
                or (self.config.mode == "sandbox" and "Night" in str(params.get("market_type")) and reply == "期貨WebAPI URL錯誤")):
            return []
        part = unwrap(result)
        if part is None:
            return []
        if not isinstance(part, list):
            raise ValueError("條件單查詢未回傳完整清單")
        return part

    def exit_conditions(self, account, codes):
        """Broker 條件單 on these products that may still fire.

        A 平倉／反手 must not go out while one could still close the position
        again (it would open the other side). Both futures sessions are read;
        a failed read raises, and the caller then sends nothing. The official
        sandbox has no night 條件單 service ("期貨WebAPI URL錯誤"): there, and
        only there, that reply counts as none.
        """
        if not self.config.broker_orders:
            return []
        futures = account["account_type"] == "F"
        wanted = {self._condition_product(c, futures) for c in codes if str(c).strip()}
        if not wanted:
            raise ValueError("缺少商品代碼，無法確認條件單")
        with self.lock:
            self.ready()
            raw = self.raw_account(account)
            client = self.sdk.futopt if futures else self.sdk.stock
            rows = []
            for _, params in self._condition_sessions(futures):
                ACCOUNT_READS.wait()
                rows += self._condition_rows(client, raw, params)
        live = []
        for row in rows:
            if self._condition_product(field(row, "symbol", ""), futures) not in wanted:
                continue
            status = str(field(row, "status", "") or "").strip()
            if status and any(word in status for word in self._ENDED_CONDITION_WORDS):
                continue
            live.append(dict(guid=str(field(row, "guid", "") or ""), status=status or "狀態不明"))
        return live

    # The 條件單 list asks again at least one second after the last report, so rows
    # this fresh never predate the change it is asking about. Charts may ask
    # sooner after a running read, and read once more six seconds later.
    _CONDITION_SHARE_SECONDS = 0.9

    def _shared_condition_rows(self, account, futures, method="get_condition_order"):
        """([(session, rows)], failures) of an account, read once for all charts asking together.

        One answer covers every product, and the read quota is shared with order
        and position queries: ten charts must not cost ten times as much.
        """
        key = (account["account_type"], account["broker_id"], account["account_id"], method)
        asked = time.monotonic()
        with self.condition_read_lock:
            shared = self.condition_reads.get(key)
            if shared and shared[0] >= asked - self._CONDITION_SHARE_SECONDS:
                return shared[1], shared[2]
            started = time.monotonic()
            with self.lock:
                self.ready()
                raw = self.raw_account(account)
                client = self.sdk.futopt if futures else self.sdk.stock
            sessions, failed = [], []
            for session, params in self._condition_sessions(futures):
                ACCOUNT_READS.wait()
                try:
                    with self.lock:
                        self.ready()
                        sessions.append((session, self._condition_rows(client, raw, params, method)))
                except Exception as exc:
                    failed.append(dict(session=session, message=str(exc) or "富邦未回覆原因"))
            self.condition_reads[key] = (started, sessions, failed)
            return sessions, failed

    def condition_list(self, account):
        """Every 條件單 of one broker account: both futures sessions, 移動鎖利 included.

        Fubon answers each session and 移動鎖利 separately, so each reports its own
        failure: a missing part must never read as "no 條件單". Read-only, and
        available in Paper like the other native account queries.
        """
        futures = account["account_type"] == "F"
        parts, failed = [], []
        for trail, method in ((False, "get_condition_order"), (True, "get_trail_order")):
            sessions, errors = self._shared_condition_rows(account, futures, method)
            parts += [(session, trail, rows) for session, rows in sessions]
            failed += [dict(error, trail=trail) for error in errors]
        return dict(records=condition_records(parts, self._ENDED_CONDITION_WORDS), failed=failed, fetched_at=now().isoformat())

    def condition_lines(self, account, code):
        """Trigger prices of the broker 條件單 on exactly this contract, for the chart.

        Read only; ``adjustable`` marks the exits the App could place again as
        they are. Each session is one account read and reports its own
        failure, so the caller can say what is unknown. The broker lock is not
        held while waiting for the read quota: a chart must not delay an order.
        """
        if not self.config.broker_orders:
            raise ValueError("Paper／展示模式沒有券商條件單")
        futures = account["account_type"] == "F"
        code = str(code or "").strip().upper()
        if not code:
            raise ValueError("缺少商品代碼")
        today = now()
        if futures:
            wanted = contract_month(code, today)
            if wanted is None:  # A continuous alias (TMFR1): only the broker knows its month.
                wanted = contract_month(self.contract(dict(code=code, security_type="FUT")).get("target_code"), today)
            if wanted is None:
                raise ValueError("無法確認這個商品的契約月份")
        sessions, failed = self._shared_condition_rows(account, futures)

        def matches(symbol):
            if not futures:
                symbol = str(symbol or "").strip().upper()
                return symbol == code if symbol else None
            month = record_month(symbol, today, lambda *key: self.sdk.futopt.convert_symbol(*key))
            return None if month is None else month == wanted

        # Until 05:00 the night session that began yesterday is still running:
        # a record that names yesterday as its last day is not past it yet.
        day = (today - timedelta(hours=5)).date().isoformat()
        lines, unreadable = condition_lines(sessions, matches, self._ENDED_CONDITION_WORDS, day)
        if failed:
            # A record's session is known only by which query returned it, and both
            # may return it: with one of them unread, no line is sure of its session.
            for line in lines:
                line["adjustable"] = False
        return dict(conditions=lines, unreadable=unreadable, failed=failed, fetched_at=now().isoformat())

    def positions(self, account):
        with self.lock:
            if not self.config.broker_orders:
                return self.paper.position_rows(account, self.quote)
            if account["account_type"] == "S":
                rows = unwrap(self._account_read(lambda: self.sdk.accounting.unrealized_gains_and_loses(self.raw_account(account)))) or []
                inventories = unwrap(self._account_read(lambda: self.sdk.accounting.inventories(self.raw_account(account)))) or []
                yesterday = {(str(field(row, "stock_no")), enum_name(field(row, "order_type"))):
                    int(field(row, "lastday_qty", 0)) + int(field(field(row, "odd", {}), "lastday_qty", 0))
                    for row in inventories}
                result = []
                for i, row in enumerate(rows):
                    qty = int(field(row, "today_qty", 0))
                    if not qty:
                        continue
                    contract = self.contract(dict(code=str(field(row, "stock_no")), security_type="STK"))
                    cond = {"Stock": "Cash", "Margin": "MarginTrading", "Short": "ShortSelling", "SBL": "SBLShort", "DayTrade": "Cash"}.get(enum_name(field(row, "order_type")))
                    if cond is None:
                        raise ValueError("不支援的股票部位類別")
                    result.append(dict(id=i, code=contract["code"], direction="Sell" if qty < 0 or enum_name(field(row, "buy_sell")) == "Sell" else "Buy",
                        quantity=abs(qty), price=number(field(row, "cost_price")), last_price=self.quote(contract)["close"],
                        pnl=number(field(row, "unrealized_profit"))-abs(number(field(row, "unrealized_loss"))),
                        yd_quantity=yesterday.get((contract["code"], "Stock" if enum_name(field(row, "order_type")) == "DayTrade" else enum_name(field(row, "order_type"))), 0), cond=cond))
                return result
            rows = unwrap(self._account_read(lambda: self.sdk.futopt_accounting.query_single_position(self.raw_account(account)))) or []
            return [dict(id=i, code=self._row_contract(row, account)["code"], direction=enum_name(field(row, "buy_sell")),
                quantity=int(field(row, "tradable_lot", field(row, "orig_lots", 0))), price=number(field(row, "price")),
                last_price=number(field(row, "market_price")), pnl=number(field(row, "profit_or_loss"))) for i, row in enumerate(rows)]

    def margin(self, account):
        if not self.config.broker_orders:
            lifetime=self.paper.overview(account['account_id'])
            daily=self.paper.overview(account['account_id'],now().date().isoformat())
            cash=1_000_000+lifetime['realizedNet']
            unrealized=sum(p['pnl'] for p in self.positions(account))
            return dict(yesterday_balance=cash-daily['realizedNet'],today_balance=cash,equity=cash+unrealized,
                equity_amount=cash+unrealized,available_margin=cash+unrealized,initial_margin=0,maintenance_margin=0,
                fee=daily['fee'],tax=daily['tax'],future_open_position=unrealized,future_settle_profitloss=daily['realizedNet'])
        rows = unwrap(self._account_read(lambda: self.sdk.futopt_accounting.query_margin_equity(self.raw_account(account)))) or []
        row = next((x for x in rows if field(x, "currency") == "NTD"), None)
        if row is None:
            row = next((x for x in rows if field(x, "currency") == "TWD"), None)
        if row is None:
            raise ValueError("查無台幣權益資料")
        return {name: number(field(row, source)) for name, source in dict(
            yesterday_balance="yesterday_balance", today_balance="today_balance", equity="today_equity",
            equity_amount="today_equity", available_margin="available_margin", initial_margin="initial_margin",
            maintenance_margin="maintenance_margin", fee="today_trading_fee", tax="today_trading_tax",
            future_open_position="fut_unrealized_pnl", future_settle_profitloss="fut_realized_pnl",
            option_openbuy_market_value="opt_long_value", option_opensell_market_value="opt_short_value").items()}

    def balance(self, account):
        if not self.config.broker_orders:
            return dict(acc_balance=1_000_000+self.paper.overview(account['account_id'])['realizedNet'],date=now().date().isoformat(),errmsg="本機模擬資金，未模擬保證金占用")
        row = unwrap(self._account_read(lambda: self.sdk.accounting.bank_remain(self.raw_account(account))))
        return dict(acc_balance=number(field(row, "balance")), date=now().date().isoformat(), errmsg="")
