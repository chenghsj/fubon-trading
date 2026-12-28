import logging

from fastapi.testclient import TestClient

from fubon_bridge.app import create_app
from fubon_bridge.config import Config
from fubon_bridge.passkeys import PasskeyStore


def started(tmp_path):
    app = create_app(Config(mode="demo"), passkey_store=PasskeyStore(tmp_path / "passkeys.db"))
    return app, {"Authorization": "Bearer " + app.state.session.issue()}


def lines(caplog):
    return [record.getMessage() for record in caplog.records if record.name == "uvicorn.error"]


def test_each_account_request_leaves_one_line_without_its_query_or_body(tmp_path, caplog):
    app, auth = started(tmp_path)
    caplog.set_level(logging.INFO, logger="uvicorn.error")
    with TestClient(app) as client:
        app.state.broker.connect()
        caplog.clear()
        assert client.get("/api/v1/auth/accounts?person_id=A123456789", headers=auth).status_code == 200
        body = {"account_type": "F", "broker_id": "LOCAL", "account_id": "DEMO-F"}
        answer = client.post("/api/v1/portfolio/position_unit", json=body, headers=auth)
    logged = [line for line in lines(caplog) if line.startswith("request ")]
    assert len(logged) == 2
    assert logged[0].startswith("request GET /api/v1/auth/accounts: 200, ")
    assert logged[1].startswith(f"request POST /api/v1/portfolio/position_unit: {answer.status_code}, ")
    assert all(line.endswith(" ms") for line in logged)
    assert not any(secret in line for line in logged for secret in ("A123456789", "DEMO-F", "person_id"))


def test_polls_and_refused_requests_are_not_logged(tmp_path, caplog):
    app, auth = started(tmp_path)
    caplog.set_level(logging.INFO, logger="uvicorn.error")
    with TestClient(app) as client:
        app.state.broker.connect()
        caplog.clear()
        assert client.get("/api/v1/info", headers=auth).status_code == 200
        assert client.get("/api/v1/health", headers=auth).status_code == 200
        assert client.get("/api/v1/auth/accounts").status_code == 401
    assert not [line for line in lines(caplog) if line.startswith("request ")]


def test_a_request_that_fails_is_still_logged(tmp_path, caplog):
    app, auth = started(tmp_path)
    caplog.set_level(logging.INFO, logger="uvicorn.error")
    with TestClient(app, raise_server_exceptions=False) as client:
        app.state.broker.connect()
        app.state.broker.account_rows = lambda: 1 / 0
        caplog.clear()
        assert client.get("/api/v1/auth/accounts", headers=auth).status_code >= 500
    assert [line for line in lines(caplog) if line.startswith("request GET /api/v1/auth/accounts: failed, ")]


def test_a_path_with_a_line_break_cannot_forge_a_line(tmp_path, caplog):
    app, auth = started(tmp_path)
    caplog.set_level(logging.INFO, logger="uvicorn.error")
    with TestClient(app) as client:
        app.state.broker.connect()
        caplog.clear()
        client.get("/api/v1/order/x%0Arequest%20GET%20/api/v1/order/trades:%20200,%201%20ms", headers=auth)
    assert not [line for line in lines(caplog) if "request " in line]
