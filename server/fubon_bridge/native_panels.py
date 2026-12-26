"""Native panel read models and explicitly guarded broker mutations.

Paper reads may use a separately selected broker account. They never change
the terminal's LOCAL trading account or grant permission to submit orders.
"""
from collections import defaultdict, deque
from copy import deepcopy
from datetime import date, datetime, timedelta
from decimal import Decimal
from enum import Enum
from functools import lru_cache
import hashlib
import json
import math
import re
import threading
import time
from typing import Any

import httpx
from fastapi import HTTPException

from .account_rate import ACCOUNT_READS
from .history_cache import cached_read
from .feature_errors import FeatureUnavailable
from .broker import SDK_BROKEN_MESSAGE
from .mapping import field, now, unwrap
from .native_models import NativeQuery


LABELS = {
    'date':'日期', 'time':'時間', 'symbol':'商品', 'name':'名稱', 'stock_no':'股票', 'market':'市場',
    'open':'開盤','high':'最高','low':'最低','close':'收盤','volume':'成交量',
    'openPrice':'開盤','highPrice':'最高','lowPrice':'最低','closePrice':'收盤','lastPrice':'最新值',
    'change':'漲跌','changePercent':'漲跌幅（%）','lastUpdated':'更新時間（微秒）',
    'contractMonth':'契約月份','strikePrice':'履約價','callPut':'買賣權','openInterest':'未平倉量（口）',
    'volumeSpread':'價差成交量（口）','settlementPrice':'結算價',
    'buy':'買進股數','sell':'賣出股數','net':'買賣超股數','total':'合計',
    'foreignInvestors':'外資','foreignInvestor':'外資','investmentTrust':'投信','investmentTrusts':'投信',
    'dealer':'自營商','dealers':'自營商','dealerProprietary':'自營商自行買賣','dealerHedging':'自營商避險',
    'quantity':'數量','weight':'權重（%）','quantityChange':'較前次股數變動','weightChange':'較前次權重變動（百分點）',
    'proportion':'占比（%）','shareholders':'股東人數','holdingShares':'持股股數','pledgeShares':'設質股數',
    'pledgeRatio':'設質比例（0–1）','level':'持股級距','position':'身分','title':'身分',
    'exDividendDate':'除權息日','cashDividend':'現金股利','stockDividendShares':'每千股無償配股（股）',
    'cashCapitalIncreaseShares':'每千股現金增資（股）','cashCapitalIncreasePrice':'現金增資認購價',
    'type':'類型','effectiveDate':'生效日','applicationDate':'申請日期','reviewCommitteeDate':'審議日期',
    'boardApprovalDate':'董事會通過日','contractFilingDate':'契約備查日','contractApprovalDate':'契約核准日','listedDate':'掛牌日',
    'capitalAtApplication':'申請時股本（依市場單位）','sma':'SMA','rsi':'RSI','k':'K','d':'D','j':'J',
    'macdLine':'MACD','signalLine':'信號線','upper':'上軌','middle':'中軌','lower':'下軌',
    'week52High':'52週最高','week52Low':'52週最低','tradeVolume':'來源成交量','tradeValue':'成交金額（元）',
    'settlement_date':'交割日期','buy_value':'買進成交金額','buy_fee':'買進手續費','buy_tax':'買進稅',
    'buy_settlement':'買進交割款','sell_value':'賣出成交金額','sell_fee':'賣出手續費','sell_tax':'賣出稅',
    'sell_settlement':'賣出交割款','total_bs_value':'買賣淨額','total_fee':'手續費合計','total_tax':'稅合計',
    'total_settlement_amount':'交割款合計','currency':'幣別','filled_qty':'成交股數','filled_price':'成交價',
    'realized_profit':'已實現獲利','realized_loss':'已實現虧損','buy_sell':'方向','price':'價格','orig_lots':'原始口數',
    'transaction_fee':'手續費','tax':'稅','expiry_date':'到期日','strike_price':'履約價','call_put':'買賣權',
    'margin_value':'融資市值','shortsell_value':'融券市值','shortsell_margin':'融券保證金','collateral':'擔保品',
    'margin_loan_amt':'融資借款','maintenance_ratio':'維持率','cost_price':'成本價',
    'margin_orig_quota':'融資原始配額','margin_tradable_quota':'融資可用配額',
    'shortsell_orig_quota':'融券原始配額','shortsell_tradable_quota':'融券可用配額',
    'margin_ratio':'融資成數','short_ratio':'融券成數','daytrade_orig_quota':'現沖原始配額',
    'daytrade_tradable_quota':'現沖可用配額','precollect_single':'預收單筆數量','precollect_accumulate':'預收累計數量',
    'disposition_status':'處置狀態','status':'狀態','guid':'條件單號','create_time':'建立時間','start_date':'開始日期',
    'end_date':'結束日期','condition_content':'觸發條件','condition_buy_sell':'買賣方向','condition_symbol':'委託商品',
    'condition_price':'委託價格／效期','condition_volume':'委託數量','condition_filled_volume':'成交數量',
    'error_message':'券商訊息','order_no':'委託單號','order_type':'委託類型','order_amount':'委託金額',
    'batch_no':'批號','batch_seq_no':'批次序號','advisory':'券商處理說明','function_type':'批次種類',
    'symbol_leg2':'第二腳商品','expiry_date_leg2':'第二腳到期日','strike_price_leg2':'第二腳履約價',
    'call_put_leg2':'第二腳買賣權','buy_sell_leg2':'第二腳方向',
    'market_session':'盤別',
    'filled_no':'成交序號','filled_time':'成交時間','filled_lots':'成交口數','filled_lot':'成交口數',
    'filled_avg_price':'成交均價','today_equity':'本日權益','yesterday_equity':'昨日權益',
    'today_balance':'今日餘額','available_margin':'可動用保證金','initial_margin':'原始保證金',
    'maintenance_margin':'維持保證金','excess_margin':'超額保證金','risk_index':'風險指標',
    'fut_realized_pnl':'期貨平倉損益','fut_unrealized_pnl':'期貨未平倉損益',
    'opt_pnl':'選擇權損益','opt_value':'選擇權市值','today_trading_fee':'當日手續費',
    'today_trading_tax':'當日交易稅','buy_lot':'買進口數','sell_lot':'賣出口數',
    'market_price':'市價','profit_or_loss':'未實現損益','tradable_lot':'可平倉口數',
    'unrealized_profit':'未實現獲利','unrealized_loss':'未實現虧損',
    'today_qty':'今日股數','balance':'交割銀行餘額','position_kind':'部位種類',
    'code':'契約','direction':'方向','entry_at':'進場時間','entry_price':'進場價',
    'exit_at':'出場時間','exit_price':'出場價','multiplier':'契約乘數',
    'estimated_gross_pnl':'估算毛利','matched_gross_pnl':'已配對估算毛利',
    'estimated_net_pnl':'扣費稅估算淨利','round_trip_count':'配對段數',
    'win_rate_pct':'配對勝率（%）','unmatched_close_lots':'未配對平倉口數',
    'unmatched_open_lots':'區間末未平倉口數',
}
PRIVATE = {'password','cert_password','api_key','secret','token','sdk_token','bearer_token','personal_id','person_id'}
_MATCHED_PNL_LOOKBACK_DAYS = 14
# Longer matched-P&L ranges are read one calendar month at a time.
_MATCHED_PNL_SINGLE_READ_DAYS = 31
# Earlier months stop being read after this many seconds; the panel waits 120 s in total.
_MATCHED_PNL_TOTAL_SECONDS = 60.0
# A close record and its fill can be filed under different days (night sessions, holidays).
_CLOSE_FILL_MAX_DAYS_APART = 15

_OPTIONAL_EMPTY_MARKERS = ('查無資料', '無此資料', '無資料', '無符合', '查無紀錄', '無成交', '無部位', '無庫存')


@lru_cache(maxsize=1)
def sdk_enum_members():
    # PyO3 SDK constants report module="builtins" and expose enum members as
    # class attributes. Match exact SDK types rather than walking those cycles.
    try:
        from fubon_neo import constant
    except ImportError:
        return {}
    result = {}
    for candidate in vars(constant).values():
        if isinstance(candidate, type):
            members = tuple((name, member) for name, member in vars(candidate).items()
                            if not name.startswith('_') and isinstance(member, candidate))
            if members:
                result[candidate] = members
    return result


def native_json(value, depth=0):
    if depth > 12:
        raise ValueError('富邦回應結構過深')
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError('富邦回應含無效數值')
        return value
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise ValueError('富邦回應含無效數值')
        return str(value)
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(value, Enum):
        return value.name
    if isinstance(value, (list, tuple)):
        return [native_json(row, depth+1) for row in value]
    if isinstance(value, dict):
        return {str(key): native_json(item, depth+1) for key, item in value.items() if str(key).lower() not in PRIVATE}
    members = sdk_enum_members().get(type(value))
    if members:
        for name, member in members:
            if value == member:
                return name
        raise ValueError('富邦回應含未知列舉值')
    result = {}
    for key in dir(value):
        if key.startswith('_') or key.lower() in PRIVATE:
            continue
        item = getattr(value, key)
        if not callable(item):
            result[key] = native_json(item, depth+1)
    if not result:
        raise ValueError('富邦回應格式無法辨識')
    return result


def flat(row, prefix=''):
    result = {}
    for key, value in row.items():
        name = prefix + key
        if isinstance(value, dict):
            result.update(flat(value, name+'.'))
        else:
            result[name] = value
    return result


def label(key):
    return ' · '.join(LABELS.get(part, part) for part in key.split('.'))


def result_view(payload, operation, *, note='', source_date=None):
    """Preserve None and native child records. Never coerce unknown to zero."""
    payload = native_json(payload)
    meta, summary = {}, {}
    if isinstance(payload, list):
        rows = payload
    elif isinstance(payload, dict):
        rows = next((payload[key] for key in ('data','details','maintenance_detail') if isinstance(payload.get(key), list)), [payload])
        meta = {key: value for key, value in payload.items() if key not in {'data','details','maintenance_detail','account','maintenance_summary','summary'} and not isinstance(value, (dict,list))}
        summary = payload.get('summary') or payload.get('maintenance_summary') or {}
    else:
        raise ValueError('富邦回應缺少資料物件')
    if any(not isinstance(row, dict) for row in rows):
        raise ValueError('富邦回應明細格式不完整')
    rows = [flat(row) for row in rows]
    keys = list(dict.fromkeys(key for row in rows for key in row if key not in {'account','branch_no'}))
    scalar = [key for key in keys if not any(isinstance(row.get(key), list) for row in rows)]
    details = [key for key in keys if key not in scalar]
    if source_date:
        meta['date'] = source_date
    flat_summary = flat(summary) if isinstance(summary, dict) else summary
    summary_labels = {key: label(key) for key in flat_summary} if isinstance(flat_summary, dict) else {}
    return dict(operation=operation, source='fubon', fetched_at=now().isoformat(),
        columns=[dict(key=key, label=label(key)) for key in scalar], rows=rows,
        detail_keys=details, summary=flat_summary, summary_labels=summary_labels,
        metadata=meta, note=note)


# Fubon documents no row cap for filled_history. Live checks on 2026-12-17 returned
# 495 and 638 rows in one call, equal to the sum of the bisected halves, so 200 was
# not a cap. Keep bisection only as a guard for unusually large batches.
FILLS_BISECT_THRESHOLD = 1000


class _MatchedPnlOutOfTime(Exception):
    """The time for reading earlier months is used up."""


class _MatchedPnlSuperseded(Exception):
    """The same panel has already sent a newer query, so nobody will read this answer."""


def _missing_close_lots(closed, filled):
    """Lots in close records with no fill of the same contract and price near that day.

    ``closed`` and ``filled`` are ``(key, day or None, lots)``; an undated row matches any day.
    """
    available = defaultdict(list)
    for key, day, lots in sorted(filled, key=lambda row: row[1] or date.min):
        available[key].append([day, lots])
    missing = 0.0
    for key, day, lots in sorted(closed, key=lambda row: row[1] or date.max):
        for fill in available[key]:
            if lots <= 0:
                break
            if day and fill[0] and abs((day - fill[0]).days) > _CLOSE_FILL_MAX_DAYS_APART:
                continue
            used = min(lots, fill[1])
            fill[1] -= used
            lots -= used
        missing += max(0.0, lots)
    return missing


class NativePanels:
    def __init__(self, broker, attempts=None):
        self.broker = broker
        self.lock = threading.RLock()
        self.cache = {}
        self.rate = defaultdict(deque)
        self.actions = {}
        self.leases = {}
        self.index_ids = {}
        self.index_pending = set()
        self.index_abandoned = set()
        self.last_indices = {}
        self.matched_pnl_runs = {}  # panel_id -> token of its newest matched-P&L query
        self.retiring_ids = set()
        self.broker.extra_socket_requirements = set()
        self.dto_loader = None  # Injection seam for offline tests; never a request argument.
        self.attempts = attempts
        # >0 paces account reads through the shared Fubon quota (ACCOUNT_READS); tests set 0.
        self._pacing_seconds = 0.25

    def _environment(self):
        return 'sandbox' if self.broker.config.mode=='sandbox' else 'production'

    def _account_key(self, selector):
        return json.dumps([selector.account_type,selector.broker_id,selector.account_id],ensure_ascii=False)

    def pending_attempts(self, selector):
        self.account(selector)
        if self.attempts:
            return self.attempts.pending(self._environment(),self._account_key(selector))
        return [dict(request_id=ident,operation=row.get('operation'),status='uncertain') for ident,row in self.actions.items()
                if row.get('uncertain') and row.get('account_key')==self._account_key(selector)]

    def reconcile(self, body):
        if body.instance_id!=self.broker.instance_id or self.broker.transitioning:
            raise HTTPException(409,'服務或環境已變更，請重新核對')
        self.account(body.account)
        with self.broker.lock,self.lock:
            if self.attempts:
                self.attempts.reconcile(self._environment(),self._account_key(body.account),body.request_id)
            record=self.actions.get(body.request_id)
            if record and record.get('account_key')==self._account_key(body.account):
                record.update(uncertain=False,verified=True)
            return dict(reconciled=True,submitted=False)

    def accounts(self):
        self.broker.ready()
        if self.broker.config.mode == 'demo':
            return []
        return [dict(account_type=kind, broker_id=branch, account_id=ident,
                     label=f'{"證券" if kind == "S" else "期權"} {branch}-{ident}', source='fubon',
                     environment='sandbox' if self.broker.config.mode == 'sandbox' else 'production-readonly')
                for kind, branch, ident in self.broker.accounts_raw]

    def account(self, selector, kind=None):
        self.broker.ready()
        if selector is None:
            raise ValueError('請選擇券商查詢帳戶；本機 Paper 帳戶不能代替券商帳戶')
        key = (selector.account_type, selector.broker_id, selector.account_id)
        if key not in self.broker.accounts_raw or kind and selector.account_type != kind:
            raise ValueError('請選擇本次登入回傳且符合查詢市場的券商帳戶')
        return self.broker.accounts_raw[key]

    def _symbol(self, query):
        if not query.symbol:
            raise ValueError('請填寫商品代號')
        return query.symbol.upper()

    def _dates(self, query, required=False, yearly=True):
        if required and not query.start:
            raise ValueError('請填寫開始與結束日期')
        if query.start and yearly and (query.end-query.start).days >= 365:
            raise ValueError('此行情 API 日期區間須小於一年')
        return {'from': query.start.isoformat(), 'to': query.end.isoformat()} if query.start else {}

    def _month(self, value, *, daily=False):
        if daily and value in {'1!','2!','3!'}:
            return value
        if daily and '/' in value:
            parts = value.split('/')
            if len(parts)!=2 or any(not re.fullmatch(r'\d{6}',part) for part in parts):
                raise ValueError('價差月份須為 YYYYMM/YYYYMM')
            return '/'.join(self._month(part) for part in parts)
        match = re.fullmatch(r'(\d{4})(\d{2})(?:[WF][1-5])?', value)
        if not match:
            raise ValueError('契約月份須為 YYYYMM 或官方週契約格式')
        date(int(match[1]), int(match[2]), 1)
        return value

    def _request(self, config, path, params):
        # Bound only to a fresh SDK endpoint group, never monkeypatch global
        # requests or expose its authorization config to the browser/logs.
        headers = {header: config[key] for key, header in [('api_key','X-API-KEY'),('bearer_token','Authorization'),('sdk_token','X-SDK-TOKEN')] if config.get(key)}
        if 'Authorization' in headers:
            headers['Authorization'] = 'Bearer '+headers['Authorization']
        try:
            response = httpx.get(config['base_url'].rstrip('/')+'/'+path.lstrip('/'), params=params, headers=headers, timeout=20)
            if response.status_code >= 400:
                status = response.status_code
                raise HTTPException(status if status in {400,401,403,404,429} else 502,
                    '富邦行情權限不足' if status == 403 else '富邦行情查詢受限，請一分鐘後重試' if status == 429 else f'富邦行情來源回應 HTTP {status}')
            return response.json()
        except httpx.TimeoutException:
            raise HTTPException(504, '富邦行情查詢逾時，請稍後重試') from None
        except httpx.HTTPError:
            raise HTTPException(502, '富邦行情連線失敗，請稍後重試') from None

    def market(self, kind, namespace, method, params, budget='historical'):
        self.broker.ready()
        if self.broker.config.mode == 'demo':
            raise FeatureUnavailable('展示模式沒有富邦原生資料；請在 Paper 連接行情後查詢')
        key = (self.broker.instance_id, kind, namespace, method, json.dumps(params, sort_keys=True))
        with self.lock:
            cached = self.cache.get(key)
            if cached and time.monotonic()-cached[0] < 15:
                return deepcopy(cached[1])
            calls, at = self.rate[budget], time.monotonic()
            while calls and at-calls[0] >= 60:
                calls.popleft()
            if len(calls) >= (45 if budget == 'historical' else 120):
                raise HTTPException(429, '此面板行情查詢過密，請稍後重試', headers={'Retry-After':'60'})
            calls.append(at)
            group = getattr(self.broker._client(kind), namespace)
            # Real endpoint groups are fresh instances; test doubles keep their
            # own method implementations and never reach the transport seam.
            from fugle_marketdata.rest.base_rest import BaseRest
            if isinstance(group, BaseRest):
                config = group.config
                group.request = lambda path, **values: self._request(config, path, values)
            payload = getattr(group, method)(**params)
            payload = native_json(payload)
            if not isinstance(payload,dict):
                raise ValueError('富邦行情回應缺少資料物件')
            if method not in {'stats','quote','ticker'} and not isinstance(payload.get('data'),list):
                raise ValueError('富邦行情回應缺少資料清單')
            if kind=='STK' and namespace=='intraday' and method in {'ticker','quote'}:
                if payload.get('type')!='INDEX' or payload.get('symbol')!=params.get('symbol'):
                    raise ValueError('指數行情回傳商品身分不符')
            self.cache[key] = (time.monotonic(), deepcopy(payload))
            if len(self.cache) > 128:
                self.cache.pop(next(iter(self.cache)))
            return payload

    def query(self, q):
        op, note = q.operation, ''
        # The one-year market-data limit does not apply to account queries (NativeQuery caps those).
        dates = self._dates(q, yearly=q.account is None)
        symbol_ops = {'institutional','director','etf','tdcc','sma','rsi','macd','kdj','bb','stats','index_quote'}
        symbol = self._symbol(q) if op in symbol_ops else q.symbol.upper()
        if op in {'institutional','director','etf','tdcc'}:
            method = dict(institutional='institutional_trades', director='director_holdings', etf='etf_holdings', tdcc='tdcc_distribution')[op]
            params = dict(symbol=symbol, sort='asc', **dates)
            if q.date:
                params.update({'from':q.date.isoformat(),'to':q.date.isoformat()})
            if op == 'director':
                params = {key: value[:7] if key in {'from','to'} else value for key,value in params.items()}
                note = '董監資料為月份；設質比例為 0–1，比率與百分比欄位分開呈現。'
            elif op == 'etf':
                note = '權重單位為 %；股數變動比較上一個有資料日，權重合計不保證100%。'
            else:
                note = '法人數量為股；集保 proportion 為百分比值，未把缺值補成零。'
            payload = self.market('STK','ownership',method,params)
        elif op in {'dividends','capital','listings'}:
            self._dates(q, required=True)
            params = dict(start_date=q.start.isoformat(),end_date=q.end.isoformat(),sort='asc')
            payload = self.market('STK','corporate_actions',dict(dividends='dividends',capital='capital_changes',listings='listing_applicants')[op],params)
            if isinstance(payload.get('data'), list):
                payload = dict(payload, data=[row for row in payload['data'] if (not symbol or row.get('symbol') == symbol)
                    and (not (row.get('exchange') or row.get('market')) or (row.get('exchange') or row.get('market')) in {q.market, 'TWSE' if q.market=='TSE' else 'TPEx'})])
            note = '上市申請股本：TWSE 為仟元、TPEx 為元。空白日期不推定已通過或未申請。'
        elif op in {'sma','rsi','macd','kdj','bb'}:
            params = dict(symbol=symbol,timeframe=q.timeframe)
            if q.timeframe in {'D','W','M'}:
                params.update(dates)
            if op == 'macd':
                if q.fast >= q.slow:
                    raise ValueError('MACD 快線週期須小於慢線週期')
                params.update(fast=q.fast,slow=q.slow,signal=q.signal)
            elif op == 'kdj':
                params.update(rPeriod=q.r_period,kPeriod=q.k_period,dPeriod=q.d_period)
            else:
                params['period'] = q.period
            payload = self.market('STK','technical',op,params)
            note = '富邦官方指標；分K固定近30日且不指定日期。MACD只呈現來源的MACD與信號線。'
        elif op == 'stats':
            payload = self.market('STK','historical','stats',dict(symbol=symbol))
            note = '近52週原生統計；未使用成交量推算均價。'
        elif op == 'daily':
            if not q.date:
                raise ValueError('歷史日行情需指定單一交易日')
            params = dict(product=self._symbol(q),date=q.date.isoformat(),session=q.session)
            if q.month:
                params['contractMonth'] = self._month(q.month,daily=True)
            payload = self.market('FUT','historical','daily',params)
            note = '成交量為口；價差成交量另列，夜盤結算價／未平倉量缺值維持未知。當日日行情約盤後17:30發布。'
        elif op == 'option_candles':
            self._dates(q, required=True)
            if q.timeframe=='3':
                raise ValueError('期權歷史K不支援3分K')
            if q.strike is None or not q.month:
                raise ValueError('選擇權歷史需指定月份、履約價與買賣權')
            params = dict(product=self._symbol(q),contractMonth=self._month(q.month),strikePrice=q.strike,
                          callPut='CALL' if q.right=='C' else 'PUT',timeframe=q.timeframe,session=q.session,sort='asc',**dates)
            payload = self.market('OPT','historical','candles',params)
            note = '選擇權成交量為口；沒有成交金額或任意連續選擇權替代。'
        elif op == 'indices':
            payload = self.market('STK','intraday','tickers',dict(type='INDEX',market=q.market),'intraday')
            if q.search.strip():
                term=q.search.strip().casefold()
                payload=dict(payload,data=[row for row in payload['data'] if term in str(row.get('symbol','')).casefold() or term in str(row.get('name','')).casefold()])
                note='名稱／代碼篩選在本機處理，商品身分使用富邦原生清單。'
        elif op == 'index_quote':
            ticker = self.market('STK','intraday','ticker',dict(symbol=symbol),'intraday')
            if ticker.get('type') != 'INDEX':
                raise ValueError('請從原生指數清單選擇指數商品')
            payload = self.market('STK','intraday','quote',dict(symbol=symbol),'intraday')
            note = '指數行情只供查閱，不可交易；訂閱期間的新值會經SSE更新。'
        else:
            payload, note = self.account_query(q)
        return result_view(payload, op, note=note)

    def _call_sdk_optional(self, fn, *args, deadline: float | None = None):
        # Finished days cannot change; skip spending the shared quota on them again.
        return cached_read(self.broker, fn, args, lambda: self._call_sdk_optional_uncached(fn, *args, deadline=deadline))

    def _call_sdk_optional_uncached(self, fn, *args, deadline: float | None = None):
        for attempt in range(2):
            if self._pacing_seconds > 0:
                ACCOUNT_READS.wait()
            with self.broker.lock:
                result = fn(*args)
            if field(result, 'is_success', False):
                data = field(result, 'data')
                return native_json(data) if data is not None else []
            msg = str(field(result, 'message', '富邦 API 請求失敗') or '富邦 API 請求失敗')
            if '業務系統流量控管' in msg and attempt == 0 and (deadline is None or time.monotonic() < deadline - 1.5):
                if self._pacing_seconds > 0:
                    time.sleep(1.05)
                continue
            if any(marker in msg for marker in _OPTIONAL_EMPTY_MARKERS):
                return []
            raise ValueError(msg)
        return []

    def _call_sdk_optional_with_fallback(
        self,
        fn,
        primary_args: tuple,
        fallback_args: tuple,
        *,
        deadline: float | None = None,
    ) -> tuple[Any, bool]:
        try:
            return self._call_sdk_optional(fn, *primary_args, deadline=deadline), True
        except ValueError:
            return self._call_sdk_optional(fn, *fallback_args, deadline=deadline), False

    def _fetch_futopt_fills_complete(
        self,
        sdk,
        account,
        mkt,
        start_d: date,
        end_d: date,
        *,
        budget: dict[str, Any],
        bisect_threshold: int | None = None,
    ) -> tuple[list[Any], bool]:
        deadline = budget.get('deadline')
        if check := budget.get('check'):
            check()
        raw_data = self._call_sdk_optional(
            sdk.futopt.filled_history,
            account,
            mkt,
            start_d.strftime('%Y%m%d'),
            end_d.strftime('%Y%m%d'),
            deadline=deadline,
        )
        raw = raw_data if isinstance(raw_data, list) else []
        if bisect_threshold is None:
            bisect_threshold = FILLS_BISECT_THRESHOLD
        if len(raw) < bisect_threshold:
            return raw, False
        if start_d >= end_d:
            return raw, True
        if budget.get('extra_calls', 0) < 2 or (deadline is not None and time.monotonic() >= deadline):
            return raw, True
        mid = start_d + timedelta(days=(end_d - start_d).days // 2)
        budget['extra_calls'] = int(budget['extra_calls']) - 2
        left, left_warn = self._fetch_futopt_fills_complete(
            sdk, account, mkt, start_d, mid, budget=budget, bisect_threshold=bisect_threshold
        )
        right, right_warn = self._fetch_futopt_fills_complete(
            sdk, account, mkt, mid + timedelta(days=1), end_d, budget=budget, bisect_threshold=bisect_threshold
        )
        # Never merge `raw + left + right`: bisected calls must replace the wide batch to avoid double-counting fills without filled_no.
        return left + right, left_warn or right_warn

    @staticmethod
    def _matched_pnl_segments(start: date, end: date) -> list[tuple[date, date]]:
        """Split a long range into calendar months, newest first.

        Whole months keep the same bounds in every query, so finished ones are reused
        from the history cache.
        """
        if (end - start).days <= _MATCHED_PNL_SINGLE_READ_DAYS:
            return [(start, end)]
        segments = []
        while end >= start:
            first = max(start, end.replace(day=1))
            segments.append((first, end))
            end = first - timedelta(days=1)
        return segments

    def _fetch_matched_pnl_closes(self, sdk, account, start: date, end: date, active_td: date | None,
                                  *, deadline: float) -> tuple[list[Any], date]:
        """Read one segment's close records; returns them with the last trading day covered."""
        read = sdk.futopt_accounting.close_position_record
        start_ymd, end_ymd = start.strftime('%Y%m%d'), end.strftime('%Y%m%d')
        effective_end = end
        if active_td is not None:
            raw, extended = self._call_sdk_optional_with_fallback(
                read, (account, start_ymd, active_td.strftime('%Y%m%d')), (account, start_ymd, end_ymd), deadline=deadline,
            )
            if extended:
                effective_end = active_td
        else:
            raw = self._call_sdk_optional(read, account, start_ymd, end_ymd, deadline=deadline)
        return raw if isinstance(raw, list) else [], effective_end

    def _fetch_matched_pnl_fills(self, sdk, account, start: date, end: date, effective_end: date,
                                 close_list: list[Any], has_opt: bool, *, deadline: float, check):
        """Read one segment's day and night fills, then re-read days its close records say are missing.

        Returns ``(batches, effective_end, incomplete)``; a batch is
        ``(session, first day, last day, rows, lookback)``.
        """
        from .trade_review import _futopt_symbol_terms, _parse_date_opt

        budget: dict[str, Any] = {'extra_calls': 14, 'deadline': deadline, 'check': check}
        incomplete = False
        # Fubon stamps a night session with its opening day, even fills after midnight.
        # Those 00:00–05:00 fills happened on `start`, so read night batches from the day before.
        night_start = start - timedelta(days=1)

        def read(market, first, last):
            nonlocal incomplete
            rows, capped = self._fetch_futopt_fills_complete(sdk, account, market, first, last, budget=budget)
            incomplete = incomplete or capped
            return rows

        day_mkt = self._constant('FutOptMarketType', 'Future')
        night_mkt = self._constant('FutOptMarketType', 'FutureNight')
        day_raw = read(day_mkt, start, end)
        try:
            night_raw = read(night_mkt, night_start, effective_end)
        except ValueError:
            if effective_end == end:
                raise
            effective_end = end
            night_raw = read(night_mkt, night_start, end)

        # security type -> [(session, market, last day, rows)]
        by_type = {'FUT': [('regular', day_mkt, end, day_raw), ('afterhours', night_mkt, effective_end, night_raw)]}
        if has_opt:
            opt_day_mkt = self._constant('FutOptMarketType', 'Option')
            opt_night_mkt = self._constant('FutOptMarketType', 'OptionNight')
            opt_day_raw = read(opt_day_mkt, start, end)
            try:
                opt_night_raw = read(opt_night_mkt, night_start, effective_end)
            except ValueError:
                if effective_end == end:
                    raise
                opt_night_raw = read(opt_night_mkt, night_start, end)
            by_type['OPT'] = [('regular', opt_day_mkt, end, opt_day_raw),
                              ('afterhours', opt_night_mkt, effective_end, opt_night_raw)]

        # A futures fill, or a fill for a different strike, cannot cover a missing
        # close for this contract. Close records may lack a day/night label.
        def covered_contracts(rows):
            return {
                (trading_day, _futopt_symbol_terms(row))
                for row in rows
                if isinstance(row, dict) and not row.get('symbol_leg2')
                and (trading_day := _parse_date_opt(row.get('date'))) is not None
                and start <= trading_day <= effective_end
            }

        close_contracts = covered_contracts(close_list)
        for security_type, markets in by_type.items():
            expected = {pair for pair in close_contracts if pair[1][2] == security_type}
            present = set().union(*(covered_contracts(rows) for *_, rows in markets))
            for missing_day in sorted({day for day, _ in expected - present}):
                for _, market, batch_end, rows in markets:
                    if missing_day > batch_end:
                        continue
                    if budget['extra_calls'] == 0 or time.monotonic() >= budget['deadline']:
                        break
                    budget['extra_calls'] -= 1
                    try:
                        extra = read(market, missing_day, missing_day)
                    except ValueError:
                        continue
                    missing_contracts = {terms for day, terms in expected - present if day == missing_day}
                    rows.extend(
                        row for row in extra
                        if isinstance(row, dict) and not row.get('symbol_leg2')
                        and _parse_date_opt(row.get('date')) == missing_day
                        and _futopt_symbol_terms(row) in missing_contracts
                    )
                present = set().union(*(covered_contracts(rows) for *_, rows in markets))
            incomplete = incomplete or bool(expected - present)

        batches = [(session, start, batch_end, rows, False)
                   for markets in by_type.values() for session, _, batch_end, rows in markets]
        return batches, effective_end, incomplete

    def _query_futopt_matched_pnl(self, q, account):
        self._dates(q, required=True, yearly=False)
        if not q.panel_id:
            return self._matched_pnl(q, account, lambda: None)
        token = object()
        with self.lock:
            self.matched_pnl_runs[q.panel_id] = token

        def check_current():
            if self.matched_pnl_runs.get(q.panel_id) is not token:
                raise _MatchedPnlSuperseded
        try:
            return self._matched_pnl(q, account, check_current)
        except _MatchedPnlSuperseded:
            raise HTTPException(409, '同一面板已送出較新的查詢') from None
        finally:
            with self.lock:
                if self.matched_pnl_runs.get(q.panel_id) is token:
                    del self.matched_pnl_runs[q.panel_id]

    def _matched_pnl(self, q, account, check_current):

        from .trade_review import (
            _active_taifex_trading_date,
            _actual_futopt_fill_date,
            _convert_futopt_symbol,
            _extract_hms,
            _futopt_fill_history_notice,
            _futopt_cost,
            _futopt_symbol_terms,
            _load_future_products,
            _octype_label,
            _parse_date_opt,
            _safe_float,
            match_futopt_range_pnl,
        )

        current_dt = now()
        today = current_dt.date()
        active_td = _active_taifex_trading_date(current_dt)
        want_active_night = q.end == today and active_td > today

        sdk = self.broker.sdk
        segments = self._matched_pnl_segments(q.start, q.end)
        total_deadline = time.monotonic() + _MATCHED_PNL_TOTAL_SECONDS
        stopped = ''

        def read_newest_first(items, read):
            """Read until a segment fails or time runs out. Only an unbroken recent stretch is kept:
            pairing across a missing month would match the wrong positions."""
            nonlocal stopped
            results = []
            for index, item in enumerate(items):
                def check():
                    check_current()
                    if index and time.monotonic() >= total_deadline:
                        raise _MatchedPnlOutOfTime
                try:
                    check()
                    results.append(read(item, time.monotonic() + 18.0, check))
                except _MatchedPnlSuperseded:
                    raise
                except _MatchedPnlOutOfTime:
                    stopped = '查詢時間已達上限'
                    break
                except Exception:  # an SDK panic is a BaseException and still gets through
                    if not index:
                        raise
                    stopped = '更早的月份查詢失敗，或超出券商可查範圍'
                    break
            return results

        # Read every close record first: an option closed in one month may have been opened in an earlier one.
        closes = read_newest_first(segments, lambda seg, deadline, _: self._fetch_matched_pnl_closes(
            sdk, account, *seg, active_td if want_active_night and seg[1] == q.end else None, deadline=deadline))
        has_opt = any(isinstance(r, dict) and _futopt_symbol_terms(r)[2] == 'OPT' for rows, _ in closes for r in rows)
        fetched = read_newest_first(list(zip(segments, closes)), lambda item, deadline, check: self._fetch_matched_pnl_fills(
            sdk, account, *item[0], item[1][1], item[1][0], has_opt, deadline=deadline, check=check))

        effective_end = fetched[0][1]
        include_active_night = effective_end > q.end
        incomplete_warning = any(incomplete for _, _, incomplete in fetched)
        fill_batches: list[tuple[str, date, date, list[Any], bool]] = [
            batch for batches, _, _ in fetched for batch in batches
        ]
        segment_closes = [[
            row for row in rows
            if not isinstance(row, dict) or (day := _parse_date_opt(row.get('date'))) is None or first <= day <= last
        ] for (rows, _), (first, _), (_, last, _) in zip(closes, segments, fetched)]
        close_list = [row for rows in segment_closes for row in rows]
        # The oldest months may hold nothing at all: no trades, or the broker no longer returns
        # them. Do not claim to cover them, and look back from the first month that has data.
        read_start = segments[len(fetched) - 1][0]
        with_data = [first for (first, _), rows, (batches, _, _) in zip(segments, segment_closes, fetched)
                     if rows or any(batch[3] for batch in batches)]
        covered_start = min(with_data, default=read_start)

        # FIFO needs the position held when the range opens, so read earlier fills
        # too. They get their own budget and never starve the requested range.
        lookback_end = covered_start - timedelta(days=1)
        lookback_start = covered_start - timedelta(days=_MATCHED_PNL_LOOKBACK_DAYS)
        lookback_incomplete = False
        lookback_deadline = time.monotonic() + 12.0

        def check_lookback():
            check_current()
            if time.monotonic() >= lookback_deadline:
                raise _MatchedPnlOutOfTime
        lookback_budget: dict[str, Any] = {'extra_calls': 12, 'deadline': lookback_deadline, 'check': check_lookback}
        range_contracts = {
            _futopt_symbol_terms(row)
            for rows in [close_list, *(batch[3] for batch in fill_batches)]
            for row in rows if isinstance(row, dict)
        }
        if range_contracts:
            markets = [('regular', 'Future'), ('afterhours', 'FutureNight')]
            if has_opt:
                markets += [('regular', 'Option'), ('afterhours', 'OptionNight')]
            for session_name, market_name in markets:
                market = self._constant('FutOptMarketType', market_name)
                try:
                    earlier, capped = self._fetch_futopt_fills_complete(
                        sdk, account, market, lookback_start, lookback_end, budget=lookback_budget
                    )
                except (ValueError, HTTPException, _MatchedPnlOutOfTime):
                    lookback_incomplete = True
                    continue
                lookback_incomplete = lookback_incomplete or capped
                fill_batches.append((session_name, lookback_start, lookback_end, [
                    row for row in earlier
                    if isinstance(row, dict)
                    and (day := _parse_date_opt(row.get('date'))) is not None
                    and lookback_start <= day <= lookback_end
                    and _futopt_symbol_terms(row) in range_contracts
                ], True))

        sym_cache: dict[tuple, tuple[str, str]] = {}

        def resolve_code(row: dict) -> tuple[str, str]:
            ckey = _futopt_symbol_terms(row)
            if ckey in sym_cache:
                return sym_cache[ckey]
            code = _convert_futopt_symbol(self.broker, ckey, lambda name: self._constant('CallPut', name))
            sec = ckey[2]
            sym_cache[ckey] = (code, sec)
            return code, sec

        deduped = {}
        acct_key = self._account_key(q.account)
        skipped_spread_count = 0
        skipped_invalid_count = 0
        counts = {'day': 0, 'night': 0, 'opt': 0}

        for batch_idx, (session_name, batch_start, batch_end, raw_rows, lookback) in enumerate(fill_batches):
            for idx, row in enumerate(raw_rows):
                if not isinstance(row, dict):
                    skipped_invalid_count += 1
                    continue
                rec_date = _parse_date_opt(row.get('date'))
                time_str = _extract_hms(row.get('filled_time') or row.get('time') or '')
                actual_date = _actual_futopt_fill_date(rec_date, session_name, time_str)
                # Batches follow when the fill happened (Taipei time), so a post-midnight night
                # fill, which two neighbouring reads can both return, counts in exactly one.
                if rec_date is not None and (
                    rec_date > batch_end or not batch_start <= (actual_date or rec_date) <= batch_end
                ):
                    continue
                if row.get('symbol_leg2'):
                    skipped_spread_count += not lookback
                    continue
                code, sec = resolve_code(row)
                qty = _safe_float(row.get('filled_lots')) or _safe_float(row.get('filled_lot')) or _safe_float(row.get('lot')) or _safe_float(row.get('quantity')) or 0.0
                price = _safe_float(row.get('filled_price')) or _safe_float(row.get('filled_avg_price')) or 0.0
                if not code or qty <= 0 or price <= 0:
                    skipped_invalid_count += not lookback
                    lookback_incomplete = lookback_incomplete or lookback
                    continue
                raw_filled_no = str(row.get('filled_no') or '').strip()
                filled_no = '' if not raw_filled_no or not raw_filled_no.strip('0') else raw_filled_no
                order_no = str(row.get('order_no') or '').strip()
                date_iso = actual_date.isoformat() if actual_date else batch_start.isoformat()
                side = str(row.get('buy_sell') or '')
                dkey = (
                    (code, session_name, filled_no, order_no, date_iso, time_str, side, qty, price)
                    if filled_no
                    else (code, '', session_name, batch_idx, idx, order_no, date_iso, time_str, side, qty, price)
                )
                if dkey not in deduped:
                    deduped[dkey] = {
                        'id': f'{session_name}:{batch_idx}:{filled_no or order_no or idx}:{idx}',
                        'account_key': acct_key,
                        'date': date_iso,
                        'code': code,
                        'security_type': sec,
                        'side': side,
                        'price': price,
                        'quantity': qty,
                        'unit': '口',
                        'octype': _octype_label(str(row.get('order_type') or '')),
                        'session': session_name,
                        'time': time_str,
                        'lookback': lookback,
                    }
                    if lookback:
                        continue
                    if sec == 'OPT':
                        counts['opt'] += 1
                    elif session_name == 'afterhours':
                        counts['night'] += 1
                    else:
                        counts['day'] += 1

        close_records = []
        # Lots the broker says traded, per (contract, price). One order can be split
        # over several close rows, so an order counts once at its largest row.
        closed_orders: dict[tuple, float] = {}
        for row_idx, row in enumerate(close_list):
            if not isinstance(row, dict):
                continue
            rec_date = _parse_date_opt(row.get('date'))
            close_records.append({
                'fee': _safe_float(row.get('transaction_fee')),
                'tax': _safe_float(row.get('tax')),
            })
            price, lots = _safe_float(row.get('price')), _safe_float(row.get('orig_lots'))
            if price and lots and not row.get('symbol_leg2'):
                order = str(row.get('order_no') or '').strip() or f'row:{row_idx}'
                order_key = (resolve_code(row)[0], price, rec_date, order)
                closed_orders[order_key] = max(closed_orders.get(order_key, 0.0), lots)

        missing_lots = _missing_close_lots(
            [((code, price), day, lots) for (code, price, day, _), lots in closed_orders.items()],
            [((fill['code'], fill['price']), _parse_date_opt(fill['date']), fill['quantity']) for fill in deduped.values()],
        )

        future_products = _load_future_products(self.broker)
        with self.broker.lock:
            catalog = deepcopy(self.broker.catalog)
        unmatched_lookback: list[dict[str, Any]] = []
        cost = _futopt_cost(q)
        summary, rows = match_futopt_range_pnl(list(deduped.values()), close_records, catalog,
                                               future_products=future_products, unmatched_lookback=unmatched_lookback,
                                               cost=cost)
        missing_mult = sum(1 for r in rows if r.get('estimated_gross_pnl') is None)

        source_parts = [f'日盤成交 {counts["day"]} 筆', f'夜盤成交 {counts["night"]} 筆']
        if counts['opt'] > 0:
            source_parts.append(f'選擇權成交 {counts["opt"]} 筆')
        source_parts.append(f'平倉紀錄 {len(close_records)} 筆')
        night_tag = f'（已納入進行中夜盤帳務日 {effective_end.isoformat()}）' if include_active_night else ''
        fee_note = (
            f'費稅依設定估算：手續費每口來回臺指 {cost.fee_for("other", "TXF"):g} 元、小台 {cost.fee_for("other", "MXF"):g} 元、微台 {cost.fee_for("micro", "TMF"):g} 元、股期 {cost.fee_for("stock"):g} 元、其他期貨 {cost.fee_for("other"):g} 元，期交稅單邊 {cost.tax_rate_pct:g}%，只計已配對的期貨段。'
            if cost else '費稅取自平倉紀錄（通常僅含平倉單邊費稅）。'
        )
        note = (
            '富邦期權 API 未提供歷史區間逐筆已實現損益；此表以成交明細配對（平倉先配當日開倉、不足再依序配先前留倉）與官方契約乘數估算毛利，'
            f'{fee_note}夜盤跨午夜成交（00:00～05:00）已自動換算為實際台北日期（開盤日 +1 日）並依實際時間配對與排序{night_tag}。'
            f'來源：{"、".join(source_parts)}。今日官方正確總損益請查「期權當日損益／權益」。'
        )
        if skipped_spread_count > 0:
            note += f' 已略過 {skipped_spread_count} 筆價差成交（未納入單腳配對）。'
        if skipped_invalid_count > 0:
            note += f' 另有 {skipped_invalid_count} 筆缺價格或口數明細未計入。'
        if missing_mult > 0:
            note += f' 另有 {missing_mult} 段缺契約乘數未計入毛利總計。'
        warnings = []
        if read_start > q.start:
            warnings.append(f'以下只計入 {read_start.isoformat()} 起的損益，不是所選的完整區間：{stopped}。請稍後重查或縮短區間。')
        if covered_start > read_start:
            warnings.append(f'{read_start.isoformat()} 到 {(covered_start - timedelta(days=1)).isoformat()} 查無成交與平倉紀錄，可能沒有交易，也可能是券商未回傳；若當時有交易或留倉，以下損益並不完整。')
        if missing_lots > 0:
            if not cost:
                summary['estimated_net_pnl'] = None
            tail = '毛利與淨利只含已配對的成交。' if cost else '毛利只含已取得的成交，不計算淨利。'
            warnings.append(f'有 {missing_lots:g} 口平倉紀錄找不到對應成交，{tail}')
        if incomplete_warning:
            if not cost:
                summary['estimated_net_pnl'] = None
            warnings.append('部分成交明細可能達查詢上限，或平倉紀錄缺少同契約的成交；結果僅涵蓋已取得的成交。')
        missing_cost = sum(1 for r in close_records if r['fee'] is None or r['tax'] is None)
        if missing_cost and not cost:
            warnings.append(f'有 {missing_cost} 筆平倉紀錄缺手續費或稅，費稅合計與淨利無法確定。')
        if lookback_incomplete or unmatched_lookback:
            warnings.append(f'期初部位無法完整回推（往前查 {_MATCHED_PNL_LOOKBACK_DAYS} 天）；若開始日前已有部位，配對與損益可能不準，請把開始日往前調整後重查。')

        history_notice = _futopt_fill_history_notice(q.start, today)
        if history_notice:
            note += f' {history_notice}'

        return {
            'warning': ' '.join(warnings),
            'summary': summary,
            'data': rows,
            'day_fills': counts['day'],
            'night_fills': counts['night'],
            'opt_fills': counts['opt'],
            'close_records': len(close_records),
            'covered_start': covered_start.isoformat(),
            'effective_end': effective_end.isoformat(),
            'skipped_spread': skipped_spread_count,
            'skipped_invalid': skipped_invalid_count,
        }, note

    def account_query(self, q):
        op = q.operation
        account = self.account(q.account, 'F' if op in {'close_records', 'futopt_matched_pnl'} else 'S' if op in {'credit_margin','credit_daytrade','settlements','realized','maintenance','batch_lists','batch_detail'} else None)
        if op == 'futopt_matched_pnl':
            return self._query_futopt_matched_pnl(q, account)
        sdk, note = self.broker.sdk, ''
        condition_ops = {'conditions','condition_history','trails','trail_history','condition_by_id'}
        if op in condition_ops and self._pacing_seconds > 0:
            # Follows the 條件單 list's own reads; wait before the lock so an order is not held up.
            ACCOUNT_READS.wait()
        with self.broker.lock:
            if op in {'credit_margin','credit_daytrade'}:
                method = 'margin_quota' if op=='credit_margin' else 'daytrade_and_stock_info'
                payload = unwrap(getattr(sdk.stock,method)(account,self._symbol(q)))
                note = '券商查詢帳戶獨立於Paper交易帳戶。配額null表示無上限；成數null表示停資／停券。' if op=='credit_margin' else 'status為券商狀態位元；預收null表示不需預收，不是遺漏或零額度。'
            elif op == 'settlements':
                payload = unwrap(sdk.accounting.query_settlement(account,q.settlement_range))
                note = '原始交割明細：date與settlement_date分開；缺日期或金額不補零、不推算銀行扣款日。'
            elif op == 'realized':
                payload = native_json(unwrap(sdk.accounting.realized_gains_and_loses(account)))
                if q.start:
                    payload = [row for row in payload if q.start <= self._record_date(row.get('date')) <= q.end]
                note = '僅券商目前回傳紀錄；來源未保證涵蓋所選完整歷史區間，日期只過濾已回傳明細。'
            elif op == 'maintenance':
                payload = unwrap(sdk.accounting.maintenance(account))
            elif op == 'close_records':
                self._dates(q, required=True, yearly=False)
                payload = unwrap(sdk.futopt_accounting.close_position_record(account,q.start.strftime('%Y%m%d'),q.end.strftime('%Y%m%d')))
                note = '原始口數不是配對開倉成本；此紀錄未提供逐筆損益，不自行推造。'
            elif op in condition_ops:
                client = sdk.stock if q.account.account_type=='S' else sdk.futopt
                params = {'market_type':self._constant('FutOptConditionMarketType','FutureNight' if q.session=='afterhours' else 'Future')} if q.account.account_type=='F' else {}
                if op in {'condition_history','trail_history'}:
                    self._dates(q, required=True, yearly=False)
                    method = 'get_condition_history' if op=='condition_history' else 'get_trail_history'
                    payload = unwrap(getattr(client,method)(account,q.start.strftime('%Y%m%d'),q.end.strftime('%Y%m%d'),**params))
                elif op == 'condition_by_id':
                    if not q.guid:
                        raise ValueError('請填寫條件單號')
                    payload = unwrap(client.get_condition_order_by_id(account,q.guid,**params))
                else:
                    payload = unwrap(getattr(client,'get_trail_order' if op=='trails' else 'get_condition_order')(account,**params))
                note = '券商原始狀態與父子紀錄；查詢成功不代表條件已生效、已成交或已建立保護。'
            elif op == 'order_history':
                self._dates(q, required=True, yearly=False)
                if q.account.account_type == 'S':
                    if (q.end-q.start).days >= 30:
                        raise ValueError('股票委託歷史每次最多30日')
                    payload = unwrap(sdk.stock.order_history(account,q.start.strftime('%Y%m%d'),q.end.strftime('%Y%m%d')))
                else:
                    if q.start < now().date().fromordinal(now().date().toordinal()-1) or q.end > now().date():
                        raise ValueError('期權委託歷史僅支援最近兩日')
                    payload = unwrap(sdk.futopt.order_history(account,q.start.strftime('%Y%m%d'),q.end.strftime('%Y%m%d')))
                note = '券商歷史委託；股票最多30日，期權僅最近兩日。'
            elif op in {'batch_lists','batch_detail'}:
                batches = unwrap(sdk.stock.batch_order_lists(account))
                if op == 'batch_lists':
                    payload = batches
                else:
                    matching = [row for row in batches if str(field(row,'batch_seq_no')) == q.batch_id]
                    if len(matching) != 1:
                        raise ValueError('請選擇此帳戶目前回傳的批次序號')
                    payload = unwrap(sdk.stock.batch_order_detail(account,matching[0]))
                note = '批次執行結果不等於最新委託狀態，亦不保證全成全敗。'
            elif op == 'today_orders':
                client = sdk.stock if q.account.account_type == 'S' else sdk.futopt
                payload = unwrap(client.get_order_results(account))
                note = '當日券商委託快照（唯讀）；Paper 模式不可下單、改價或刪單。'
            elif op == 'filled_history':
                from .trade_review import _futopt_fill_history_notice
                self._dates(q, required=True, yearly=False)
                if q.account.account_type == 'S':
                    if (q.end - q.start).days >= 30:
                        raise ValueError('股票成交歷史每次最多30日')
                    payload = unwrap(sdk.stock.filled_history(account, q.start.strftime('%Y%m%d'), q.end.strftime('%Y%m%d')))
                    note = '券商成交明細（唯讀）。'
                elif 'session' in q.model_fields_set:
                    payload, note = self._futopt_fills(sdk, account, q, q.session)
                else:
                    # Fubon splits this query by market type; the panel wants one list.
                    payload, failed, notes = [], [], []
                    for session, label in (('regular', '日盤'), ('afterhours', '夜盤')):
                        try:
                            rows, session_note = self._futopt_fills(sdk, account, q, session)
                        except Exception as error:
                            failed.append((label, error))
                            continue
                        payload += [{'market_session': label, **row} for row in rows]
                        if session == 'afterhours' or '查詢失敗' in session_note:
                            notes.append(session_note)
                    if len(failed) == 2:
                        raise failed[0][1]
                    notes += [f'{label}查詢失敗，以下未包含{label}成交，請稍後重查。' for label, _ in failed]
                    note = ' '.join(notes) or '券商成交明細（唯讀）；含日盤與夜盤、期貨與選擇權。'
                if q.account.account_type == 'F':
                    notice = _futopt_fill_history_notice(q.start, now().date())
                    if notice:
                        note += f' {notice}'
            elif op == 'broker_positions':
                fn = sdk.accounting.unrealized_gains_and_loses if q.account.account_type == 'S' else sdk.futopt_accounting.query_single_position
                payload = self._call_sdk_optional(fn, account)
                note = '券商目前持倉（唯讀）；與本機 Paper 模擬部位分開。'
            elif op == 'broker_equity':
                payload = unwrap(sdk.accounting.bank_remain(account) if q.account.account_type == 'S'
                                 else sdk.futopt_accounting.query_margin_equity(account))
                note = '券商帳戶資金／權益（唯讀）；與本機 Paper 模擬資金分開。'
            else:
                raise ValueError('未支援的原生查詢')
        return payload, note

    def _futopt_fills(self, sdk, account, q, session):
        from .trade_review import _active_taifex_trading_date
        night = session == 'afterhours'
        session_label = '夜盤' if night else '日盤'
        # Futures and options are separate market_type values in the Fubon SDK.
        markets = (('期貨', 'FutureNight'), ('選擇權', 'OptionNight')) if night else (('期貨', 'Future'), ('選擇權', 'Option'))
        start_ymd = q.start.strftime('%Y%m%d')
        end_ymd = q.end.strftime('%Y%m%d')
        current_dt = now()
        active_td = _active_taifex_trading_date(current_dt)
        include_active = night and q.end == current_dt.date() and active_td > q.end

        def read(market_type, end):
            return self._call_sdk_optional(sdk.futopt.filled_history, account, market_type, start_ymd, end) or []

        rows: list[Any] = []
        errors: list[tuple[str, Exception]] = []
        extended = False
        for label, name in markets:
            market_type = self._constant('FutOptMarketType', name)
            try:
                data = None
                if include_active:
                    try:
                        data = read(market_type, active_td.strftime('%Y%m%d'))
                        extended = True
                    except ValueError:
                        pass
                if data is None:
                    data = read(market_type, end_ymd)
            except Exception as error:
                errors.append((label, error))
                continue
            earlier = list(rows)
            rows.extend(row for row in data if row not in earlier)
        if len(errors) == len(markets):
            raise errors[0][1]

        note = (f'券商成交明細（唯讀）；已納入進行中夜盤帳務日 {active_td.isoformat()}（夜盤 15:00～次日 05:00 歸屬次一交易日）。'
                if extended else '券商成交明細（唯讀）；期貨與選擇權一併查詢。')
        for label, _ in errors:
            note += f' {session_label}{label}成交查詢失敗，結果不完整。'
        return rows, note

    def _record_date(self, value):
        text = str(value).replace('/','-')
        if len(text)==8 and text.isdigit():
            text = text[:4]+'-'+text[4:6]+'-'+text[6:]
        return date.fromisoformat(text[:10])

    def _constant(self, group, name):
        if self.dto_loader:
            return self.dto_loader('constant',group,name)
        from fubon_neo import constant
        return getattr(getattr(constant,group),name)

    def _dto(self, name, **params):
        if self.dto_loader:
            return self.dto_loader('dto',name,params)
        from fubon_neo import sdk, constant
        factory = getattr(sdk,name,None) or getattr(constant,name)
        return factory(**params)

    def condition_list(self, selector):
        self.account(selector)
        return self.broker.condition_list(selector.model_dump())

    def validate_action(self, body):
        """Local validation only, available in Paper; never dispatches a write."""
        if body.instance_id != self.broker.instance_id or self.broker.transitioning:
            raise HTTPException(409, '服務或交易環境已變更，請重新核對帳戶')
        self.account(body.account)
        if body.operation != 'condition_cancel':
            limit = self.broker.config.max_quantity * (1000 if body.account.account_type=='S' else 1)
            quantities = [row.quantity for row in body.legs] if body.operation=='batch_place' else [body.quantity]
            if any(qty > limit for qty in quantities):
                raise ValueError('委託數量超過本機單筆上限')
            if body.operation=='dualleg_place' and any(row.quantity!=body.quantity for row in body.legs):
                raise ValueError('兩腳口數須與共同口數一致')
            if body.account.account_type=='S' and any(qty % 1000 for qty in quantities):
                raise ValueError('此進階委託版面僅支援整股，股數須為1000的倍數')
            if body.start and body.start < now().date():
                raise ValueError('新條件單開始日期不可早於今日')
            if body.operation=='trail_create' and body.account.account_type=='S' and Decimal(str(body.price)).as_tuple().exponent < -2:
                raise ValueError('股票移動鎖利基準價最多兩位小數，不自動四捨五入')
        return dict(valid=True, submitted=False, mode=self.broker.config.mode,
                    message='格式與本機數量檢核通過，未送至券商；券商商品、額度與條件資格仍以送出時核定為準')

    def action(self, body):
        # Guards precede account access, DTO construction and every SDK write.
        with self.broker.lock, self.lock:
            if body.instance_id != self.broker.instance_id or self.broker.transitioning:
                raise HTTPException(409, '服務或交易環境已變更，請重新核對帳戶')
            cfg = self.broker.config
            if cfg.mode not in {'sandbox','live'} or cfg.mode=='live' and not cfg.live_enabled:
                raise HTTPException(409, 'Paper／展示模式不會送出或取消券商條件單、批次及複式委託；可先檢核草稿')
            if self.broker.sdk_broken:
                raise HTTPException(503, SDK_BROKEN_MESSAGE + '；這次要求沒有送出')
            fingerprint = hashlib.sha256(body.model_dump_json().encode()).hexdigest()
            if body.request_id in self.actions:
                old = self.actions[body.request_id]
                if old['fingerprint'] != fingerprint or old.get('uncertain') or old.get('verified'):
                    raise HTTPException(409, '此送出識別碼已有紀錄，請先至券商核對結果，勿重複送出')
                return deepcopy(old['result'])
            self.validate_action(body)
            account = self.account(body.account)
            future = body.account.account_type=='F'
            if body.operation != 'condition_cancel' and ('futopt' if future else 'stock') not in self.broker.connected_sockets:
                raise HTTPException(409, '對應市場行情尚未連線，拒絕新增券商委託')
            account_key=self._account_key(body.account)
            if any(row.get('uncertain') and row.get('account_key')==account_key for row in self.actions.values()):
                raise HTTPException(409,'此帳戶有送出結果待核對，請先核對券商紀錄')
            if len(self.actions)>=256:
                raise HTTPException(409,'本次服務送出紀錄已滿，請先完成券商核對再重新啟動服務')
            dispatch=self._prepare_action(body,account,future)
            if self.attempts:
                previous=self.attempts.begin(self._environment(),body.request_id,account_key,body.operation,fingerprint)
                if previous is not None:
                    return previous
            self.actions[body.request_id] = dict(fingerprint=fingerprint,uncertain=True,account_key=account_key,operation=body.operation)
            try:
                payload = dispatch()
                result = result_view(unwrap(payload),body.operation,
                    note='券商已回覆此請求；請再查詢狀態，不代表已成交或已生效保護。批次不保證全成全敗。')
                result.update(submitted=True,request_id=body.request_id,environment=cfg.mode)
                if self.attempts:
                    self.attempts.complete(self._environment(),body.request_id,result)
                self.actions[body.request_id] = dict(fingerprint=fingerprint,result=deepcopy(result),account_key=account_key)
                return result
            except Exception:
                if self.attempts:
                    self.attempts.uncertain(self._environment(),body.request_id)
                # A transport error can happen after acceptance. Retain the
                # attempt and forbid automatic resubmission under the same ID.
                raise

    def _prepare_action(self, b, account, future):
        c, dto, sdk = self._constant, self._dto, self.broker.sdk
        client = sdk.futopt if future else sdk.stock
        market = 'FutureNight' if b.session=='afterhours' else 'Future'
        if b.operation == 'condition_cancel':
            # Verify this account owns the GUID before requesting cancellation.
            params = dict(market_type=c('FutOptConditionMarketType',market)) if future else {}
            # Only a read so far: 422 tells the panel nothing was sent, so the
            # account is not locked behind a manual reconciliation.
            try:
                rows = native_json(unwrap(self.broker._account_read(lambda: client.get_condition_order_by_id(account,b.guid,**params)))) or []
            except ValueError as error:
                raise HTTPException(422,f'取消前查不到這張條件單，沒有送出取消：{error}') from error
            if not any(str(row.get('guid')) == b.guid for row in (rows if isinstance(rows,list) else [rows])):
                raise HTTPException(422,'此帳戶沒有回傳指定條件單號，沒有送出取消')
            return lambda: client.cancel_condition_orders(account,b.guid,**params)
        if b.operation == 'batch_place':
            orders = []
            for row in b.legs:
                self.broker.contract(dict(code=row.symbol,security_type='STK'))
                orders.append(dto('Order',buy_sell=c('BSAction',row.side),symbol=row.symbol,quantity=row.quantity,
                    market_type=c('MarketType','Common'),price_type=c('PriceType','Limit'),
                    time_in_force=c('TimeInForce',b.time_in_force),order_type=c('OrderType','Stock'),price=str(row.price),user_def='NativeUI'))
            return lambda: sdk.stock.batch_place_order(account,orders)
        if b.operation == 'dualleg_place':
            contracts = [self.broker.contract_info(dict(code=row.symbol,
                security_type='OPT' if re.fullmatch(r'[A-Z0-9]{3}\d+[A-X]\d',row.symbol) else 'FUT')) for row in b.legs]
            if any(row.get('target_code') or re.search(r'R[123]$',row['code']) or '!' in row['code'] for row in contracts):
                raise ValueError('複式委託須使用具體月份，不能使用連續月代碼')
            if contracts[0]['security_type'] != contracts[1]['security_type'] or contracts[0].get('root') != contracts[1].get('root'):
                raise ValueError('此複式單僅支援同商品兩腳；不可混用期貨與選擇權')
            if b.legs[0].symbol == b.legs[1].symbol:
                raise ValueError('複式兩腳不可為同一契約')
            leg_market = ('OptionNight' if b.session=='afterhours' else 'Option') if contracts[0]['security_type']=='OPT' else market
            order = dto('FutOptOrder',market_type=c('FutOptMarketType',leg_market),price_type=c('FutOptPriceType','Limit'),
                time_in_force=c('TimeInForce',b.time_in_force),order_type=c('FutOptOrderType',b.order_type),
                buy_sell=c('BSAction',b.legs[0].side),symbol=b.legs[0].symbol,
                buy_sell2=c('BSAction',b.legs[1].side),symbol2=b.legs[1].symbol,lot=b.quantity,price=str(b.price),user_def='NativeUI')
            return lambda: sdk.futopt.place_order(account,order)
        contract = self.broker.contract_info(dict(code=b.symbol,security_type='FUT' if future else 'STK'))
        if contract.get('target_code'):
            raise ValueError('券商委託須使用具體契約，不能使用連續月代碼')
        order_kind = c('FutOptConditionOrderType',b.order_type) if future else c('ConditionOrderType','Stock')
        market_price = b.price_type == 'Market'
        price_kind = c('FutOptConditionPriceType' if future else 'ConditionPriceType',
                       ('RangeMarket' if future else 'Market') if market_price else 'Limit')
        if b.operation == 'trail_create':
            if future and (b.session!='regular' or contract['security_type']!='FUT'):
                raise ValueError('移動鎖利僅支援期貨日盤')
            params = dict(symbol=b.symbol,price=str(b.price),direction=c('Direction',b.direction),
                buy_sell=c('BSAction',b.side),price_type=c('FutOptConditionPriceType' if future else 'ConditionPriceType','MatchedPrice'),diff=b.price_diff,
                time_in_force=c('TimeInForce',b.time_in_force),order_type=order_kind)
            params.update(dict(tick_num=b.trail_ticks,lot=b.quantity) if future else dict(percentage=b.trail_percentage,quantity=b.quantity))
            order = dto('FutOptTrailOrder' if future else 'TrailOrder',**params)
            return lambda: client.trail_profit(account,b.start.strftime('%Y%m%d'),b.end.strftime('%Y%m%d'),c('StopSign','Full'),order)
        order = dto('FutOptConditionOrder' if future else 'ConditionOrder',
            buy_sell=c('BSAction',b.side),symbol=b.symbol,
            market_type=c('FutOptConditionMarketType',market) if future else c('ConditionMarketType','Common'),
            price_type=price_kind,time_in_force=c('TimeInForce',b.time_in_force),order_type=order_kind,price=None if market_price else str(b.price),
            **({'lot':b.quantity} if future else {'quantity':b.quantity}))
        triggers = [dto('Condition',market_type=c('TradingType','Reference'),symbol=b.symbol,
            trigger=c('TriggerContent',row.trigger),trigger_value=str(row.value),comparison=c('Operator',row.comparison)) for row in b.triggers]
        child = None
        if b.operation == 'condition_tpsl':
            def exit_order(price):
                return dto('FutOptTPSLOrder' if future else 'TPSLOrder',target_price=str(price),price=str(price),
                    time_in_force=c('TimeInForce',b.time_in_force),price_type=price_kind,
                    order_type=c('FutOptConditionOrderType','Close') if future else order_kind) if price is not None else None
            child = dto('FutOptTPSLWrapper' if future else 'TPSLWrapper',stop_sign=c('StopSign','Full'),end_date=b.end.strftime('%Y%m%d'),
                        tp=exit_order(b.take_profit),sl=exit_order(b.stop_loss))
        return lambda: client.multi_condition(account,b.start.strftime('%Y%m%d'),b.end.strftime('%Y%m%d'),c('StopSign','Full'),triggers,order,child)

    def _index_socket(self):
        """Waits for the network, so callers must not hold the broker lock."""
        if 'stock' not in self.broker.connected_sockets:
            self._index_disconnected()
        socket = self.broker.market_socket('stock')
        with self.lock:
            if getattr(self,'_attached_index_socket',None) is not socket:
                self._attached_index_socket = socket
                socket.on('message',lambda raw,owner=socket:self._index_message(raw) if self._attached_index_socket is owner else None)
                socket.on('disconnect',lambda *_,owner=socket:self._index_disconnected() if self._attached_index_socket is owner else None)
                socket.on('error',lambda *_,owner=socket:self._index_disconnected() if self._attached_index_socket is owner else None)
        return socket

    def _index_disconnected(self):
        with self.lock:
            self.index_ids.clear()
            self.index_pending.clear()
            self.index_abandoned.clear()
            self.retiring_ids.clear()

    def subscribe_index(self, lease):
        q = NativeQuery(operation='index_quote',symbol=lease.symbol)
        baseline = self.query(q)  # Verify native INDEX identity and provide a fresh baseline.
        socket = self._index_socket()
        with self.broker.lock, self.lock:
            self.expire_indices()
            old = self.leases.get(lease.lease_id)
            if old and old['symbol'] != lease.symbol:
                self.unsubscribe_index(lease.lease_id)
            self.leases[lease.lease_id] = dict(symbol=lease.symbol,expires=time.monotonic()+90)
            codes = {row['symbol'] for row in self.leases.values()}
            if lease.symbol in self.index_abandoned:
                self.leases.pop(lease.lease_id,None)
                raise HTTPException(409,'前次指數訂閱仍在釋放，請稍後重試')
            if len(codes)>24 or len(self.broker.subscriptions)+len(codes)>280:
                self.leases.pop(lease.lease_id,None)
                raise ValueError('指數訂閱已達本機保留上限，請先停止其他訂閱')
            self.broker.extra_socket_requirements.add('stock')
            for symbol in codes:
                if symbol not in self.index_ids and symbol not in self.index_pending:
                    self.index_pending.add(symbol)
                    try:
                        socket.subscribe(dict(channel='indices',symbol=symbol))
                    except Exception:
                        self.index_pending.discard(symbol)
                        self.leases.pop(lease.lease_id,None)
                        raise
            return dict(subscribed=True,symbol=lease.symbol,lease_id=lease.lease_id,baseline=baseline['rows'][0] if baseline['rows'] else None)

    def unsubscribe_index(self, ident, expected_symbol=None):
        with self.broker.lock, self.lock:
            if expected_symbol and self.leases.get(ident,{}).get('symbol') not in {None,expected_symbol}:
                return dict(subscribed=True,ignored_stale_release=True)
            lease = self.leases.pop(ident,None)
            if not lease:
                return dict(subscribed=False)
            symbol = lease['symbol']
            if not self.leases:
                self.broker.extra_socket_requirements.discard('stock')
            if not any(row['symbol']==symbol for row in self.leases.values()):
                native_id = self.index_ids.pop(symbol,None)
                if native_id is not None and self.broker.sockets.get('stock'):
                    self.retiring_ids.add(native_id)
                    self._drain_retiring()
                elif symbol in self.index_pending:
                    self.index_pending.discard(symbol)
                    self.index_abandoned.add(symbol)
                self.last_indices.pop(symbol,None)
            return dict(subscribed=False)

    def expire_indices(self):
        for ident,row in list(self.leases.items()):
            if row['expires'] <= time.monotonic():
                self.unsubscribe_index(ident)
        self._drain_retiring()

    def _drain_retiring(self):
        with self.broker.lock,self.lock:
            socket=self.broker.sockets.get('stock')
            if not socket:
                return
            for ident in list(self.retiring_ids):
                try:
                    socket.unsubscribe(dict(id=ident))
                    self.retiring_ids.discard(ident)
                except Exception:
                    self.broker.emit('fubon_index_error',dict(message='指數釋放暫時失敗，服務稍後會重試'))

    def _index_message(self, raw):
        try:
            message = json.loads(raw) if isinstance(raw,(str,bytes)) else raw
            event, data = message.get('event'), message.get('data',{})
            records = data if isinstance(data,list) else [data]
            with self.broker.lock, self.lock:
                for row in records:
                    if not isinstance(row,dict):
                        continue
                    symbol = row.get('symbol')
                    if event=='subscribed' and row.get('channel')=='indices' and symbol in self.index_pending|self.index_abandoned:
                        self.index_pending.discard(symbol)
                        self.index_abandoned.discard(symbol)
                        if any(lease['symbol']==symbol for lease in self.leases.values()):
                            self.index_ids[symbol] = row['id']
                        elif self.broker.sockets.get('stock'):
                            self.retiring_ids.add(row['id'])
                            self._drain_retiring()
                    elif event in {'data','snapshot'} and message.get('channel')=='indices' and any(lease['symbol']==symbol for lease in self.leases.values()):
                        payload = native_json(row)
                        self.last_indices[symbol] = payload
                        self.broker.emit('fubon_index',payload)
        except Exception:
            self.broker.emit('fubon_index_error',dict(message='指數資料或訂閱回應格式不完整，請停止後重新訂閱'))
