"""Independent session QA: dated market fixtures, no SDK login or broker writes."""
from copy import deepcopy
from datetime import datetime, timedelta
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest

from fubon_bridge.broker import Broker
from fubon_bridge.config import Config
from fubon_bridge.mapping import TAIPEI, contract_from_ticker
from fubon_bridge.market_session import MarketSessions


def instant(value):
    return datetime.fromisoformat(value).replace(tzinfo=TAIPEI)


def ticker_row(code, opening, closing):
    return dict(symbol=code, name=code, referencePrice=25000,
                settlementDate='2026-12-16', openDatetime=opening + '+08:00',
                closeDatetime=closing + '+08:00')


INDEX = {
    'regular': ticker_row('TMFL6', '2026-11-17T08:45:00', '2026-11-17T13:45:00'),
    'afterhours': ticker_row('TMFL6', '2026-11-17T15:00:00', '2026-11-18T05:00:00'),
}
FX = {
    'regular': ticker_row('RHFL6', '2026-11-17T08:45:00', '2026-11-17T16:15:00'),
    'afterhours': ticker_row('RHFL6', '2026-11-17T17:25:00', '2026-11-18T05:00:00'),
}


class NotFound(Exception):
    status_code = 404


@pytest.fixture
def market(monkeypatch):
    clock = [instant('2026-11-17T13:00:00')]
    monkeypatch.setattr('fubon_bridge.broker.now', lambda: clock[0])
    rows = deepcopy({'TMFL6': INDEX, 'RHFL6': FX})
    def ticker(symbol, session='regular'):
        row = rows[symbol].get(session)
        if row is None:
            raise NotFound()
        return deepcopy(row)
    events = []
    socket = NS(connect=Mock(), disconnect=Mock(), subscribe=Mock(), on=Mock())
    source = Mock(side_effect=ticker)
    broker = Broker(Config(mode='paper', session='auto'), lambda *args: events.append(args))
    broker.sdk = NS(marketdata=NS(rest_client=NS(futopt=NS(intraday=NS(ticker=source))),
                                 websocket_client=NS(futopt=socket)))
    for code, sessions in rows.items():
        broker.catalog[code] = contract_from_ticker(sessions['regular'], 'FUT')
        broker.catalog_full.add(code)
    return NS(broker=broker, socket=socket, rows=rows, clock=clock, events=events, source=source)


def test_each_instrument_uses_its_own_opening_instead_of_a_global_clock(market):
    market.clock[0] = instant('2026-11-17T15:01:00')
    index = market.broker.market_contract(dict(code='TMFL6', security_type='FUT'))
    fx = market.broker.market_contract(dict(code='RHFL6', security_type='FUT'))
    assert market.broker.session_for(index) == 'afterhours'
    assert market.broker.session_for(fx) == 'regular'
    market.clock[0] = instant('2026-11-17T17:25:00')
    assert market.broker.session_for(market.broker.market_contract(fx)) == 'afterhours'


def test_known_opening_switches_even_before_thirty_second_cache_expires(market):
    market.clock[0] = instant('2026-11-17T14:59:59')
    key = dict(code='TMFL6', security_type='FUT')
    assert market.broker.market_contract(key)['market_session'] == 'regular'
    market.clock[0] = instant('2026-11-17T15:00:00')
    assert market.broker.market_contract(key)['market_session'] == 'afterhours'


def test_404_no_night_stays_regular_while_transport_failure_is_not_no_night(market):
    market.rows['RHFL6'] = {'regular': FX['regular']}
    market.clock[0] = instant('2026-11-17T21:00:00')
    assert market.broker.market_contract(dict(code='RHFL6', security_type='FUT'))['market_session'] == 'regular'
    ticker = Mock(side_effect=[deepcopy(INDEX['regular']), RuntimeError('offline')])
    resolver = MarketSessions(ticker, clock=lambda: market.clock[0])
    with pytest.raises(RuntimeError, match='offline'):
        resolver.resolve('TMFL6')


def test_holiday_retains_latest_dated_session_without_inventing_weekday_hours():
    rows = {
        'regular': ticker_row('TMFL6', '2026-11-13T08:45:00', '2026-11-13T13:45:00'),
        'afterhours': ticker_row('TMFL6', '2026-11-13T15:00:00', '2026-11-14T05:00:00'),
    }
    resolver = MarketSessions(lambda symbol, session='regular': deepcopy(rows[session]),
                              clock=lambda: instant('2026-11-16T10:00:00'))
    assert resolver.resolve('TMFL6')['market_session'] == 'afterhours'


def test_cross_session_replays_books_and_trades_and_rejects_old_market_frames(market):
    broker = market.broker
    key = dict(code='TMFL6', security_type='FUT')
    broker.subscribe(key, 'Tick')
    broker.subscribe(key, 'BidAsk')
    broker.paper.tick = Mock()
    market.socket.subscribe.reset_mock()
    market.clock[0] = instant('2026-11-17T15:00:00')
    broker.refresh_market_sessions()
    assert broker.session_error is None
    assert len(market.socket.subscribe.call_args_list) == 2
    assert all(c.args[0]['afterHours'] is True for c in market.socket.subscribe.call_args_list)
    broker._on_market('futopt', dict(event='data', channel='trades', data=dict(
        symbol='TMFL6', time=int(instant('2026-11-17T13:40:00').timestamp() * 1e6),
        trades=[dict(price=26000, size=1)])))
    broker.paper.tick.assert_not_called()
    assert 'TMFL6' not in broker.quotes
    broker._on_market('futopt', dict(event='data', channel='trades', data=dict(
        symbol='TMFL6', time=int(instant('2026-11-17T15:00:00').timestamp() * 1e6),
        trades=[dict(price=26001, size=1)])))
    assert broker.quotes['TMFL6']['close'] == 26001
    broker.paper.tick.assert_called_once()


def test_reconnect_failure_recovery_still_notifies_browser_of_changed_session(market):
    broker = market.broker
    broker.subscribe(dict(code='TMFL6', security_type='FUT'), 'Tick')
    market.socket.connect.side_effect = [RuntimeError('socket down'), None]
    market.clock[0] = instant('2026-11-17T15:00:00')
    broker.refresh_market_sessions()
    assert broker.session_error
    broker.refresh_market_sessions()
    assert broker.session_error is None
    changes = [data for event, data in market.events if event == 'fubon_session_changed']
    assert changes == [dict(codes=['TMFL6'])]


def test_manual_session_never_requires_auto_metadata(market):
    from dataclasses import replace
    market.broker.config = replace(market.broker.config, session='afterhours')
    market.source.side_effect = AssertionError('manual mode must not query both sessions')
    contract = market.broker.market_contract(dict(code='TMFL6', security_type='FUT'))
    assert market.broker.session_for(contract) == 'afterhours'
    market.broker.refresh_market_sessions()
    market.source.assert_not_called()


def test_auto_retains_case_insensitive_trimmed_contract_resolution(market):
    contract = market.broker.market_contract(dict(code=' tmfl6 ', security_type='FUT'))
    assert contract['code'] == 'TMFL6'
    assert all(c.kwargs['symbol'] == 'TMFL6' for c in market.source.call_args_list)


def test_cold_night_only_contract_does_not_require_a_successful_day_ticker(market):
    market.clock[0] = instant('2026-11-17T21:00:00')
    del market.broker.catalog['TMFL6']
    market.broker.catalog_full.remove('TMFL6')
    del market.rows['TMFL6']['regular']
    contract = market.broker.market_contract(dict(code='TMFL6', security_type='FUT'))
    assert contract['market_session'] == 'afterhours'


def test_paper_quote_session_and_order_expiry_follow_the_same_resolved_window(market):
    broker = market.broker
    market.clock[0] = instant('2026-11-17T15:00:00')
    broker.paper.clock = lambda: market.clock[0]
    quote = Mock(return_value=dict(lastPrice=25001,
        lastTrade=dict(price=25001, bid=25000, ask=25002, time=int(market.clock[0].timestamp() * 1e6))))
    broker.sdk.marketdata.rest_client.futopt.intraday.quote = quote
    account = broker.account_rows()[0]
    trade = broker.place(dict(code='TMFL6', security_type='FUT'),
        dict(action='Buy', price=24000, quantity=1, price_type='LMT', order_type='ROD', octype='New'), account)
    assert trade['status']['status'] == 'Submitted'
    assert trade['contract']['market_session'] == 'afterhours'
    assert trade['paper']['expiresAt'] == instant('2026-11-18T05:00:00').timestamp()
    quote.assert_called_once_with(symbol='TMFL6', session='afterhours')


@pytest.mark.parametrize('time,expected', [('2026-11-17T13:00:00', 'Future'), ('2026-11-17T15:00:00', 'FutureNight')])
def test_native_order_constructor_gets_the_auto_resolved_market_without_login(market, time, expected):
    pytest.importorskip('fubon_neo')
    from dataclasses import replace
    market.clock[0] = instant(time)
    broker = market.broker
    broker.config = replace(broker.config, mode='live', live_enabled=True)
    broker.accounts_raw[('F', 'OFFLINE', 'ACCOUNT')] = NS(name='offline QA')
    captures = []
    raw = NS(lot=1, after_lot=1, filled_lot=0, status=10, seq_no='seq', order_no='N1',
             date='2026/11/17', symbol='FITX', expiry_date='202612', buy_sell='Buy', price=25000, order_type='New')
    broker.sdk.futopt = NS(place_order=lambda account, order: (captures.append(order) or NS(is_success=True, data=raw)))
    broker.connected_sockets.add('futopt')
    broker.place(dict(code='TMFL6', security_type='FUT'),
        dict(action='Buy', price=25000, quantity=1, price_type='LMT', order_type='IOC', octype='New'), broker.account_rows()[0])
    assert len(captures) == 1
    assert str(captures[0].market_type).endswith(expected)


def bar(time):
    return dict(date=f'2026-12-11T{time}:00+08:00', open=1, high=2, low=1, close=2, volume=1)


def test_weekend_chart_includes_friday_day_between_two_nights(market):
    market.clock[0] = instant('2026-12-13T19:00:00')
    market.rows['TMFL6'] = {
        'regular': ticker_row('TMFL6', '2026-12-11T08:45:00', '2026-12-11T13:45:00'),
        'afterhours': ticker_row('TMFL6', '2026-12-11T15:00:00', '2026-12-12T05:00:00'),
    }
    client = market.broker.sdk.marketdata.rest_client.futopt
    client.historical = NS(candles=lambda session='regular', **kw: {
        'data': [bar('04:59')] if session == 'afterhours' else [bar('08:45'), bar('13:44')]})
    client.intraday.candles = lambda session='regular', **kw: {
        'data': [bar('15:00')] if session == 'afterhours' else [bar('13:44')]}

    result = market.broker.kbars(dict(code='TMFL6', security_type='FUT'), '2026-12-10', '2026-12-13',
                                 all_sessions=True)
    assert [s[11:16] for s in result['datetime']] == ['05:00', '08:46', '13:45', '15:01']


def test_chart_includes_today_and_prefers_only_valid_intraday_updates(market):
    market.clock[0] = instant('2026-12-11T12:00:00')
    client = market.broker.sdk.marketdata.rest_client.futopt

    def history(session='regular', **params):
        assert params['from'] == params['to'] == '2026-12-11'
        if session == 'afterhours':
            return {'data': [bar('04:59')]}
        return {'data': [bar('08:45'), bar('08:46')]}

    def intraday(session='regular', **params):
        if session == 'afterhours':
            raise NotFound()
        return {'data': [dict(bar('08:45'), close=None), dict(bar('08:46'), close=1, volume=9)]}

    client.historical = NS(candles=history)
    client.intraday.candles = intraday
    key = dict(code='TMFL6', security_type='FUT')
    result = market.broker.kbars(key, '2026-12-11', '2026-12-11', all_sessions=True)
    assert [s[11:16] for s in result['datetime']] == ['05:00', '08:46', '08:47']
    assert result['Close'] == [2, 2, 1]
    assert result['Volume'] == [1, 1, 9]


def test_chart_missing_session_is_independent_but_other_errors_propagate(market):
    client = market.broker.sdk.marketdata.rest_client.futopt
    key = dict(code='TMFL6', security_type='FUT')
    market.clock[0] = instant('2026-12-13T12:00:00')
    fetch = Mock(side_effect=[NotFound(), {'data': [bar('04:59')]}, {'data': []}, TimeoutError()])
    client.historical = NS(candles=fetch)
    result = market.broker.kbars(key, '2026-12-11', '2026-12-11', all_sessions=True)
    assert result['datetime'] == ['2026-12-11T05:00:00+08:00']
    with pytest.raises(TimeoutError):
        market.broker.kbars(key, '2026-12-11', '2026-12-11', all_sessions=True)


def test_strategy_kbars_keep_only_resolved_session(market):
    market.clock[0] = instant('2026-11-17T16:00:00')
    client = market.broker.sdk.marketdata.rest_client.futopt
    client.intraday.candles = Mock(return_value={'data': []})
    market.broker.kbars(dict(code='TMFL6', security_type='FUT'), '2026-11-17', '2026-11-17')
    client.intraday.candles.assert_called_once_with(symbol='TMFL6', timeframe='1', sort='asc', session='afterhours')


def test_chart_hour_uses_aligned_day_bars_and_native_night(market):
    # Paper TMF 1!, 2026-12-10. Raw labels mark the start. Native day
    # hours start at 08:45, so use aligned quarters to preserve the 09:00 close.
    day = [
        {"date":"2026-12-10T08:45:00.000+08:00","contractMonth":"202612","open":39690,"high":39754,"low":39327,"close":39419,"volume":24076},
        {"date": "2026-12-10T09:00:00.000+08:00", "contractMonth": "202612", "open": 39414, "high": 39553, "low": 39259, "close": 39271, "volume": 27589},
        {"date": "2026-12-10T09:15:00.000+08:00", "contractMonth": "202612", "open": 39278, "high": 39430, "low": 39226, "close": 39298, "volume": 18647},
    ]
    night = [{"date":"2026-12-09T15:00:00.000+08:00","contractMonth":"202612","open":38619,"high":38741,"low":38599,"close":38682,"volume":13879}]
    market.clock[0] = instant('2026-12-14T10:00:00')
    client = market.broker.sdk.marketdata.rest_client.futopt
    def candles(timeframe, session='regular', **kwargs):
        assert timeframe == ('60' if session == 'afterhours' else '15')
        return dict(timeframe=timeframe, data=night if session == 'afterhours' else day)
    client.historical = NS(candles=candles)
    client.intraday.candles = candles
    result = market.broker.kbars(dict(code='TMFL6', security_type='FUT'), '2026-12-10', '2026-12-14',
                                 all_sessions=True, timeframe=60)
    assert result['timeframe'] == 60
    assert [s[11:16] for s in result['datetime']] == ['16:00', '09:00', '10:00']
    assert result['Open'] == [38619, 39690, day[1]['open']]
    assert result['Close'] == [38682, 39419, day[2]['close']]
    assert result['Volume'] == [13879, 24076, day[1]['volume'] + day[2]['volume']]


@pytest.mark.parametrize('minutes', [3, 5, 15, 60])
def test_stock_native_history_and_intraday(market, minutes):
    market.clock[0] = instant('2026-12-14T10:00:00')
    broker = market.broker
    broker.market_contract = lambda key: key
    client = NS(historical=NS(), intraday=NS())
    broker.sdk.marketdata.rest_client.stock = client
    def candles(**kwargs):
        assert kwargs['timeframe'] == str(minutes)
        return {'timeframe': str(minutes), 'data': [bar('09:00')]}
    client.historical.candles = client.intraday.candles = candles
    result = broker.kbars(dict(code='2330', security_type='STK'), '2026-12-10', '2026-12-14',
                          all_sessions=True, timeframe=minutes)
    assert result['timeframe'] == minutes
    assert result['datetime'] == [(instant('2026-12-11T09:00:00') + timedelta(minutes=minutes)).isoformat()]
    assert result['Volume'] == [1]


def test_future_three_minutes_and_unsupported_intervals(market):
    client = market.broker.sdk.marketdata.rest_client.futopt
    client.historical = NS(candles=Mock(return_value={'data': [bar('08:45')]}))
    key = dict(code='TMFL6', security_type='FUT')
    result = market.broker.kbars(key, '2026-11-12', '2026-11-12', all_sessions=True, timeframe=3)
    assert all(c.kwargs['timeframe'] == '1' for c in client.historical.candles.call_args_list)
    assert result.get('timeframe', 1) == 1
    for value in (0, -1, 7, True, '60', 60.0, None):
        with pytest.raises(ValueError):
            market.broker.kbars(key, '2026-11-12', '2026-11-12', all_sessions=True, timeframe=value)


@pytest.mark.parametrize('invalid', [dict(timeframe='5', data=[bar('08:46')]), dict(data=[bar('08:45')])])
def test_misaligned_native_data_retries_both_overlapping_sources(market, invalid):
    market.clock[0] = instant('2026-12-11T12:00:00')
    client = market.broker.sdk.marketdata.rest_client.futopt

    def history(timeframe, session='regular', **params):
        if session == 'afterhours':
            return {'data': []}
        if timeframe == '5':
            return dict(timeframe='5', data=[dict(bar('08:45'), volume=50)])
        return dict(data=[bar('08:45'), bar('08:46')])

    def intraday(timeframe, session='regular', **params):
        if session == 'afterhours':
            return {'data': []}
        if timeframe == '5':
            return invalid
        return dict(data=[dict(bar('08:46'), volume=7)])

    client.historical = NS(candles=history)
    client.intraday.candles = intraday
    key = dict(code='TMFL6', security_type='FUT')
    result = market.broker.kbars(key, '2026-12-11', '2026-12-11', all_sessions=True, timeframe=5)
    assert result['datetime'] == ['2026-12-11T08:50:00+08:00']
    assert result['Volume'] == [8]


@pytest.mark.parametrize('status', [401, 429])
def test_native_candles_propagate_permission_and_rate_errors(market, status):
    error = RuntimeError()
    error.status_code = status
    fetch = Mock(side_effect=error)
    market.broker.sdk.marketdata.rest_client.futopt.historical = NS(candles=fetch)
    with pytest.raises(RuntimeError):
        market.broker.kbars(dict(code='TMFL6', security_type='FUT'), '2026-11-12', '2026-11-12',
                            all_sessions=True, timeframe=5)
    # Day and night are read at the same time, so both were already sent; neither is retried at 1m.
    assert [call.kwargs['timeframe'] for call in fetch.call_args_list] == ['5', '5']


def night_trades(market, prices, start=0):
    """Feed futures trades frames (shape from Fubon's trades channel docs) and return emitted ticks."""
    del market.events[:]
    for second, price in enumerate(prices, start):
        market.broker._on_market('futopt', dict(event='data', channel='trades', data=dict(
            symbol='TMFL6', type='FUTURE', exchange='TAIFEX',
            trades=[dict(price=price, size=1, bid=price - 1, ask=price)],
            total=dict(tradeVolume=12174 + second, totalBidMatch=8760, totalAskMatch=7907),
            time=int(instant(f'2026-11-17T15:00:{second:02}').timestamp() * 1e6), serial=159250 + second)))
    return [data for event, data in market.events if event == 'tick_fop']


@pytest.fixture
def night(market):
    market.rows['TMFL6']['afterhours']['referencePrice'] = 25100
    market.broker.paper.tick = Mock()
    market.broker.subscribe(dict(code='TMFL6', security_type='FUT'), 'Tick')
    market.clock[0] = instant('2026-11-17T15:00:00')
    market.broker.refresh_market_sessions()
    return market


def night_quote(market, **fields):
    market.broker.sdk.marketdata.rest_client.futopt.intraday.quote = Mock(return_value=dict(fields,
        lastTrade=dict(time=int(market.clock[0].timestamp() * 1e6))))
    market.broker.quote(dict(code='TMFL6', security_type='FUT'))


def test_every_night_trade_is_compared_with_the_night_reference_price(night):
    # The switch dropped the day quote and no snapshot has been fetched yet.
    assert 'TMFL6' not in night.broker.quotes
    ticks = night_trades(night, [25150, 25160, 25040, 25100])
    assert [float(t['price_chg']) for t in ticks] == [50, 60, -60, 0]
    assert [float(t['open']) for t in ticks] == [25150] * 4
    assert [float(t['high']) for t in ticks] == [25150, 25160, 25160, 25160]
    assert [float(t['low']) for t in ticks] == [25150, 25150, 25040, 25040]


def test_trades_extend_the_snapshot_range_instead_of_falling_back_to_it(night):
    night_quote(night, previousClose=25100, openPrice=25120, highPrice=25130, lowPrice=25110, lastPrice=25125)
    ticks = night_trades(night, [25200, 25150, 25050, 25120])
    assert [float(t['price_chg']) for t in ticks] == [100, 50, -50, 20]
    assert [float(t['open']) for t in ticks] == [25120] * 4
    assert [float(t['high']) for t in ticks] == [25200] * 4
    assert [float(t['low']) for t in ticks] == [25110, 25110, 25050, 25050]


def test_snapshot_without_trades_or_previous_close_uses_the_contract_reference(night):
    night_quote(night)
    ticks = night_trades(night, [25150, 25160])
    assert [float(t['price_chg']) for t in ticks] == [50, 60]
    assert [float(t['open']) for t in ticks] == [25150] * 2
    assert [float(t['low']) for t in ticks] == [25150] * 2


@pytest.mark.parametrize('cached', [False, True])
def test_no_reference_price_anywhere_never_reports_the_price_as_the_change(market, cached):
    del market.rows['TMFL6']['afterhours']['referencePrice']
    market.broker.paper.tick = Mock()
    market.broker.subscribe(dict(code='TMFL6', security_type='FUT'), 'Tick')
    market.clock[0] = instant('2026-11-17T15:00:00')
    market.broker.refresh_market_sessions()
    if cached:
        night_quote(market)
    ticks = night_trades(market, [25150, 25160, 25040])
    assert [float(t['price_chg']) for t in ticks] == [0, 0, 0]


@pytest.mark.parametrize('snapshot_first', [False, True])
def test_trades_batched_in_one_frame_share_the_running_range(night, snapshot_first):
    if snapshot_first:
        night_quote(night, previousClose=25100, openPrice=25150, highPrice=25150, lowPrice=25150)
    del night.events[:]
    night.broker._on_market('futopt', dict(event='data', channel='trades', data=dict(
        symbol='TMFL6', time=int(instant('2026-11-17T15:00:00').timestamp() * 1e6),
        trades=[dict(price=p, size=1) for p in (25150, 25200, 25050, 25120)])))
    ticks = [data for event, data in night.events if event == 'tick_fop']
    assert [float(t['open']) for t in ticks] == [25150] * 4
    assert [float(t['high']) for t in ticks] == [25150, 25200, 25200, 25200]
    assert [float(t['low']) for t in ticks] == [25150, 25150, 25050, 25050]


def test_day_snapshot_is_not_the_baseline_of_a_contract_first_subscribed_at_night(market):
    market.rows['TMFL6']['afterhours']['referencePrice'] = 25100
    market.broker.paper.tick = Mock()
    market.broker.sdk.marketdata.rest_client.futopt.intraday.quote = Mock(return_value=dict(
        previousClose=25000, openPrice=24900, highPrice=25300, lowPrice=24800,
        lastTrade=dict(price=25090, time=int(market.clock[0].timestamp() * 1e6))))
    market.broker.quote(dict(code='TMFL6', security_type='FUT'))
    market.clock[0] = instant('2026-11-17T15:00:00')
    market.broker.subscribe(dict(code='TMFL6', security_type='FUT'), 'Tick')
    ticks = night_trades(market, [25150, 25160])
    assert [float(t['price_chg']) for t in ticks] == [50, 60]
    assert [float(t['open']) for t in ticks] == [25150] * 2
    assert [float(t['high']) for t in ticks] == [25150, 25160]
    assert [float(t['low']) for t in ticks] == [25150] * 2


# The quote's previousClose is the baseline the day session was compared with.
# At night it must give way to the day session that has just ended.
def night_market(market, *, ticker_reference, regular=None, prime=True):
    market.rows['TMFL6']['regular']['referencePrice'] = 36000
    market.rows['TMFL6']['afterhours']['referencePrice'] = ticker_reference
    day = dict(date='2026-11-17', previousClose=36000, closePrice=36824,
               lastTrade=dict(price=36824, time=int(instant('2026-11-17T13:45:00').timestamp() * 1e6)))
    day.update(regular or {})
    night = dict(date='2026-11-18', previousClose=36000, change=914, changePercent=2.54,
                 openPrice=36884, highPrice=36920, lowPrice=36840, lastPrice=36914,
                 lastTrade=dict(time=int(instant('2026-11-17T15:00:00').timestamp() * 1e6)))
    market.broker.sdk.marketdata.rest_client.futopt.intraday.quote = Mock(
        side_effect=lambda symbol, session='regular': deepcopy(night if session == 'afterhours' else day))
    market.broker.paper.tick = Mock()
    market.broker.subscribe(dict(code='TMFL6', security_type='FUT'), 'Tick')
    market.clock[0] = instant('2026-11-17T15:00:00')
    market.broker.refresh_market_sessions()
    if prime:
        market.broker.prime_night_reference(dict(code='TMFL6', security_type='FUT'))
    return market


@pytest.mark.parametrize('ticker_reference,expected', [(36000, 36824), (36830, 36830)],
                         ids=['stale-ticker-uses-day-close', 'rolled-ticker-uses-settlement'])
def test_night_change_resets_after_the_day_session(market, ticker_reference, expected):
    night_market(market, ticker_reference=ticker_reference)
    key = dict(code='TMFL6', security_type='FUT')
    assert market.broker.market_contract(key)['reference'] == expected
    quote = market.broker.quote(key)
    assert quote['reference'] == expected
    assert quote['change_price'] == 36914 - expected
    assert quote['change_rate'] == pytest.approx((36914 - expected) / expected * 100)
    ticks = night_trades(market, [36914, 36800])
    assert [float(t['price_chg']) for t in ticks] == [36914 - expected, 36800 - expected]


def test_night_baseline_ignores_a_day_quote_from_another_date(market):
    night_market(market, ticker_reference=36000, regular=dict(date='2026-11-16'))
    quote = market.broker.quote(dict(code='TMFL6', security_type='FUT'))
    assert (quote['reference'], quote['change_price']) == (36000, 914)


def test_day_session_keeps_the_previous_close(market):
    market.broker.sdk.marketdata.rest_client.futopt.intraday.quote = Mock(return_value=dict(
        previousClose=36000, change=824, lastPrice=36824,
        lastTrade=dict(time=int(market.clock[0].timestamp() * 1e6))))
    quote = market.broker.quote(dict(code='TMFL6', security_type='FUT'))
    assert (quote['reference'], quote['change_price']) == (36000, 824)


def test_stale_night_ticker_is_recognised_when_the_day_quote_rolled_first(market):
    night_market(market, ticker_reference=36000, regular=dict(previousClose=36830))
    assert market.broker.quote(dict(code='TMFL6', security_type='FUT'))['reference'] == 36824


def test_contract_resolution_used_by_orders_never_reads_the_day_quote(market):
    night_market(market, ticker_reference=36000, prime=False)
    quote = market.broker.sdk.marketdata.rest_client.futopt.intraday.quote
    quote.reset_mock()
    market.broker.market_contract(dict(code='TMFL6', security_type='FUT'))
    market.broker.refresh_market_sessions(wait=False)
    quote.assert_not_called()


def test_night_baseline_is_fetched_without_holding_the_broker_lock(market):
    night_market(market, ticker_reference=36000, prime=False)
    quote = market.broker.sdk.marketdata.rest_client.futopt.intraday.quote
    respond, held = quote.side_effect, []
    def observed(**kwargs):
        held.append(market.broker.lock._is_owned())
        return respond(**kwargs)
    quote.side_effect = observed
    market.broker.prime_night_reference(dict(code='TMFL6', security_type='FUT'))
    assert held == [False]


def test_listing_reload_does_not_drop_the_night_baseline(market):
    night_market(market, ticker_reference=36000)
    market.broker.catalog['TMFL6'] = contract_from_ticker(market.rows['TMFL6']['regular'], 'FUT')
    # A listing row has no session identity: frames wait for the next resolution.
    assert night_trades(market, [36914]) == []
    market.broker.market_contract(dict(code='TMFL6', security_type='FUT'))
    ticks = night_trades(market, [36914])
    assert [float(t['price_chg']) for t in ticks] == [90]


@pytest.mark.parametrize('ticker_reference,stale', [(36000, True), (36830, False)])
def test_price_limits_are_flagged_while_the_night_ticker_is_stale(market, ticker_reference, stale):
    night_market(market, ticker_reference=ticker_reference)
    contract = market.broker.market_contract(dict(code='TMFL6', security_type='FUT'))
    assert contract.get('limits_stale', False) is stale


def test_chart_session_aligned_hours_use_native_bars(market):
    # Native hours start at 08:45 / 15:00; session_aligned keeps them as-is.
    day = [{"date": f"2026-12-10T{h}:45:00.000+08:00", "open": 1, "high": 2, "low": 0, "close": 1, "volume": 10}
           for h in ('08', '09', '10', '11', '12')]
    night = [{"date": "2026-12-09T15:00:00.000+08:00", "open": 3, "high": 4, "low": 2, "close": 3, "volume": 5},
             {"date": "2026-12-10T04:00:00.000+08:00", "open": 3, "high": 4, "low": 2, "close": 3, "volume": 5}]
    market.clock[0] = instant('2026-12-14T10:00:00')
    client = market.broker.sdk.marketdata.rest_client.futopt
    def candles(timeframe, session='regular', **kwargs):
        assert timeframe == '60'
        return dict(timeframe=timeframe, data=night if session == 'afterhours' else day)
    client.historical = NS(candles=candles)
    client.intraday.candles = candles
    result = market.broker.kbars(dict(code='TMFL6', security_type='FUT'), '2026-12-10', '2026-12-14',
                                 all_sessions=True, timeframe=60, session_aligned=True)
    assert result['timeframe'] == 60
    assert [s[11:16] for s in result['datetime']] == ['16:00', '05:00', '09:45', '10:45', '11:45', '12:45', '13:45']
    assert result['Volume'] == [5, 5, 10, 10, 10, 10, 10]


def test_chart_session_aligned_falls_back_to_minutes_and_regroups(market):
    # A minute fallback still lands in the session-aligned 30m buckets, with
    # the 13:45 closing print in the last bar.
    def minute(t):
        return {"date": f"2026-12-10T{t}:00.000+08:00", "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1}
    market.clock[0] = instant('2026-12-14T10:00:00')
    client = market.broker.sdk.marketdata.rest_client.futopt
    def candles(timeframe, session='regular', **kwargs):
        if session == 'afterhours':
            return {'data': []}
        if timeframe == '30':
            return dict(timeframe='30', data=[minute('09:00')])  # off the 08:45 grid
        return dict(data=[minute('08:45'), minute('09:14'), minute('09:15'), minute('13:44'), minute('13:45')])
    client.historical = NS(candles=candles)
    client.intraday.candles = candles
    result = market.broker.kbars(dict(code='TMFL6', security_type='FUT'), '2026-12-10', '2026-12-14',
                                 all_sessions=True, timeframe=30, session_aligned=True)
    assert [s[11:16] for s in result['datetime']] == ['09:15', '09:45', '13:45']
    assert result['Volume'] == [2, 1, 2]


@pytest.mark.parametrize('minutes', [1, 5, 10, 15, 30, 60])
def test_night_closing_print_sits_on_the_night_grid(minutes):
    # The night session's last print is stamped 05:00, the minute the session ends.
    close = instant('2026-12-10T05:00:00')
    assert Broker._session_offset(close) % minutes == 0
    assert Broker._session_label(close, minutes) == close
    # One minute later is not a night bar, and the day still opens at 08:45.
    assert Broker._session_offset(instant('2026-12-10T05:01:00')) < 0
    assert Broker._session_offset(instant('2026-12-10T08:45:00')) == 0
    assert Broker._session_label(instant('2026-12-10T08:45:00'), minutes) == instant('2026-12-10T08:45:00') + timedelta(minutes=minutes)


def test_off_grid_reason_names_the_bar_or_the_timeframe():
    def bars(timeframe, time):
        return dict(timeframe=timeframe, data=[bar('09:00'), bar(time)])
    minute = lambda at: at.minute
    assert Broker._off_grid(bars('60', '09:15'), 60, minute)
    assert Broker._off_grid_reason(bars('60', '09:15'), 60, minute) == 'bar at 2026-12-11T09:15:00+08:00'
    assert Broker._off_grid(bars('1', '10:00'), 60, minute)
    assert Broker._off_grid_reason(bars('1', '10:00'), 60, minute) == "answered at timeframe '1'"


def native_row(at, price, volume):
    return {"date": at.isoformat(timespec='milliseconds'), "open": price, "high": price, "low": price,
            "close": price, "volume": volume}


@pytest.mark.parametrize('minutes', [5, 10, 15, 30, 60])
def test_chart_session_aligned_night_closing_print_keeps_native_bars(market, minutes):
    # The 05:00 closing print comes back as a bar of its own. Counted as a day bar it
    # became the open of the day's first bar at every width, and at 10, 30 and 60 it is
    # off the 08:45 grid as well: the whole night was read again at one minute.
    close, day_open = instant('2026-12-10T05:00:00'), instant('2026-12-10T08:45:00')
    night = [native_row(close - timedelta(minutes=minutes), 100, 5), native_row(close, 101, 1)]
    day = [native_row(day_open, 200, 7)]
    market.clock[0] = instant('2026-12-14T10:00:00')
    client = market.broker.sdk.marketdata.rest_client.futopt
    asked = set()
    def candles(timeframe, session='regular', **kwargs):
        asked.add(timeframe)
        return dict(timeframe=timeframe, data=night if session == 'afterhours' else day)
    client.historical = NS(candles=candles)
    client.intraday.candles = candles
    result = market.broker.kbars(dict(code='TMFL6', security_type='FUT'), '2026-12-10', '2026-12-14',
                                 all_sessions=True, timeframe=minutes, session_aligned=True)
    assert asked == {str(minutes)}
    assert result['datetime'] == [close.isoformat(), (day_open + timedelta(minutes=minutes)).isoformat()]
    assert result['Open'] == [100, 200]
    assert result['Close'] == [101, 200]
    assert result['Volume'] == [6, 7]


def test_chart_session_aligned_minute_fallback_keeps_the_night_close_in_its_last_bar(market, caplog):
    # A night that does fall back to minutes still ends with the 05:00 print in
    # its own last bar, and the server log says which answer forced the fallback.
    def minute(t):
        return {"date": f"2026-12-10T{t}:00.000+08:00", "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1}
    market.clock[0] = instant('2026-12-14T10:00:00')
    client = market.broker.sdk.marketdata.rest_client.futopt
    def candles(timeframe, session='regular', **kwargs):
        if session != 'afterhours':
            return dict(timeframe=timeframe, data=[dict(minute('08:45'), open=9)])
        if timeframe == '30':
            return dict(timeframe='30', data=[minute('04:10')])  # off the 15:00 grid
        return dict(data=[minute('04:29'), minute('04:30'), minute('04:59'), minute('05:00')])
    client.historical = NS(candles=candles)
    client.intraday.candles = candles
    with caplog.at_level('INFO', logger='uvicorn.error'):
        result = market.broker.kbars(dict(code='TMFL6', security_type='FUT'), '2026-12-10', '2026-12-14',
                                     all_sessions=True, timeframe=30, session_aligned=True)
    assert [s[11:16] for s in result['datetime']] == ['04:30', '05:00', '09:15']
    assert result['Volume'] == [1, 3, 1]
    assert result['Open'] == [1, 1, 9]
    fallback = [record.getMessage() for record in caplog.records if '1m' in record.getMessage() and 'grid' in record.getMessage()]
    assert len(fallback) == 1
    assert 'afterhours' in fallback[0] and '30m' in fallback[0] and '2026-12-10T04:10' in fallback[0]


@pytest.mark.parametrize('near_symbol,expected', [('TMFL6', '1!'), ('TMFA7', '202612')])
def test_chart_near_month_history_reads_the_continuous_contract(market, near_symbol, expected):
    # The near month's chart history comes from Fubon's continuous month (1!),
    # so it extends before the contract listed. Other months keep their own.
    market.rows['TMF1!'] = {s: dict(row, symbol=near_symbol) for s, row in INDEX.items()}
    market.clock[0] = instant('2026-12-14T10:00:00')
    client = market.broker.sdk.marketdata.rest_client.futopt
    months = []
    def candles(timeframe, session='regular', **kwargs):
        if 'contractMonth' in kwargs:
            months.append(kwargs['contractMonth'])
        return {'data': [{"date": "2026-12-10T08:45:00.000+08:00", "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1}]}
    client.historical = NS(candles=candles)
    client.intraday.candles = candles
    result = market.broker.kbars(dict(code='TMFL6', security_type='FUT'), '2026-12-10', '2026-12-14',
                                 all_sessions=True, near_month_history=True)
    assert set(months) == {expected}
    assert result.get('near_month_continuous', False) is (expected == '1!')


def test_chart_near_month_history_is_opt_in(market):
    market.rows['TMF1!'] = deepcopy(INDEX)
    market.clock[0] = instant('2026-12-14T10:00:00')
    client = market.broker.sdk.marketdata.rest_client.futopt
    months = []
    def candles(timeframe, session='regular', **kwargs):
        months.append(kwargs.get('contractMonth'))
        return {'data': []}
    client.historical = NS(candles=candles)
    client.intraday.candles = candles
    market.broker.kbars(dict(code='TMFL6', security_type='FUT'), '2026-12-10', '2026-12-14', all_sessions=True)
    assert '1!' not in months


def night_gap_market(market, published=False, quiet=False, tonight_empty=False):
    """Tuesday 12/15: Fubon's history holds today's trading date only once `published`."""
    client = market.broker.sdk.marketdata.rest_client.futopt
    at = lambda day, time, close=2: dict(date=f'2026-12-{day}T{time}:00+08:00', open=1, high=close, low=1,
                                         close=close, volume=1)
    monday_day = [at(14, '08:45'), at(14, '13:44')]
    monday_night = [] if quiet else [at(14, '15:00', 7), at(15, '04:59', 8)]
    tuesday_day = [at(15, '08:45'), at(15, '13:44')]
    tonight = [] if tonight_empty else [at(15, '15:00', 9)]

    def history(session='regular', **params):
        if session == 'afterhours':
            return {'data': monday_night if published else []}
        return {'data': monday_day + (tuesday_day if published else [])}

    def intraday(session='regular', **params):
        evening = market.clock[0].hour >= 15
        if session == 'afterhours':
            return {'data': tonight if evening else monday_night}
        return {'data': tuesday_day}

    client.historical = NS(candles=history)
    client.intraday.candles = intraday
    return lambda **kw: market.broker.kbars(dict(code='TMFL6', security_type='FUT'), '2026-12-14', '2026-12-15',
                                            all_sessions=True, **kw)


MONDAY_NIGHT = ['12-14T15:01', '12-15T05:00']


def test_night_before_today_survives_until_history_publishes_it(market):
    """After 15:00 the intraday night feed is tonight's; last night is not in the history yet."""
    load = night_gap_market(market)
    market.clock[0] = instant('2026-12-15T13:50:00')
    before = load()
    assert [s[5:16] for s in before['datetime'][2:4]] == MONDAY_NIGHT and 'pending_night' not in before

    market.clock[0] = instant('2026-12-15T15:10:00')
    evening = load()
    assert [s[5:16] for s in evening['datetime']] == ['12-14T08:46', '12-14T13:45', *MONDAY_NIGHT,
                                                     '12-15T08:46', '12-15T13:45', '12-15T15:01']
    assert evening['Close'][2:4] == [7, 8] and 'pending_night' not in evening
    # A later call still has it: tonight's session did not replace the kept one.
    assert load()['datetime'] == evening['datetime']
    # Kept one-minute rows also build a wider bar.
    wide = load(timeframe=5)
    assert [s[5:16] for s in wide['datetime'][2:4]] == ['12-14T15:05', '12-15T05:00'] and 'pending_night' not in wide


def test_missing_night_is_reported_when_nothing_was_kept(market):
    load = night_gap_market(market)
    market.clock[0] = instant('2026-12-15T15:10:00')
    result = load()
    assert [s[5:16] for s in result['datetime']] == ['12-14T08:46', '12-14T13:45', '12-15T08:46', '12-15T13:45',
                                                    '12-15T15:01']
    assert result['pending_night'] is True


def test_night_kept_before_its_close_is_filled_but_still_pending(market):
    load = night_gap_market(market)
    market.clock[0] = instant('2026-12-15T02:00:00')
    load()
    market.clock[0] = instant('2026-12-15T15:10:00')
    result = load()
    assert [s[5:16] for s in result['datetime'][2:4]] == MONDAY_NIGHT and result['pending_night'] is True


def test_published_night_needs_nothing_kept(market):
    load = night_gap_market(market, published=True)
    market.clock[0] = instant('2026-12-15T19:00:00')
    result = load()
    assert [s[5:16] for s in result['datetime'][2:4]] == MONDAY_NIGHT and 'pending_night' not in result


def test_night_is_put_back_before_tonight_has_its_first_bar(market):
    load = night_gap_market(market, tonight_empty=True)
    market.clock[0] = instant('2026-12-15T13:50:00')
    load()
    market.clock[0] = instant('2026-12-15T15:00:20')
    result = load()
    assert [s[5:16] for s in result['datetime'][2:4]] == MONDAY_NIGHT and 'pending_night' not in result


def test_night_without_trades_is_not_awaited(market):
    """Seen between the sessions with no night: nothing will be published for it."""
    load = night_gap_market(market, quiet=True)
    market.clock[0] = instant('2026-12-15T10:00:00')
    assert 'pending_night' not in load()
    market.clock[0] = instant('2026-12-15T15:10:00')
    assert 'pending_night' not in load()
    # The next morning the same shape is ordinary history, whatever was kept.
    market.clock[0] = instant('2026-12-16T10:00:00')
    market.broker.night_rows.clear()
    assert 'pending_night' not in load()
