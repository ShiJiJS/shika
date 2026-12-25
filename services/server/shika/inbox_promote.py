"""Safe same-disk / verified cross-device promotion from inbox roots to library roots."""

import errno
import hashlib
import json
import os
import shutil
import stat
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath

from sqlalchemy import select

from .directory_identity import directory_stamp
from .errors import LibraryError
from .file_state import reserved_video_ids, set_video_signature, touch_active_scan
from .file_transfer import file_stat, rename_new, unlink_owned
from .media_roots import owner_for_path
from .models import (
    Directory,
    ImagePack,
    PackPage,
    RequestRecord,
    Root,
    Setting,
    Task,
    Video,
    uid,
)
from .pack_scanner import reserved_packs
from .paths import (
    beneath,
    excluded,
    make_directory,
    open_directory,
    open_regular,
    signature,
    validate_path,
)

PROMOTE_KINDS = ("inbox_promote_videos", "inbox_promote_packs")


def normalize_subpath(raw: str | None) -> PurePosixPath | None:
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return None
    if "\0" in text or "\\" in text or text.startswith("/"):
        raise LibraryError("invalid_target_subpath", "目标子目录路径不合法", 422)
    path = PurePosixPath(text)
    if not path.parts or any(
        part in ("", ".", "..") or part.startswith(".") for part in path.parts
    ):
        raise LibraryError("invalid_target_subpath", "目标子目录路径不合法", 422)
    return path


def _fingerprint(payload: dict) -> str:
    return hashlib.sha256(
        json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode(
            "utf-8"
        )
    ).hexdigest()


def _verify_file_hash(path: Path) -> tuple[str, list]:
    with open_regular(path) as fd:
        before = signature(os.fstat(fd))
        digest = hashlib.sha256()
        while chunk := os.read(fd, 1024 * 1024):
            digest.update(chunk)
        after = signature(os.fstat(fd))
        if after != before:
            raise LibraryError("source_changed", "文件仍在变化，未执行移动", 409)
        return digest.hexdigest(), after


def _cross_device_move_file(source: Path, destination: Path, expected_sig: list) -> str | None:
    """Copy with SHA-256 verification, publish with no-overwrite, then unlink source."""
    tmp_path = destination.parent / f".shika-promote-{uid()}.tmp"
    created = False
    try:
        with make_directory(destination.parent) as parent_fd:
            out_fd = os.open(
                tmp_path.name,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
                dir_fd=parent_fd,
            )
            created = True
            try:
                digest = hashlib.sha256()
                with open_regular(source) as src_fd:
                    before = signature(os.fstat(src_fd))
                    if before != list(expected_sig):
                        raise LibraryError("source_changed", "源文件已变化，未执行移动", 409)
                    while chunk := os.read(src_fd, 1024 * 1024):
                        digest.update(chunk)
                        view = memoryview(chunk)
                        while view:
                            written = os.write(out_fd, view)
                            if written <= 0:
                                raise OSError(errno.EIO, "short_write")
                            view = view[written:]
                    src_info = os.fstat(src_fd)
                    if signature(src_info) != before:
                        raise LibraryError("source_changed", "复制期间源文件已变化", 409)
                    os.fchmod(out_fd, src_info.st_mode & 0o777)
                    os.utime(out_fd, ns=(src_info.st_atime_ns, src_info.st_mtime_ns))
                os.fsync(out_fd)
                os.fsync(parent_fd)
            finally:
                os.close(out_fd)
        copied_hash, copied_sig = _verify_file_hash(tmp_path)
        if copied_hash != digest.hexdigest() or copied_sig[2] != expected_sig[2]:
            raise LibraryError("copy_verification_failed", "跨盘复制校验失败，原文件仍保留", 500)
        try:
            rename_new(tmp_path, destination)
            created = False
        except OSError as error:
            if error.errno in (errno.EEXIST, errno.ENOTEMPTY):
                return "destination_exists"
            raise
        unlink_owned(source, expected_sig)
        return None
    finally:
        if created:
            tmp_path.unlink(missing_ok=True)


def _cross_device_move_dir(source_dir: Path, dest_dir: Path) -> str | None:
    """Recursively copy a directory with per-file SHA-256 verification before removing source."""
    tmp_dir = dest_dir.parent / f".shika-promote-pack-{uid()}.tmp"
    created = False
    try:
        with make_directory(dest_dir.parent):
            pass
        tmp_dir.mkdir(mode=0o755)
        created = True
        for root, dirs, files in os.walk(source_dir, followlinks=False):
            rel_root = Path(root).relative_to(source_dir)
            target_root = tmp_dir / rel_root
            target_root.mkdir(parents=True, exist_ok=True)
            for name in dirs:
                candidate = Path(root) / name
                if candidate.is_symlink():
                    raise LibraryError(
                        "symlink_not_allowed", "图包目录包含符号链接，未执行移动", 422
                    )
            for name in files:
                src_file = Path(root) / name
                st = os.lstat(src_file)
                if not stat.S_ISREG(st.st_mode):
                    raise LibraryError(
                        "unsupported_entry", "图包目录包含非普通文件，未执行移动", 422
                    )
                dst_file = target_root / name
                src_hash = hashlib.sha256()
                with open_regular(src_file) as sfd, dst_file.open("wb") as dfd:
                    while chunk := os.read(sfd, 1024 * 1024):
                        src_hash.update(chunk)
                        dfd.write(chunk)
                    dfd.flush()
                    os.fsync(dfd.fileno())
                os.chmod(dst_file, st.st_mode & 0o777)
                os.utime(dst_file, ns=(st.st_atime_ns, st.st_mtime_ns))
                copied_hash, copied_sig = _verify_file_hash(dst_file)
                if copied_hash != src_hash.hexdigest() or copied_sig[2] != st.st_size:
                    raise LibraryError(
                        "copy_verification_failed", "图包跨盘复制校验失败，原目录仍保留", 500
                    )
        try:
            rename_new(tmp_dir, dest_dir)
            created = False
        except OSError as error:
            if error.errno in (errno.EEXIST, errno.ENOTEMPTY):
                return "destination_exists"
            raise
        shutil.rmtree(source_dir)
        return None
    finally:
        if created and tmp_dir.exists():
            shutil.rmtree(tmp_dir, ignore_errors=True)


class InboxPromote:
    def __init__(self, db, settings, catalog, packs):
        self.db = db
        self.settings = settings
        self.catalog = catalog
        self.packs = packs
        self.stop = threading.Event()
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="inbox-promote")

    def close(self):
        self.stop.set()
        self.executor.shutdown(wait=True, cancel_futures=True)

    @staticmethod
    def task_json(task: Task) -> dict:
        result = task.result or {}
        return {
            "id": task.id,
            "kind": task.kind,
            "status": task.status,
            "phase": task.phase,
            "created_at": task.created_at,
            "finished_at": task.finished_at,
            "error": task.error,
            "target_root_id": result.get("target_root_id"),
            "total": result.get("total", 0),
            "processed": result.get("processed", 0),
            "succeeded": result.get("succeeded", 0),
            "failed": result.get("failed", 0),
            "conflicts": result.get("conflicts", 0),
            "items": result.get("items", []),
        }

    def receipt(self, request_id: str) -> dict:
        with self.db.read() as session:
            record = session.get(RequestRecord, f"inbox_promote:{request_id}")
            if not record:
                raise LibraryError("promote_request_not_found", "未找到该移入主库请求记录", 404)
            task = session.get(Task, record.result["task_id"])
            if not task:
                raise LibraryError("task_not_found", "移入主库任务不存在", 404)
            return self.task_json(task)

    def _validate_target_root(self, session, target_root_id: str, expected_kind: str) -> Root:
        target_root = session.get(Root, target_root_id)
        if not target_root:
            raise LibraryError("root_not_found", "目标主库目录不存在", 404)
        if target_root.zone != "library":
            raise LibraryError("invalid_target_root", "目标目录必须是主库目录", 422)
        if target_root.kind != expected_kind:
            raise LibraryError("root_kind_mismatch", "目标目录类型不匹配", 422)
        if (
            not target_root.enabled
            or not target_root.mount_id
            or not Path(target_root.path).is_dir()
        ):
            raise LibraryError("root_unavailable", "目标主库目录未启用或暂不可用", 409)
        validate_path(target_root.path, self.settings.mounts)
        return target_root

    def _submit(
        self,
        *,
        kind: str,
        ids: list[str] | None,
        directory_id: str | None,
        target_root_id: str,
        preserve_subpath: bool,
        target_subpath: str | None,
        request_id: str,
    ) -> dict:
        expected_kind = "video" if kind == "inbox_promote_videos" else "pack"
        deduped_ids = list(dict.fromkeys(ids)) if ids else None
        payload = {
            "kind": kind,
            "ids": deduped_ids,
            "directory_id": directory_id,
            "target_root_id": target_root_id,
            "preserve_subpath": preserve_subpath,
            "target_subpath": target_subpath,
        }
        fp = _fingerprint(payload)
        record_key = f"inbox_promote:{request_id}"

        should_enqueue = None
        with self.db.write() as session:
            existing = session.get(RequestRecord, record_key)
            if existing:
                if existing.fingerprint != fp:
                    raise LibraryError(
                        "idempotency_conflict", "请求标识已用于不同的移入主库操作", 409
                    )
                task = session.get(Task, existing.result["task_id"])
                return self.task_json(task)

            target_root = self._validate_target_root(session, target_root_id, expected_kind)
            subpath = normalize_subpath(target_subpath)
            if expected_kind == "pack" and subpath is not None and len(subpath.parts) != 1:
                raise LibraryError(
                    "invalid_target_subpath", "图包目标路径只能是一级文件夹名称", 422
                )

            all_roots = list(session.scalars(select(Root)))
            items = []

            if directory_id is not None:
                directory = session.get(Directory, directory_id)
                if not directory:
                    raise LibraryError("directory_not_found", "源目录不存在", 404)
                owner = owner_for_path(directory.path, all_roots, expected_kind)
                if not owner or owner.zone != "inbox":
                    raise LibraryError("invalid_source_zone", "只能移入待筛选区的内容", 422)
                if expected_kind == "video":
                    entities = list(
                        session.scalars(
                            self.catalog.ordered_videos(
                                session, directory_id=directory_id, zone="inbox"
                            )
                        )
                    )
                else:
                    entities = list(
                        session.scalars(
                            self.packs.statement(session, directory_id=directory_id, zone="inbox")
                        )
                    )
                if not entities:
                    raise LibraryError("empty_selection", "该目录下没有可移入主库的内容", 422)
            else:
                model = Video if expected_kind == "video" else ImagePack
                entities = []
                for identity in deduped_ids or []:
                    entity = session.get(model, identity)
                    if not entity or entity.status != "available":
                        code = "video_not_found" if expected_kind == "video" else "pack_not_found"
                        msg = (
                            "部分视频不存在或不可移入"
                            if expected_kind == "video"
                            else "部分图包不存在或不可移入"
                        )
                        raise LibraryError(code, msg, 404)
                    src_root = session.get(Root, entity.root_id)
                    if not src_root or src_root.zone != "inbox":
                        raise LibraryError("invalid_source_zone", "只能移入待筛选区的内容", 422)
                    entities.append(entity)

            if expected_kind == "pack" and subpath is not None and len(entities) > 1:
                raise LibraryError(
                    "invalid_target_subpath", "多个图包不能同时指定同一个目标文件夹名", 422
                )

            entity_ids = [entity.id for entity in entities]
            if expected_kind == "video":
                busy = set(
                    session.scalars(
                        select(Video.id).where(
                            Video.id.in_(entity_ids), Video.id.in_(reserved_video_ids())
                        )
                    )
                )
            else:
                busy = set(
                    session.scalars(
                        select(ImagePack.id).where(
                            ImagePack.id.in_(entity_ids), ImagePack.id.in_(reserved_packs())
                        )
                    )
                )
            if busy:
                raise LibraryError(
                    "operation_busy", "部分内容正在执行其他文件操作，请稍后再试", 409
                )

            target_root_path = Path(target_root.path)
            for entity in entities:
                src_root = session.get(Root, entity.root_id)
                src_path = Path(entity.path)
                if expected_kind == "video":
                    if subpath is not None:
                        dest_path = target_root_path / subpath / src_path.name
                    elif preserve_subpath:
                        rel = src_path.relative_to(Path(src_root.path))
                        dest_path = target_root_path / rel
                    else:
                        dest_path = target_root_path / src_path.name
                else:
                    dest_path = (
                        target_root_path / subpath
                        if subpath is not None
                        else target_root_path / src_path.name
                    )
                if not beneath(dest_path, target_root_path) or excluded(
                    dest_path, self.settings.data_dir
                ):
                    raise LibraryError("invalid_target_subpath", "目标路径不在允许范围内", 422)
                items.append(
                    {
                        "id": entity.id,
                        "name": entity.name,
                        "source_path": str(src_path),
                        "destination_path": str(dest_path),
                        "outcome": "pending",
                        "error": None,
                    }
                )

            task = Task(
                kind=kind,
                status="queued",
                phase="queued",
                result={
                    "request_id": request_id,
                    "target_root_id": target_root_id,
                    "total": len(items),
                    "processed": 0,
                    "succeeded": 0,
                    "failed": 0,
                    "conflicts": 0,
                    "items": items,
                },
            )
            session.add(task)
            session.flush()
            session.add(RequestRecord(id=record_key, fingerprint=fp, result={"task_id": task.id}))
            should_enqueue = task.id
            response = self.task_json(task)

        self.executor.submit(self._run, should_enqueue)
        return response

    def submit_videos(
        self,
        *,
        video_ids: list[str] | None,
        directory_id: str | None,
        target_root_id: str,
        preserve_subpath: bool,
        target_subpath: str | None,
        request_id: str,
    ) -> dict:
        return self._submit(
            kind="inbox_promote_videos",
            ids=video_ids,
            directory_id=directory_id,
            target_root_id=target_root_id,
            preserve_subpath=preserve_subpath,
            target_subpath=target_subpath,
            request_id=request_id,
        )

    def submit_packs(
        self,
        *,
        pack_ids: list[str] | None,
        directory_id: str | None,
        target_root_id: str,
        preserve_subpath: bool,
        target_subpath: str | None,
        request_id: str,
    ) -> dict:
        return self._submit(
            kind="inbox_promote_packs",
            ids=pack_ids,
            directory_id=directory_id,
            target_root_id=target_root_id,
            preserve_subpath=preserve_subpath,
            target_subpath=target_subpath,
            request_id=request_id,
        )

    def _run(self, task_id: str):
        with self.db.write() as session:
            task = session.get(Task, task_id)
            if not task or task.status != "queued":
                return
            kind = task.kind
            result = dict(task.result)
            items = [dict(item) for item in result["items"]]
            target_root_id = result["target_root_id"]
            task.status = "running"
            task.phase = "promoting"

        processed = succeeded = failed = conflicts = 0
        interrupted = False

        for idx, item in enumerate(items):
            if self.stop.is_set():
                interrupted = True
                break
            try:
                if kind == "inbox_promote_videos":
                    outcome, error = self._promote_video(item, target_root_id)
                else:
                    outcome, error = self._promote_pack(item, target_root_id)
            except LibraryError as exc:
                outcome, error = "failed", exc.code
            except OSError:
                outcome, error = "failed", "io_error"
            items[idx] = {**item, "outcome": outcome, "error": error}
            processed += 1
            if outcome == "succeeded":
                succeeded += 1
            elif outcome == "conflict":
                conflicts += 1
                failed += 1
            else:
                failed += 1
            with self.db.write() as session:
                task = session.get(Task, task_id)
                if task:
                    task.result = {
                        **result,
                        "processed": processed,
                        "succeeded": succeeded,
                        "failed": failed,
                        "conflicts": conflicts,
                        "items": list(items),
                    }

        with self.db.write() as session:
            task = session.get(Task, task_id)
            if not task:
                return
            task.result = {
                **result,
                "processed": processed,
                "succeeded": succeeded,
                "failed": failed,
                "conflicts": conflicts,
                "items": list(items),
            }
            task.finished_at = time.time()
            if interrupted:
                task.status = "interrupted"
                task.phase = "interrupted"
            elif result["total"] > 0 and succeeded == 0:
                task.status = "failed"
                task.phase = "completed"
                task.error = (
                    "destination_exists" if conflicts == result["total"] else "promote_failed"
                )
            else:
                task.status = "completed"
                task.phase = "completed"

    def _ensure_ancestors(self, session, root_path: Path, folder: Path, root_id: str):
        if not beneath(folder, root_path):
            return
        parts = folder.relative_to(root_path).parts
        current = root_path
        self.catalog.ensure_directory(session, current, root_id)
        for part in parts:
            current = current / part
            self.catalog.ensure_directory(session, current, root_id)

    def _promote_video(self, item: dict, target_root_id: str) -> tuple[str, str | None]:
        source = Path(item["source_path"])
        dest = Path(item["destination_path"])
        src_st = file_stat(source)
        if not src_st or not stat.S_ISREG(src_st.st_mode):
            return "failed", "source_missing"
        if file_stat(dest) is not None:
            return "conflict", "destination_exists"
        with self.db.read() as session:
            existing = session.scalar(
                select(Video.id).where(Video.location_key == str(dest), Video.id != item["id"])
            )
            if existing:
                return "conflict", "destination_exists"

        with make_directory(dest.parent):
            pass
        try:
            rename_new(source, dest)
        except OSError as error:
            if error.errno in (errno.EEXIST, errno.ENOTEMPTY):
                return "conflict", "destination_exists"
            if error.errno != errno.EXDEV:
                raise
            conflict = _cross_device_move_file(source, dest, signature(src_st))
            if conflict:
                return "conflict", conflict

        new_sig = signature(os.stat(dest, follow_symlinks=False))
        with self.db.write() as session:
            video = session.get(Video, item["id"])
            target_root = session.get(Root, target_root_id)
            if not video or not target_root:
                return "failed", "video_not_found"
            all_roots = list(session.scalars(select(Root)))
            effective_root = (
                owner_for_path(str(dest), all_roots, "video", zone="library") or target_root
            )
            video.root_id = effective_root.id
            video.path = str(dest)
            video.location_key = str(dest)
            video.name = dest.name
            set_video_signature(video, new_sig)
            video.generation += 1
            touch_active_scan(session, video)
            self._ensure_ancestors(
                session, Path(effective_root.path), dest.parent, effective_root.id
            )
            refresh = session.get(Setting, "library_round_refresh")
            if refresh:
                refresh.value = "1"
            else:
                session.add(Setting(key="library_round_refresh", value="1"))
        return "succeeded", None

    def _promote_pack(self, item: dict, target_root_id: str) -> tuple[str, str | None]:
        source_dir = Path(item["source_path"])
        dest_dir = Path(item["destination_path"])
        src_st = file_stat(source_dir)
        if not src_st or not stat.S_ISDIR(src_st.st_mode):
            return "failed", "source_missing"
        if file_stat(dest_dir) is not None:
            return "conflict", "destination_exists"
        with self.db.read() as session:
            existing = session.scalar(
                select(ImagePack.id).where(
                    ImagePack.location_key == str(dest_dir), ImagePack.id != item["id"]
                )
            )
            if existing:
                return "conflict", "destination_exists"

        with make_directory(dest_dir.parent):
            pass
        try:
            rename_new(source_dir, dest_dir)
        except OSError as error:
            if error.errno in (errno.EEXIST, errno.ENOTEMPTY):
                return "conflict", "destination_exists"
            if error.errno != errno.EXDEV:
                raise
            conflict = _cross_device_move_dir(source_dir, dest_dir)
            if conflict:
                return "conflict", conflict

        with open_directory(dest_dir) as folder_fd:
            stamp = directory_stamp(folder_fd)
        with self.db.write() as session:
            pack = session.get(ImagePack, item["id"])
            if not pack:
                return "failed", "pack_not_found"
            pack.root_id = target_root_id
            pack.path = str(dest_dir)
            pack.location_key = str(dest_dir)
            pack.name = dest_dir.name
            pack.device = stamp[0]
            pack.inode = stamp[1]
            pack.directory_signature = stamp
            pack.generation += 1
            pack.content_version += 1
            pages = list(session.scalars(select(PackPage).where(PackPage.pack_id == pack.id)))
            for page in pages:
                new_page_path = dest_dir / page.relative_path
                page.path = str(new_page_path)
                if file_stat(new_page_path) is not None:
                    try:
                        with open_regular(new_page_path) as pfd:
                            page.signature = list(signature(os.fstat(pfd)))
                    except OSError:
                        pass
        return "succeeded", None
