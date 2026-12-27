from http import HTTPStatus
from unittest.mock import Mock
import json
import threading
import urllib.error
import urllib.request

import pytest

import server
from dlsite_tool.db import Store
from dlsite_tool.models import Work


def test_exclusions_survive_rescan_and_filter_each_queue(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DB_PATH", tmp_path / "test.sqlite3")
    old, new = "RJ123456", "RJ012345678"
    for rj in (old, new):
        (tmp_path / rj).mkdir()
    with Store(server.DB_PATH) as store:
        store.upsert_scanned([Work(old, local_paths=["old path"])])
        store.update_metadata(Work(old, official_title="Original", fetch_status="失败", failure_reason="404"))
        store.set_update_exclusions({old}, True)

    reporter = Mock()
    reporter.is_cancelled.return_value = False
    queued = []

    def capture(reporter, works, proxy):
        queued.append({work.rj for work in works})

    monkeypatch.setattr(server, "_fetch_works", capture)
    monkeypatch.setattr(server, "_fetch_metrics_works", capture)
    server._run_scan_job(reporter, (str(tmp_path),), True, "")
    server._run_fetch_missing_job(reporter, "")
    for force in (True, False):
        server._run_metrics_refresh_job(reporter, "", force)
    assert queued == [{new}] * 4

    with Store(server.DB_PATH) as store:
        assert store.update_exclusions() == {old}
        work = store.get_work(old)
        assert work.official_title == "Original" and work.failure_reason == "404"
        assert work.fetch_status == "失败" and len(work.local_paths) == 2
        store.set_update_exclusions({old}, False)
    server._run_fetch_missing_job(reporter, "")
    assert queued[-1] == {old, new}


def test_exclusion_api_is_session_bound_and_atomic(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DB_PATH", tmp_path / "test.sqlite3")
    rj = "RJ123456"
    with Store(server.DB_PATH) as store:
        store.upsert_scanned([Work(rj)])
    http = server.ThreadingHTTPServer(("127.0.0.1", 0), server.AppHandler)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{http.server_port}"
    token = server.SESSIONS.issue()

    def post(ids, off=True, session=token, origin=base):
        request = urllib.request.Request(
            base + "/api/update-exclusions",
            json.dumps({"rjs": ids, "excluded": off}).encode(),
            {"Origin": origin, "X-Local-Session": session, "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=3) as response:
            return json.load(response)["excluded"]

    try:
        for kwargs in [{"session": ""}, {"origin": "https://invalid.example"}]:
            with pytest.raises(urllib.error.HTTPError) as error:
                post([rj], **kwargs)
            assert error.value.code == HTTPStatus.FORBIDDEN
        for ids, off in [([], True), ([rj], "false"), ([rj, "RJ999999"], True), (["RJ12"], True)]:
            with pytest.raises(urllib.error.HTTPError) as error:
                post(ids, off)
            assert error.value.code == HTTPStatus.BAD_REQUEST
        with Store(server.DB_PATH) as store:
            assert not store.update_exclusions()
        assert post([rj.lower(), rj]) == [rj]
        assert post([rj]) == [rj]
        assert post([rj], False) == []
    finally:
        http.shutdown()
        http.server_close()
