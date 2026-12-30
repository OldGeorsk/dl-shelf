from __future__ import annotations

import io
import json
import threading
import time
from contextlib import closing
from http.client import HTTPConnection

from PIL import Image

import server
from dlsite_tool import covers
from dlsite_tool.db import Store
from dlsite_tool.models import STATUS_SUCCESS, Work
from dlsite_tool.stats import build_random_pool


def _sample_works(tmp_path) -> list[Work]:
    dir_a = tmp_path / "RJ00000001"
    dir_b = tmp_path / "RJ00000002"
    dir_c = tmp_path / "RJ00000003"
    dir_a.mkdir()
    dir_b.mkdir()
    dir_c.mkdir()
    return [
        Work(
            rj="RJ00000001",
            official_title="Title One",
            circle="Circle Alpha",
            voice_actors="VA One / VA Two",
            tags="ASMR EarCleaning",
            rating_average=4.9,
            rating_count=120,
            sales_count=500,
            fetch_status=STATUS_SUCCESS,
            local_paths=[str(dir_a)],
        ),
        Work(
            rj="RJ00000002",
            official_title="Title Two",
            circle="Circle Beta",
            voice_actors="VA Two",
            tags="Whisper",
            rating_average=4.6,
            rating_count=45,
            sales_count=200,
            fetch_status=STATUS_SUCCESS,
            local_paths=[str(dir_b)],
        ),
        Work(
            rj="RJ00000003",
            official_title="Title Three",
            circle="Circle Alpha",
            voice_actors="VA Three",
            tags="ASMR",
            rating_average=None,
            fetch_status=STATUS_SUCCESS,
            local_paths=[str(dir_c)],
        ),
        Work(
            rj="RJ00000004",
            official_title="No Local Path",
            circle="Circle Alpha",
            voice_actors="VA One",
            tags="ASMR",
            rating_average=5.0,
            fetch_status=STATUS_SUCCESS,
            local_paths=[],
        ),
    ]


def test_build_random_pool_filters_and_facets(tmp_path) -> None:
    works = _sample_works(tmp_path)
    pool = build_random_pool(
        works,
        listened_rjs={"RJ00000001"},
        cached_thumb_rjs={"RJ00000002"},
    )
    assert pool["total_eligible"] == 3
    assert pool["matched_works"] == 3
    assert [w["rj"] for w in pool["works"]] == ["RJ00000001", "RJ00000002", "RJ00000003"]
    assert pool["works"][0]["listened"] is True
    assert pool["works"][0]["has_cached_thumb"] is False
    assert pool["works"][1]["listened"] is False
    assert pool["works"][1]["has_cached_thumb"] is True
    assert pool["facets"]["tags"][0] == {"name": "ASMR", "count": 2}
    assert pool["facets"]["circles"][0] == {"name": "Circle Alpha", "count": 2}

    unheard = build_random_pool(works, listened_rjs={"RJ00000001"}, unheard_only=True)
    assert [w["rj"] for w in unheard["works"]] == ["RJ00000002", "RJ00000003"]

    by_tag = build_random_pool(works, tag="Whisper")
    assert [w["rj"] for w in by_tag["works"]] == ["RJ00000002"]

    by_va = build_random_pool(works, voice_actor="VA Two")
    assert [w["rj"] for w in by_va["works"]] == ["RJ00000001", "RJ00000002"]

    by_circle = build_random_pool(works, circle="Circle Beta")
    assert [w["rj"] for w in by_circle["works"]] == ["RJ00000002"]

    by_rating = build_random_pool(works, min_rating=4.8)
    assert [w["rj"] for w in by_rating["works"]] == ["RJ00000001"]

    for bad in (-0.1, 5.1, float("nan")):
        try:
            build_random_pool(works, min_rating=bad)
        except ValueError:
            pass
        else:
            raise AssertionError(f"Expected ValueError for min_rating={bad}")


def test_random_pool_endpoint_and_cache_only_covers(tmp_path, monkeypatch) -> None:
    db_path = tmp_path / "test.sqlite"
    monkeypatch.setattr(server, "DB_PATH", db_path)
    monkeypatch.setattr(
        covers,
        "download",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("download must not run")),
    )

    works = _sample_works(tmp_path)
    now_ms = int(time.time() * 1000)
    buf = io.BytesIO()
    Image.new("RGB", (16, 16), (255, 250, 0)).save(buf, "WEBP")
    webp_bytes = buf.getvalue()

    with Store(db_path) as store:
        store.upsert_scanned(works)
        for work in works:
            store.update_metadata(work)
            store.update_metrics(work)
        store.conn.execute(
            "INSERT INTO listening VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ("play-1", 1, "play-1", "RJ00000001", "track.wav", now_ms - 5000, now_ms, 5000, now_ms - 5000),
        )
        store.conn.commit()
        covers.save(store, "RJ00000002", "auto", {"thumb": webp_bytes})

    with server.WebUIServer(0) as http:
        threading.Thread(target=http.serve_forever, daemon=True).start()
        try:
            with closing(HTTPConnection(*http.server_address)) as client:
                client.request("GET", "/api/random-pool?unheard=1")
                resp = client.getresponse()
                assert resp.status == 200
                assert resp.getheader("Cache-Control") == "no-store"
                data = json.loads(resp.read().decode("utf-8"))
                assert data["total_eligible"] == 3
                assert [w["rj"] for w in data["works"]] == ["RJ00000002", "RJ00000003"]
                assert data["works"][0]["has_cached_thumb"] is True
                assert data["works"][1]["has_cached_thumb"] is False

            with closing(HTTPConnection(*http.server_address)) as client:
                client.request("GET", "/api/random-pool?min_rating=bad")
                assert client.getresponse().status == 400

            token = server.SESSIONS.issue()
            headers = {
                "Origin": f"http://127.0.0.1:{http.server_port}",
                "Content-Type": "application/json",
                "X-Local-Session": token,
            }
            with closing(HTTPConnection(*http.server_address)) as client:
                client.request(
                    "POST",
                    "/api/covers",
                    json.dumps({"action": "image", "rj": "RJ00000001", "kind": "thumb", "cache_only": True}),
                    headers,
                )
                assert client.getresponse().status == 404

            with closing(HTTPConnection(*http.server_address)) as client:
                client.request(
                    "POST",
                    "/api/covers",
                    json.dumps({"action": "image", "rj": "RJ00000002", "kind": "thumb", "cache_only": True}),
                    headers,
                )
                resp = client.getresponse()
                assert resp.status == 200
                assert resp.getheader("Content-Type") == "image/webp"
                assert resp.read() == webp_bytes
        finally:
            http.shutdown()
