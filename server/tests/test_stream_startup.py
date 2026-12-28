"""The event stream while a market feed makes its first connection.

A page subscribes futures and stock quotes together at start. Each feed is its
own websocket and takes a moment to open; the subscription is registered before
that. The stream must stay open through it: a page whose stream closes reads
every account again.
"""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from fubon_bridge.app import create_app
from fubon_bridge.broker import Attempt, Link
from fubon_bridge.config import Config
from fubon_bridge.passkeys import PasskeyStore

FUTURES = dict(contract=dict(code='TXFK6'), channel='trades', kind='futopt')
STOCK = dict(contract=dict(code='2330'), channel='trades', kind='stock')


def play(tmp_path, scenario):
    async def run():
        app = create_app(Config(mode='paper'), passkey_store=PasskeyStore(tmp_path / 'passkeys.sqlite3'))
        token = app.state.session.issue()
        request = SimpleNamespace(headers={'authorization': 'Bearer ' + token}, is_disconnected=AsyncMock(return_value=False))
        endpoint = next(route.endpoint for route in app.routes if getattr(route, 'path', '') == '/api/v1/stream/data')
        async with app.router.lifespan_context(app):
            events = (await endpoint(request)).body_iterator
            assert 'retry:' in await anext(events)
            await scenario(app.state.broker, events)
            await events.aclose()
    asyncio.run(run())


async def waiting(events):
    """The stream as it is between events: waiting for the next one."""
    pending = asyncio.create_task(anext(events))
    await asyncio.sleep(0)
    return pending


async def after(broker, pending, name='tick'):
    broker.emit(name, {'n': 1})
    return await asyncio.wait_for(pending, timeout=1)


def first_connection(broker, kind):
    link = broker.links.setdefault(kind, Link())
    link.attempt = Attempt()
    return link


def subscribed(broker, *connected):
    broker.subscriptions.update({('TXFK6', 'Tick'): FUTURES, ('2330', 'Tick'): STOCK})
    broker.connected_sockets.update(connected)


async def closes(broker, events):
    assert 'fubon_connection_status' in await anext(events)
    with pytest.raises(StopAsyncIteration):
        await anext(events)


def test_stream_stays_open_while_a_feed_makes_its_first_connection(tmp_path):
    async def scenario(broker, events):
        pending = await waiting(events)
        subscribed(broker, 'futopt')
        link = first_connection(broker, 'stock')
        assert 'event: tick' in await after(broker, pending)
        # the stock feed is still opening: the stream goes on
        assert 'event: tick' in await after(broker, await waiting(events))
        broker.connected_sockets.add('stock')
        link.opened, link.attempt = True, None
        assert 'event: tick' in await after(broker, await waiting(events))
    play(tmp_path, scenario)


def test_stream_closes_when_a_feed_it_had_is_lost(tmp_path):
    async def scenario(broker, events):
        pending = await waiting(events)
        subscribed(broker, 'futopt', 'stock')
        broker.links.setdefault('stock', Link()).opened = True
        assert 'event: tick' in await after(broker, pending)
        pending = await waiting(events)
        broker.connected_sockets.discard('stock')
        first_connection(broker, 'stock')  # reconnecting already: still a loss for the page
        assert 'event: tick' in await after(broker, pending)
        await closes(broker, events)
    play(tmp_path, scenario)


def test_stream_closes_when_the_first_connection_failed(tmp_path):
    async def scenario(broker, events):
        pending = await waiting(events)
        subscribed(broker, 'futopt')
        link = first_connection(broker, 'stock')
        assert 'event: tick' in await after(broker, pending)
        pending = await waiting(events)
        link.attempt = None  # gave up; the next try waits for its retry time
        assert 'event: tick' in await after(broker, pending)
        await closes(broker, events)
    play(tmp_path, scenario)


def test_a_stream_opened_onto_a_missing_feed_is_told_and_closed(tmp_path):
    async def scenario(broker, events):
        subscribed(broker, 'futopt')
        await closes(broker, events)
    play(tmp_path, scenario)


def test_a_real_first_connection_marks_the_feed_opened_for_good():
    from test_market_reconnect import KEY, SDKSocket
    from fubon_bridge.broker import Broker
    from fubon_bridge.mapping import contract_from_ticker
    broker = Broker(Config(mode='paper', session='regular'))
    socket = SDKSocket()
    broker.sdk = SimpleNamespace(marketdata=SimpleNamespace(websocket_client=SimpleNamespace(futopt=socket, stock=socket)))
    broker.catalog['TXFK6'] = contract_from_ticker(dict(symbol='TXFK6'), 'FUT')
    broker.catalog_full.add('TXFK6')
    broker.connect_timeout = 0.5
    assert not broker.market_opening('futopt')
    broker.subscribe(KEY, 'Tick')
    assert broker.links['futopt'].opened and not broker.market_opening('futopt')
    socket.up = False
    socket.emit('disconnect')
    broker._start_connect('futopt')
    # reconnecting after a loss is not a first connection
    assert broker.market_connecting('futopt') and not broker.market_opening('futopt')
    socket.auth_status = 3
