"""Root zones (library vs inbox): isolation, shared tags, trash, and backup compatibility."""

import hashlib
import json
import sqlite3
from contextlib import closing
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine

from shika.backup_archive import freeze_graph, inspect_backup, inspect_v2, write_v2
from shika.backup_v2_schema import mounts_from
from shika.db import Database
from shika.models import Root

from .conftest import put, scan
from .test_file_operations import trash as video_trash
from .test_media_types import pack_tag
from .test_pack_operations import trash as pack_trash
from .test_packs import image
from .test_tags import assign, tag


def _add_root(client, name, path, *, kind="video", zone=None):
    Path(path).mkdir(parents=True, exist_ok=True)
    body = {"name": name, "path": str(path), "kind": kind}
    if zone is not None:
        body["zone"] = zone
    response = client.post("/api/v1/roots", json=body)
    assert response.status_code == 201, response.text
    return response.json()


def _create_round(client, *, zone=None, membership="fixed", request_id="round-1", **extra):
    scope = {**extra}
    if zone is not None:
        scope["zone"] = zone
    body = {
        "request_id": request_id,
        "order": "sequential",
        "membership": membership,
        "scope": scope,
    }
    response = client.post("/api/v1/rounds", json=body)
    assert response.status_code == 201, response.text
    return response.json()


def _create_pack_session(client, *, zone=None, request_id="pack-session-1", **extra):
    scope = {**extra}
    if zone is not None:
        scope["zone"] = zone
    body = {"request_id": request_id, "order": "sequential", "scope": scope}
    response = client.post("/api/v1/pack-sessions", json=body)
    assert response.status_code == 201, response.text
    return response.json()


def test_0014_upgrade_defaults_existing_roots_to_library(tmp_path):
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    db_path = data_dir / "library.sqlite3"
    server_dir = Path(__file__).resolve().parent.parent
    config = Config(str(server_dir / "alembic.ini"))
    config.set_main_option("script_location", str(server_dir / "migrations"))
    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "0014")
            connection.exec_driver_sql(
                "INSERT INTO roots (id, name, path, mount_id, kind, enabled, available) "
                "VALUES ('r1', '主目录', '/media', 'main', 'video', 1, 0)"
            )
    finally:
        engine.dispose()

    db = Database(data_dir)
    try:
        db.migrate()
        with db.read() as session:
            root = session.get(Root, "r1")
            assert root is not None
            assert root.zone == "library"
    finally:
        db.close()
    with closing(sqlite3.connect(db_path)) as conn:
        assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == ("0015",)


def test_root_zones_isolation_tags_sessions_recent_and_trash(library, samples):
    client, media = library
    info = client.get("/api/v1/info").json()
    assert info["schema_version"] == "0015"
    assert "root_zones" in info["capabilities"]

    # Reject invalid zone values cleanly.
    bad = client.post(
        "/api/v1/roots",
        json={"name": "bad", "path": str(media / "bad"), "kind": "video", "zone": "other"},
    )
    assert bad.status_code == 422

    # Arrange separate library and inbox roots (including a nested inbox subdir inside media).
    lib_video_dir = media / "lib-videos"
    inbox_video_dir = media / "inbox-videos"
    lib_pack_dir = media / "lib-packs"
    inbox_pack_dir = media / "inbox-packs"

    lib_v_root = _add_root(client, "主库视频", lib_video_dir, kind="video")
    assert lib_v_root["zone"] == "library"
    lib_p_root = _add_root(client, "主库图包", lib_pack_dir, kind="pack")
    assert lib_p_root["zone"] == "library"

    put(samples / "h264.mov", lib_video_dir / "main-a.mov")
    image(lib_pack_dir / "主库包A" / "001.png")
    scan(client)

    # Adding an unscanned inbox root must NOT block main library readiness or playback.
    inbox_v_root = _add_root(client, "待筛选视频", inbox_video_dir, kind="video", zone="inbox")
    inbox_p_root = _add_root(client, "待筛选图包", inbox_pack_dir, kind="pack", zone="inbox")
    assert inbox_v_root["zone"] == "inbox"
    assert inbox_p_root["zone"] == "inbox"

    state_before = client.get("/api/v1/library-state").json()
    assert state_before["ready"] is True
    assert state_before["media"]["video"]["ready"] is True
    assert state_before["media"]["video"]["indexed"] == 1
    assert state_before["zones"]["library"]["configured"] is True
    assert state_before["zones"]["inbox"]["configured"] is True
    assert state_before["zones"]["inbox"]["ready"] is False
    assert _create_round(client, request_id="lib-while-inbox-unscanned")["total"] == 1

    # Populate and scan inbox media (including nested videos and a pack).
    put(samples / "h264.mov", inbox_video_dir / "真人" / "inbox-a.mov")
    put(samples / "h264.mov", inbox_video_dir / "动漫" / "inbox-b.mov")
    image(inbox_pack_dir / "待筛包A" / "001.png")
    scan(client)

    # Directories are strictly scoped by zone.
    lib_v_dirs = client.get("/api/v1/directories", params={"kind": "video"}).json()["items"]
    assert {item["name"] for item in lib_v_dirs} == {"测试媒体", "主库视频"}
    inbox_v_dirs = client.get(
        "/api/v1/directories", params={"kind": "video", "zone": "inbox"}
    ).json()["items"]
    assert {item["name"] for item in inbox_v_dirs} == {"待筛选视频"}

    # Videos & packs & selections are strictly isolated (default is library).
    lib_videos = client.get("/api/v1/videos").json()["items"]
    inbox_videos = client.get("/api/v1/videos", params={"zone": "inbox"}).json()["items"]
    assert [v["name"] for v in lib_videos] == ["main-a.mov"]
    assert sorted(v["name"] for v in inbox_videos) == ["inbox-a.mov", "inbox-b.mov"]

    assert client.get("/api/v1/videos/selection").json()["ids"] == [lib_videos[0]["id"]]
    assert set(client.get("/api/v1/videos/selection", params={"zone": "inbox"}).json()["ids"]) == {
        v["id"] for v in inbox_videos
    }

    lib_packs = client.get("/api/v1/packs").json()["items"]
    inbox_packs = client.get("/api/v1/packs", params={"zone": "inbox"}).json()["items"]
    assert [p["name"] for p in lib_packs] == ["主库包A"]
    assert [p["name"] for p in inbox_packs] == ["待筛包A"]
    assert client.get("/api/v1/packs/selection").json()["ids"] == [lib_packs[0]["id"]]
    assert client.get("/api/v1/packs/selection", params={"zone": "inbox"}).json()["ids"] == [
        inbox_packs[0]["id"]
    ]

    # Library state reflects zone-specific counts plus combined zones summary.
    lib_state = client.get("/api/v1/library-state").json()
    inbox_state = client.get("/api/v1/library-state", params={"zone": "inbox"}).json()
    assert lib_state["media"]["video"]["indexed"] == 1
    assert lib_state["media"]["pack"]["indexed"] == 1
    assert inbox_state["media"]["video"]["indexed"] == 2
    assert inbox_state["media"]["pack"]["indexed"] == 1
    assert lib_state["zones"]["library"]["media"]["video"]["indexed"] == 1
    assert lib_state["zones"]["inbox"]["media"]["video"]["indexed"] == 2

    # Shared tag vocabulary with per-zone counts (creating new tags from inbox works too).
    # Inbox browsing hides 0-count tags, while search still surfaces shared tags.
    lib_only_vtag = tag(client, "主库专用视频标签", "vtag-lib-only")
    assign(client, [lib_videos[0]["id"]], [lib_only_vtag["id"]], request_id="assign-lib-v")
    new_vtag = tag(client, "待筛新标签", "vtag-inbox")
    assign(client, [inbox_videos[0]["id"]], [new_vtag["id"]], request_id="assign-inbox-v")
    lib_tags = {t["id"]: t for t in client.get("/api/v1/tags").json()["items"]}
    inbox_tags_resp = client.get("/api/v1/tags", params={"zone": "inbox"}).json()
    inbox_tags = {t["id"]: t for t in inbox_tags_resp["items"]}
    assert lib_tags[new_vtag["id"]]["video_count"] == 0
    assert inbox_tags[new_vtag["id"]]["video_count"] == 1
    assert lib_only_vtag["id"] not in inbox_tags
    assert inbox_tags_resp["total"] == 1
    inbox_searched = client.get(
        "/api/v1/tags", params={"zone": "inbox", "search": "主库专用"}
    ).json()
    assert [t["id"] for t in inbox_searched["items"]] == [lib_only_vtag["id"]]

    lib_only_ptag = pack_tag(client, "主库专用图包标签", "ptag-lib-only")
    assert (
        client.patch(
            "/api/v1/pack-tag-links",
            json={
                "pack_ids": [lib_packs[0]["id"]],
                "tag_ids": [lib_only_ptag["id"]],
                "mode": "add",
                "request_id": "assign-lib-p",
            },
        ).status_code
        == 200
    )
    new_ptag = pack_tag(client, "待筛图包标签", "ptag-inbox")
    assert (
        client.patch(
            "/api/v1/pack-tag-links",
            json={
                "pack_ids": [inbox_packs[0]["id"]],
                "tag_ids": [new_ptag["id"]],
                "mode": "add",
                "request_id": "assign-inbox-p",
            },
        ).status_code
        == 200
    )
    lib_ptags = {t["id"]: t for t in client.get("/api/v1/pack-tags").json()["items"]}
    inbox_ptags_resp = client.get("/api/v1/pack-tags", params={"zone": "inbox"}).json()
    inbox_ptags = {t["id"]: t for t in inbox_ptags_resp["items"]}
    assert lib_ptags[new_ptag["id"]]["pack_count"] == 0
    assert inbox_ptags[new_ptag["id"]]["pack_count"] == 1
    assert lib_only_ptag["id"] not in inbox_ptags
    assert inbox_ptags_resp["total"] == 1
    inbox_psearched = client.get(
        "/api/v1/pack-tags", params={"zone": "inbox", "search": "主库专用"}
    ).json()
    assert [t["id"] for t in inbox_psearched["items"]] == [lib_only_ptag["id"]]

    # Playback rounds (fixed & legacy) and pack reading sessions stay isolated by zone.
    lib_round = _create_round(client, request_id="r-lib-fixed")
    assert lib_round["total"] == 1
    assert lib_round["current"]["id"] == lib_videos[0]["id"]
    assert "zone" not in lib_round["scope"]

    inbox_round = _create_round(client, zone="inbox", request_id="r-inbox-fixed")
    assert inbox_round["total"] == 2
    assert inbox_round["scope"]["zone"] == "inbox"
    assert inbox_round["current"]["id"] in {v["id"] for v in inbox_videos}
    assert (
        client.post(
            f"/api/v1/rounds/{inbox_round['id']}/opened",
            json={
                "request_id": "open-inbox-v",
                "expected_revision": inbox_round["revision"],
                "video_id": inbox_round["current"]["id"],
            },
        ).status_code
        == 200
    )

    inbox_legacy = _create_round(
        client, zone="inbox", membership="legacy", request_id="r-inbox-legacy"
    )
    assert inbox_legacy["total"] == 2

    lib_psession = _create_pack_session(client, request_id="ps-lib")
    assert lib_psession["available_count"] == 1
    assert "zone" not in lib_psession["scope"]

    inbox_psession = _create_pack_session(client, zone="inbox", request_id="ps-inbox")
    assert inbox_psession["available_count"] == 1
    assert inbox_psession["scope"]["zone"] == "inbox"
    pages_resp = client.get(
        f"/api/v1/packs/{inbox_packs[0]['id']}/pages",
        params={"v": inbox_packs[0]["content_version"]},
    )
    assert pages_resp.status_code == 200, pages_resp.text
    opened_page = pages_resp.json()["items"][0]
    assert (
        client.post(
            f"/api/v1/pack-sessions/{inbox_psession['id']}/opened",
            json={
                "request_id": "open-inbox-p",
                "pack_id": inbox_packs[0]["id"],
                "page_id": opened_page["id"],
                "content_version": inbox_packs[0]["content_version"],
                "expected_session_revision": inbox_psession["revision"],
                "expected_revision": 0,
            },
        ).status_code
        == 200
    )

    # Recent entries are isolated by zone.
    assert client.get("/api/v1/recent", params={"kind": "video"}).json()["total"] == 0
    assert (
        client.get("/api/v1/recent", params={"kind": "video", "zone": "inbox"}).json()["total"] == 1
    )
    assert client.get("/api/v1/recent", params={"kind": "pack"}).json()["total"] == 0
    assert (
        client.get("/api/v1/recent", params={"kind": "pack", "zone": "inbox"}).json()["total"] == 1
    )

    # Trash and pack trash are strictly isolated by zone.
    assert client.head(f"/api/v1/videos/{inbox_videos[0]['id']}/stream").status_code == 200
    video_trash(client, [lib_videos[0]["id"]])
    video_trash(client, [inbox_videos[1]["id"]])
    pack_trash(client, [lib_packs[0]["id"]], "trash-lib-p")
    pack_trash(client, [inbox_packs[0]["id"]], "trash-inbox-p")

    lib_v_trash = client.get("/api/v1/trash").json()["items"]
    inbox_v_trash = client.get("/api/v1/trash", params={"zone": "inbox"}).json()["items"]
    assert [item["video"]["id"] for item in lib_v_trash] == [lib_videos[0]["id"]]
    assert [item["video"]["id"] for item in inbox_v_trash] == [inbox_videos[1]["id"]]

    lib_p_trash = client.get("/api/v1/pack-trash").json()["items"]
    inbox_p_trash = client.get("/api/v1/pack-trash", params={"zone": "inbox"}).json()["items"]
    assert [item["pack"]["id"] for item in lib_p_trash] == [lib_packs[0]["id"]]
    assert [item["pack"]["id"] for item in inbox_p_trash] == [inbox_packs[0]["id"]]
    assert client.get("/api/v1/pack-trash/selection").json()["ids"] == [lib_p_trash[0]["id"]]
    assert client.get("/api/v1/pack-trash/selection", params={"zone": "inbox"}).json()["ids"] == [
        inbox_p_trash[0]["id"]
    ]


def test_backup_v1_rejects_inbox_and_v2_preserves_zones_and_reads_0013(library, tmp_path):
    client, media = library
    inbox_dir = media / "inbox"
    inbox_root = _add_root(client, "待筛选", inbox_dir, kind="video", zone="inbox")

    # v1 export must reject when an inbox root exists.
    legacy = client.post("/api/v1/backups", json={"request_id": "v1-reject"})
    assert legacy.status_code == 409, legacy.text
    assert legacy.json()["error"]["code"] == "backup_upgrade_required"

    # v2 export preserves root zone on inspect.
    export_dir = tmp_path / "v2-export"
    export_dir.mkdir()
    target = export_dir / "management.vvbackup"
    with freeze_graph(
        client.app.state.db, mounts_from(client.app.state.settings), export_dir
    ) as graph:
        details = write_v2(target, [graph], maximum_bytes=64 * 1024 * 1024)
    assert details["schema"] == "0015"
    staged = inspect_backup(target, export_dir / "stage", maximum_bytes=64 * 1024 * 1024)
    staged_roots = {r["id"]: r for r in staged.roots()["items"]}
    assert staged_roots[inbox_root["id"]]["zone"] == "inbox"

    # Legacy schema="0013" v2 archive without roots.zone upgrades cleanly to "library".
    lines = target.read_text(encoding="utf-8").splitlines()
    body_lines = []
    for i, line in enumerate(lines[:-1]):
        obj = json.loads(line)
        if i == 0:
            obj["schema"] = "0013"
        elif obj.get("record") == "row" and obj.get("table") == "roots":
            obj["value"].pop("zone", None)
        body_lines.append(
            json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        )
    body_bytes = ("\n".join(body_lines) + "\n").encode("utf-8")
    checksum = hashlib.sha256(body_bytes).hexdigest()
    complete = json.dumps(
        {"record": "complete", "graphs": 1, "sha256": checksum},
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    legacy_v2 = export_dir / "legacy-0013.vvbackup"
    legacy_v2.write_bytes(body_bytes + complete.encode("utf-8") + b"\n")
    legacy_staged = inspect_v2(
        legacy_v2, export_dir / "legacy-stage", maximum_bytes=64 * 1024 * 1024
    )
    assert legacy_staged.details["schema"] == "0013"
    assert all(r["zone"] == "library" for r in legacy_staged.roots()["items"])
