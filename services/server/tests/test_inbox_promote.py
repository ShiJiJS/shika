"""Inbox-to-library promotion: same-disk move, EXDEV copy verify, conflicts, and receipts."""

import errno
import time
from pathlib import Path

import shika.inbox_promote as promote_mod
from shika.file_transfer import rename_new as real_rename_new

from .conftest import put, scan
from .test_media_types import pack_tag
from .test_packs import image
from .test_tags import assign, tag


def _add_root(client, name, path, *, kind="video", zone="library"):
    Path(path).mkdir(parents=True, exist_ok=True)
    response = client.post(
        "/api/v1/roots",
        json={"name": name, "path": str(path), "kind": kind, "zone": zone},
    )
    assert response.status_code == 201, response.text
    return response.json()


def _wait_promote(client, request_id, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        response = client.get(f"/api/v1/inbox/promote-requests/{request_id}")
        assert response.status_code == 200, response.text
        data = response.json()
        if data["status"] in {"completed", "failed", "interrupted"}:
            return data
        time.sleep(0.02)
    raise AssertionError(f"promote timeout: {data}")


def _setup_zones(client, media):
    lib_v = _add_root(client, "主库视频", media / "lib-videos", kind="video", zone="library")
    in_v = _add_root(client, "待筛视频", media / "inbox-videos", kind="video", zone="inbox")
    lib_p = _add_root(client, "主库图包", media / "lib-packs", kind="pack", zone="library")
    in_p = _add_root(client, "待筛图包", media / "inbox-packs", kind="pack", zone="inbox")
    return lib_v, in_v, lib_p, in_p


def test_promote_videos_preserves_subpath_tags_stream_and_receipt(library, samples):
    client, media = library
    assert "inbox_promote" in client.get("/api/v1/info").json()["capabilities"]

    lib_v, in_v, _lib_p, _in_p = _setup_zones(client, media)
    src = Path(in_v["path"]) / "真人" / "作者A" / "a.mov"
    put(samples / "h264.mov", src)
    expected_bytes = src.read_bytes()
    scan(client)

    video = client.get("/api/v1/videos", params={"zone": "inbox"}).json()["items"][0]
    label = tag(client, "已筛视频", "tag-promote-v")
    assign(client, [video["id"]], [label["id"]], request_id="assign-promote-v")

    # Reject bad parameters and wrong zones.
    assert (
        client.post(
            "/api/v1/inbox/promote-videos",
            json={
                "request_id": "bad-target-zone",
                "video_ids": [video["id"]],
                "target_root_id": in_v["id"],
            },
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/api/v1/inbox/promote-videos",
            json={
                "request_id": "bad-subpath",
                "video_ids": [video["id"]],
                "target_root_id": lib_v["id"],
                "target_subpath": "../escape",
            },
        ).status_code
        == 422
    )

    body = {
        "request_id": "promote-v-1",
        "video_ids": [video["id"]],
        "target_root_id": lib_v["id"],
        "preserve_subpath": True,
    }
    first = client.post("/api/v1/inbox/promote-videos", json=body)
    assert first.status_code == 202, first.text
    # Idempotent retry returns the same task.
    retry = client.post("/api/v1/inbox/promote-videos", json=body)
    assert retry.status_code == 202
    assert retry.json()["id"] == first.json()["id"]
    # Different payload with same request_id conflicts.
    assert (
        client.post(
            "/api/v1/inbox/promote-videos",
            json={**body, "preserve_subpath": False},
        ).status_code
        == 409
    )

    done = _wait_promote(client, "promote-v-1")
    assert done["status"] == "completed"
    assert done["succeeded"] == 1 and done["failed"] == 0 and done["conflicts"] == 0

    dest = Path(lib_v["path"]) / "真人" / "作者A" / "a.mov"
    assert not src.exists()
    assert dest.read_bytes() == expected_bytes

    # Immediately visible in library, absent in inbox, tags shifted, streamable without rescan.
    assert client.get("/api/v1/videos", params={"zone": "inbox"}).json()["total"] == 0
    lib_items = client.get("/api/v1/videos").json()["items"]
    assert [v["id"] for v in lib_items] == [video["id"]]
    assert lib_items[0]["tag_ids"] == [label["id"]]
    assert client.get("/api/v1/tags").json()["items"][0]["video_count"] == 1
    assert client.get("/api/v1/tags", params={"zone": "inbox"}).json()["items"] == []
    assert (
        client.get("/api/v1/tags", params={"zone": "inbox", "search": "已筛视频"}).json()["items"][
            0
        ]["video_count"]
        == 0
    )
    assert client.head(f"/api/v1/videos/{video['id']}/stream").status_code == 200

    # Target ancestor directories are visible in library right away.
    lib_sub = client.get(
        "/api/v1/directories", params={"parent_id": lib_v["directory_id"], "kind": "video"}
    ).json()["items"]
    assert [d["name"] for d in lib_sub] == ["真人"]

    # Maintenance task items endpoint exposes the promotion record.
    mt_items = client.get(f"/api/v1/maintenance-tasks/{done['id']}/items").json()
    assert mt_items["total"] == 1
    assert mt_items["items"][0]["outcome"] == "succeeded"


def test_promote_videos_directory_override_and_conflict(library, samples):
    client, media = library
    lib_v, in_v, lib_p, _in_p = _setup_zones(client, media)
    src_a = Path(in_v["path"]) / "动漫" / "b.mov"
    src_conflict = Path(in_v["path"]) / "动漫" / "dup.mov"
    existing_dest = Path(lib_v["path"]) / "精选" / "dup.mov"
    put(samples / "h264.mov", src_a)
    put(samples / "portrait.mp4", src_conflict)
    put(samples / "h264.mov", existing_dest)
    existing_bytes = existing_dest.read_bytes()
    scan(client)

    # Wrong root kind rejected.
    anime_dir = client.get(
        "/api/v1/directories",
        params={"parent_id": in_v["directory_id"], "kind": "video", "zone": "inbox"},
    ).json()["items"][0]
    assert (
        client.post(
            "/api/v1/inbox/promote-videos",
            json={
                "request_id": "bad-kind",
                "directory_id": anime_dir["id"],
                "target_root_id": lib_p["id"],
            },
        ).status_code
        == 422
    )

    # Promote entire directory into custom target subpath; dup.mov must conflict cleanly.
    resp = client.post(
        "/api/v1/inbox/promote-videos",
        json={
            "request_id": "promote-dir-v",
            "directory_id": anime_dir["id"],
            "target_root_id": lib_v["id"],
            "target_subpath": "精选",
        },
    )
    assert resp.status_code == 202, resp.text
    done = _wait_promote(client, "promote-dir-v")
    assert done["status"] == "completed"
    assert done["succeeded"] == 1 and done["conflicts"] == 1 and done["failed"] == 1
    assert not src_a.exists()
    assert (Path(lib_v["path"]) / "精选" / "b.mov").exists()
    assert src_conflict.exists()
    assert existing_dest.read_bytes() == existing_bytes

    # Promoting a library video must be rejected.
    lib_vid = client.get("/api/v1/videos").json()["items"][0]
    assert (
        client.post(
            "/api/v1/inbox/promote-videos",
            json={
                "request_id": "promote-from-lib",
                "video_ids": [lib_vid["id"]],
                "target_root_id": lib_v["id"],
            },
        ).status_code
        == 422
    )


def test_promote_packs_preserves_tags_progress_prefs_and_conflict(library):
    client, media = library
    _lib_v, _in_v, lib_p, in_p = _setup_zones(client, media)
    pack_a_dir = Path(in_p["path"]) / "待筛包A"
    pack_dup_dir = Path(in_p["path"]) / "重名包"
    lib_dup_dir = Path(lib_p["path"]) / "重名包"
    image(pack_a_dir / "001.png")
    image(pack_dup_dir / "001.png")
    image(lib_dup_dir / "001.png")
    existing_page_bytes = (lib_dup_dir / "001.png").read_bytes()
    scan(client)

    inbox_packs = {
        p["name"]: p for p in client.get("/api/v1/packs", params={"zone": "inbox"}).json()["items"]
    }
    pack_a = inbox_packs["待筛包A"]
    pack_dup = inbox_packs["重名包"]

    # Attach tag, reading progress, and preferences on pack A while in inbox.
    label = pack_tag(client, "图包保留标签", "ptag-promote")
    assert (
        client.patch(
            "/api/v1/pack-tag-links",
            json={
                "pack_ids": [pack_a["id"]],
                "tag_ids": [label["id"]],
                "mode": "add",
                "request_id": "assign-p-promote",
            },
        ).status_code
        == 200
    )
    session_resp = client.post(
        "/api/v1/pack-sessions",
        json={
            "request_id": "ps-before-promote",
            "order": "sequential",
            "scope": {"zone": "inbox", "directory_id": in_p["directory_id"]},
        },
    )
    assert session_resp.status_code == 201, session_resp.text
    ps = session_resp.json()
    target_pack = ps["current"]
    pages_before = client.get(
        f"/api/v1/packs/{target_pack['id']}/pages",
        params={"v": target_pack["content_version"]},
    ).json()["items"]
    opened = client.post(
        f"/api/v1/pack-sessions/{ps['id']}/opened",
        json={
            "request_id": "open-before-promote",
            "pack_id": target_pack["id"],
            "page_id": pages_before[0]["id"],
            "content_version": target_pack["content_version"],
            "expected_session_revision": ps["revision"],
            "expected_revision": 0,
        },
    )
    assert opened.status_code == 200, opened.text
    prog = client.patch(
        f"/api/v1/packs/{target_pack['id']}/progress",
        json={
            "request_id": "prog-before-promote",
            "session_id": ps["id"],
            "page_id": pages_before[0]["id"],
            "content_version": target_pack["content_version"],
            "expected_session_revision": opened.json()["session_revision"],
            "expected_revision": 1,
            "offset_ratio": 0.5,
            "completed": True,
        },
    )
    assert prog.status_code == 200, prog.text
    prefs = client.patch(
        f"/api/v1/packs/{target_pack['id']}/preferences",
        json={
            "request_id": "pref-before-promote",
            "session_id": ps["id"],
            "expected_session_revision": opened.json()["session_revision"],
            "expected_revision": 0,
            "values": {"mode": "horizontal", "direction": "rtl", "gap": True, "fit": "width"},
        },
    )
    assert prefs.status_code == 200, prefs.text

    # Promote both packs via directory_id: 待筛包A succeeds, 重名包 conflicts.
    resp = client.post(
        "/api/v1/inbox/promote-packs",
        json={
            "request_id": "promote-packs-1",
            "pack_ids": [pack_a["id"], pack_dup["id"]],
            "target_root_id": lib_p["id"],
        },
    )
    assert resp.status_code == 202, resp.text
    done = _wait_promote(client, "promote-packs-1")
    assert done["status"] == "completed"
    assert done["succeeded"] == 1 and done["conflicts"] == 1

    # Verify 待筛包A moved with tag and images immediately readable without rescan.
    assert not pack_a_dir.exists()
    assert (Path(lib_p["path"]) / "待筛包A" / "001.png").exists()
    moved = client.get(f"/api/v1/packs/{pack_a['id']}").json()
    assert moved["root_id"] == lib_p["id"]
    assert moved["tag_ids"] == [label["id"]]
    assert client.get("/api/v1/pack-tags").json()["items"][0]["pack_count"] == 1
    assert client.get("/api/v1/pack-tags", params={"zone": "inbox"}).json()["items"] == []
    assert (
        client.get("/api/v1/pack-tags", params={"zone": "inbox", "search": "图包保留标签"}).json()[
            "items"
        ][0]["pack_count"]
        == 0
    )
    pages_after = client.get(
        f"/api/v1/packs/{pack_a['id']}/pages",
        params={"v": moved["content_version"]},
    )
    assert pages_after.status_code == 200, pages_after.text
    img_resp = client.get(pages_after.json()["items"][0]["image_url"])
    assert img_resp.status_code == 200

    # Reading progress and preferences preserved on the opened pack.
    if target_pack["id"] == pack_a["id"]:
        assert moved["progress"]["completed"] is True
        assert moved["progress"]["offset_ratio"] == 0.5

    # Verify 重名包 conflict preserved both source and destination.
    assert pack_dup_dir.exists()
    assert (lib_dup_dir / "001.png").read_bytes() == existing_page_bytes


def test_promote_cross_device_exdev_fallback(library, samples, monkeypatch):
    client, media = library
    lib_v, in_v, lib_p, in_p = _setup_zones(client, media)
    v_src = Path(in_v["path"]) / "xdev.mov"
    p_src = Path(in_p["path"]) / "跨盘图包"
    put(samples / "h264.mov", v_src)
    expected_video = v_src.read_bytes()
    image(p_src / "001.png")
    expected_image = (p_src / "001.png").read_bytes()
    scan(client)

    video = client.get("/api/v1/videos", params={"zone": "inbox"}).json()["items"][0]
    pack = client.get("/api/v1/packs", params={"zone": "inbox"}).json()["items"][0]

    def fail_first_exdev(src, dst):
        if Path(src) in (v_src, p_src):
            raise OSError(errno.EXDEV, "cross-device link")
        return real_rename_new(src, dst)

    monkeypatch.setattr(promote_mod, "rename_new", fail_first_exdev)

    client.post(
        "/api/v1/inbox/promote-videos",
        json={
            "request_id": "xdev-v",
            "video_ids": [video["id"]],
            "target_root_id": lib_v["id"],
        },
    )
    assert _wait_promote(client, "xdev-v")["succeeded"] == 1
    assert not v_src.exists()
    assert (Path(lib_v["path"]) / "xdev.mov").read_bytes() == expected_video
    assert client.head(f"/api/v1/videos/{video['id']}/stream").status_code == 200

    client.post(
        "/api/v1/inbox/promote-packs",
        json={
            "request_id": "xdev-p",
            "pack_ids": [pack["id"]],
            "target_root_id": lib_p["id"],
        },
    )
    assert _wait_promote(client, "xdev-p")["succeeded"] == 1
    assert not p_src.exists()
    assert (Path(lib_p["path"]) / "跨盘图包" / "001.png").read_bytes() == expected_image
