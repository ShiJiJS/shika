import sqlite3
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, Header, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator
from sqlalchemy import select
from starlette.concurrency import run_in_threadpool

from .authority import HEADER as EPOCH_HEADER
from .authority import Authority
from .backups import Backups
from .catalog import Catalog
from .config import Settings
from .db import Database
from .errors import LibraryError
from .file_operations import FileOperations
from .file_state import reserved_video_ids
from .images import ImageStreams
from .inbox_promote import InboxPromote
from .inbox_promote_api import router as inbox_promote_router
from .library_state import library_state
from .maintenance_tasks import router as maintenance_tasks_router
from .management_backup_api import router as management_backup_router
from .management_history_api import router as management_history_router
from .metadata_cleanup import forget_missing
from .models import FileOperation, RequestRecord, Root, Setting, Video, uid
from .pack_api import router as pack_router
from .pack_directory_delete import PackDirectoryDelete
from .pack_missing import PackMissing
from .pack_operations import PackOperations
from .pack_operations_api import router as pack_operations_router
from .pack_purge import PackPurge
from .pack_purge_plans import PackPurgePlans
from .pack_restore_plans import PackRestorePlans
from .pack_tags import PackTags
from .pack_title_order import title_order_available
from .packs import Packs
from .playback import Playback
from .playback_defaults import PlaybackDefaults
from .reading import Reading
from .reading_api import router as reading_router
from .scanner import Scanner
from .security import Authentication
from .streaming import MediaStreams
from .tags import Tags


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Login(Input):
    passphrase: SecretStr = Field(min_length=1, max_length=1024)


class SetupPassphrase(Input):
    passphrase: SecretStr = Field(min_length=8, max_length=1024)


class ChangePassphrase(Input):
    current_passphrase: SecretStr = Field(min_length=1, max_length=1024)
    new_passphrase: SecretStr = Field(min_length=8, max_length=1024)


class RootInput(Input):
    kind: Literal["video", "pack"] | None = None
    zone: Literal["library", "inbox"] | None = None
    enabled: bool | None = None
    name: str = Field(min_length=1, max_length=100)
    path: str = Field(min_length=1, max_length=4096)


class PlaybackScope(Input):
    directory_id: str | None = Field(default=None, min_length=1, max_length=128)
    orientation: Literal["portrait", "landscape"] | None = None
    duration: Literal["short", "long"] | None = None
    file_type: str | None = Field(default=None, max_length=16)
    tag_ids: list[str] = Field(default_factory=list, max_length=256)
    search: str = Field(default="", max_length=200)
    zone: Literal["library", "inbox"] = "library"


class RoundInput(Input):
    request_id: str = Field(min_length=1, max_length=128)
    order: Literal["random", "sequential"] = "random"
    scope: PlaybackScope = Field(default_factory=PlaybackScope)
    anchor_video_id: str | None = None
    membership: Literal["legacy", "fixed"] = "legacy"
    source: Literal["library", "tags", "recent"] = "library"
    sort: Literal["path", "name", "newest", "recent"] = "path"
    name_locale: Literal["zh-CN"] | None = None

    @model_validator(mode="after")
    def compatible_context(self):
        if self.membership == "legacy" and (
            self.scope.search or self.source != "library" or self.sort != "path" or self.name_locale
        ):
            raise ValueError("Entry search/source/sort require fixed membership")
        if self.sort == "recent" and self.source != "recent":
            raise ValueError("Recent sorting requires the recent source")
        if self.name_locale and self.sort != "name":
            raise ValueError("Name locale requires name sorting")
        return self


def localized_video_sort(sort, name_locale):
    if name_locale and sort != "name":
        raise LibraryError("invalid_sort", "中文名称排序仅适用于名称顺序", 422)
    return "name_zh" if name_locale else sort


class PlaybackDefaultsInput(Input):
    request_id: str = Field(min_length=1, max_length=128)
    expected_revision: int = Field(ge=0)
    order: Literal["random", "sequential"]


class OrderInput(Input):
    request_id: str = Field(min_length=1, max_length=128)
    expected_revision: int = Field(ge=0)
    order: Literal["random", "sequential"]
    restart: bool = False


class OpenedInput(Input):
    request_id: str = Field(min_length=1, max_length=128)
    expected_revision: int = Field(ge=0)
    video_id: str = Field(min_length=1, max_length=128)


class PositionInput(Input):
    expected_revision: int = Field(ge=0)
    video_id: str | None = Field(default=None, min_length=1, max_length=128)
    finish: bool = False

    @model_validator(mode="after")
    def exactly_one_action(self):
        if bool(self.video_id) == self.finish:
            raise ValueError("Specify either video_id or finish")
        return self


class WriteInput(Input):
    request_id: str = Field(min_length=1, max_length=128)


class TagInput(WriteInput):
    name: str = Field(min_length=1, max_length=100)


class TagAssignment(WriteInput):
    video_ids: list[Annotated[str, Field(min_length=1, max_length=128)]] = Field(
        min_length=1, max_length=1000
    )
    tag_ids: list[Annotated[str, Field(min_length=1, max_length=128)]] = Field(
        default_factory=list, max_length=256
    )
    mode: Literal["add", "remove", "replace"] = "add"


class PackTagAssignment(WriteInput):
    pack_ids: list[Annotated[str, Field(min_length=1, max_length=128)]] = Field(
        min_length=1, max_length=1000
    )
    tag_ids: list[Annotated[str, Field(min_length=1, max_length=128)]] = Field(
        default_factory=list, max_length=256
    )
    mode: Literal["add", "remove", "replace"] = "add"


class PackTagResponse(BaseModel):
    id: str
    name: str
    kind: Literal["pack"] = "pack"


class PackTagCount(PackTagResponse):
    pack_count: int


class PackTagPage(BaseModel):
    items: list[PackTagCount]
    total: int
    offset: int
    limit: int


class DeleteInput(WriteInput):
    video_ids: list[Annotated[str, Field(min_length=1, max_length=128)]] = Field(
        min_length=1, max_length=1000
    )


class TrashInput(WriteInput):
    trash_ids: list[Annotated[str, Field(min_length=1, max_length=128)]] = Field(
        min_length=1, max_length=1000
    )


class PermanentInput(TrashInput):
    confirmed: Literal[True]


class ForgetMissingInput(WriteInput):
    confirmed: Literal[True]


class RestoreInput(WriteInput):
    preview_id: str = Field(min_length=1, max_length=128)
    root_mapping: dict[str, str | None] = Field(max_length=256)
    confirmed: Literal[True]


class ScanInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    root_id: str | None = Field(default=None, min_length=1, max_length=128)


def create_app(settings: Settings | None = None, file_fault_hook=None, backup_fault_hook=None):
    @asynccontextmanager
    async def lifespan(app):
        configured = settings or Settings.from_env()
        db = Database(configured.data_dir)
        db.migrate()
        # Private startup recovery may initialize authentication and scanners
        # before the backup executor resumes the durable reservation. HTTP is
        # not served until this bootstrap owner has been relinquished below.
        db.maintenance_owner = threading.get_ident()
        auth = Authentication(db, configured)
        catalog = Catalog(db, configured)
        scanner = Scanner(db, configured, catalog)
        app.state.settings, app.state.db, app.state.auth = configured, db, auth
        app.state.catalog, app.state.scanner = catalog, scanner
        app.state.streams = MediaStreams(db, configured)
        app.state.playback = Playback(db, catalog, app.state.streams)
        app.state.playback_defaults = PlaybackDefaults(db)
        app.state.tags = Tags(db, app.state.playback)
        app.state.pack_tags = PackTags(db)
        app.state.packs, app.state.images = Packs(db), ImageStreams(db, configured)
        app.state.reading = Reading(db, app.state.packs)
        app.state.pack_files = PackOperations(db, app.state.packs, app.state.reading)
        app.state.pack_purge_plans = PackPurgePlans(db, configured)
        app.state.pack_purge = PackPurge(
            app.state.pack_files, app.state.pack_purge_plans, configured
        )
        app.state.pack_files.purge = app.state.pack_purge
        app.state.pack_files.directory_delete = PackDirectoryDelete(
            app.state.pack_files, configured
        )
        app.state.pack_restore_plans = PackRestorePlans(app.state.pack_files)
        app.state.pack_missing = PackMissing(db)
        app.state.files = FileOperations(
            db, configured, catalog, app.state.playback, file_fault_hook
        )
        app.state.inbox_promote = InboxPromote(db, configured, catalog, app.state.packs)
        app.state.backups = Backups(db, configured, scanner, app.state.files, backup_fault_hook)
        app.state.login_attempts = {}
        app.state.login_lock = threading.Lock()

        def start_regular():
            app.state.files.start()
            app.state.pack_files.start()
            app.state.pack_restore_plans.start()
            app.state.pack_purge_plans.start()
            app.state.pack_missing.start()
            scanner.start()

        app.state.backups.start(start_regular)
        if db.maintenance_owner == threading.get_ident():
            db.maintenance_owner = None
        try:
            yield
        finally:
            app.state.backups.close()
            scanner.close()
            app.state.inbox_promote.close()
            app.state.files.close()
            app.state.pack_restore_plans.close()
            app.state.pack_missing.close()
            app.state.pack_files.close()
            app.state.pack_purge_plans.close()
            db.close()

    app = FastAPI(title="拾刻 · shika", version="1.0.1", lifespan=lifespan)

    @app.exception_handler(LibraryError)
    async def library_error(_request, error):
        return JSONResponse(
            {"error": {"code": error.code, "message": error.message}},
            status_code=error.status,
            headers={"WWW-Authenticate": "Bearer"} if error.status == 401 else None,
        )

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request, error):
        # Validation errors may contain the original password/body by default.
        return JSONResponse(
            {
                "error": {
                    "code": "invalid_request",
                    "message": "请求参数格式不正确",
                    "fields": [".".join(map(str, e["loc"])) for e in error.errors()],
                }
            },
            status_code=422,
        )

    @app.middleware("http")
    async def authority_header(request, call_next):
        response = await call_next(request)
        if getattr(request.state, "authenticated", False):

            def current():
                with request.app.state.db.read() as session:
                    return Authority.current(session)

            response.headers[EPOCH_HEADER] = await run_in_threadpool(current)
        return response

    async def authorized(
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
        management_epoch: Annotated[
            str | None,
            Header(alias=EPOCH_HEADER, min_length=32, max_length=32, pattern=r"^[a-f0-9]{32}$"),
        ] = None,
    ):
        principal = await run_in_threadpool(request.app.state.auth.authenticate, authorization)
        request.state.authenticated = True
        if len(request.headers.getlist(EPOCH_HEADER)) > 1:
            raise LibraryError("invalid_management_epoch", "管理数据代次请求头重复", 422)
        # Revoking one's own token is independent of media generation. It never
        # authorizes a media write or clears another connection's session.
        if request.method == "DELETE" and request.url.path == "/api/v1/auth/session":
            yield principal.digest
            return
        with request.app.state.db.authority.bind(principal, management_epoch):
            if request.method not in {"GET", "HEAD", "OPTIONS"}:
                await run_in_threadpool(request.app.state.db.check_authority)
            yield principal.digest

    auth_required = [Depends(authorized)]
    app.include_router(pack_router(auth_required))
    app.include_router(reading_router(auth_required))
    app.include_router(pack_operations_router(auth_required))
    app.include_router(maintenance_tasks_router(auth_required))
    app.include_router(inbox_promote_router(auth_required))
    app.include_router(management_backup_router(auth_required))
    app.include_router(management_history_router(auth_required))

    @app.get("/health")
    def health():
        return {"status": "ok", "api_version": 1}

    def check_login_rate(request):
        state = request.app.state
        address = request.client.host if request.client else "local"
        # Bounded, expiring per-address attempts; nothing logs the supplied secret.
        now = time.monotonic()
        with state.login_lock:
            state.login_attempts = {
                key: values
                for key, values in state.login_attempts.items()
                if values and now - values[-1] < 60
            }
            attempts = [t for t in state.login_attempts.get(address, []) if now - t < 60]
            if len(attempts) >= 10 or len(state.login_attempts) > 1000:
                raise LibraryError("login_rate_limited", "尝试过于频繁，请稍后重试", 429)
            attempts.append(now)
            state.login_attempts[address] = attempts

    @app.get("/api/v1/auth/status")
    def authentication_status(request: Request):
        return {"initialized": request.app.state.auth.initialized()}

    @app.post("/api/v1/auth/setup", status_code=201)
    def setup_passphrase(body: SetupPassphrase, request: Request):
        check_login_rate(request)
        return request.app.state.auth.setup(body.passphrase.get_secret_value())

    @app.post("/api/v1/auth/passphrase", dependencies=auth_required)
    def change_passphrase(body: ChangePassphrase, request: Request):
        check_login_rate(request)
        return request.app.state.auth.change(
            body.current_passphrase.get_secret_value(), body.new_passphrase.get_secret_value()
        )

    @app.post("/api/v1/auth/login")
    def login(body: Login, request: Request):
        check_login_rate(request)
        state = request.app.state
        return state.auth.login(body.passphrase.get_secret_value())

    @app.delete("/api/v1/auth/session", status_code=204)
    def revoke(request: Request, digest=Depends(authorized)):
        request.app.state.auth.revoke(digest)

    @app.get("/api/v1/info", dependencies=auth_required)
    def info(request: Request):
        with request.app.state.db.read() as session:
            server_id = session.get(Setting, "server_id").value
            epoch = Authority.current(session)
            history = session.get(Setting, "management_history_ref")
            history_available = bool(history and history.value)
        return {
            "server_id": server_id,
            "api_version": 1,
            "sqlite_version": sqlite3.sqlite_version,
            "schema_version": "0015",
            "management_epoch": epoch,
            "management_history_available": history_available,
            "management_backups": {
                "versions": [1, 2],
                "max_bytes": request.app.state.settings.backup_max_bytes,
                "max_roots": 256,
            },
            "capabilities": [
                "credential_management",
                "typed_roots",
                "root_zones",
                "inbox_promote",
                "root_scan_progress",
                "scoped_scans",
                "media_catalog_counts",
                *(["pack_presentation"] if title_order_available() else []),
                *(["video_name_order"] if title_order_available() else []),
                "pack_tags",
                "image_packs",
                "fixed_video_sessions",
                "versioned_video_queue",
                "video_entry_anchors",
                "catalog_selection",
                "pack_tag_names",
                "pack_entry_anchors",
                "pack_reading_sessions",
                "pack_logical_trash",
                "pack_reader_cleanup",
                "pack_purge_preview",
                "pack_directory_delete",
                "pack_permanent_delete",
                "maintenance_tasks",
                "pack_restore_plans",
                "managed_playback_defaults",
                "pack_missing_cleanup",
                "management_authority",
                "management_history",
                "management_purge_history",
                "backup_v2",
            ],
        }

    @app.get("/api/v1/playback-defaults", dependencies=auth_required)
    def playback_defaults(request: Request):
        return request.app.state.playback_defaults.read()

    @app.patch("/api/v1/playback-defaults", dependencies=auth_required)
    def set_playback_defaults(body: PlaybackDefaultsInput, request: Request):
        return request.app.state.playback_defaults.write(**body.model_dump())

    @app.get("/api/v1/playback-default-requests/{request_id}", dependencies=auth_required)
    def playback_default_receipt(request_id: str, request: Request):
        return request.app.state.playback_defaults.receipt(request_id)

    @app.get("/api/v1/mounts", dependencies=auth_required)
    def mounts(request: Request):
        return {
            "items": [
                {"id": m.id, "name": m.name, "path": str(m.path)}
                for m in request.app.state.settings.mounts
            ]
        }

    @app.get("/api/v1/roots", dependencies=auth_required)
    def roots(request: Request):
        return {"items": request.app.state.catalog.roots()}

    @app.get("/api/v1/library-state", dependencies=auth_required)
    def preparation(request: Request, zone: Literal["library", "inbox"] = "library"):
        return library_state(request.app.state.db, zone=zone)

    def save_root(body, request, root_id=None):
        scanner = request.app.state.scanner
        with scanner.lock:
            if scanner.future and not scanner.future.done():
                raise LibraryError("scan_busy", "扫描进行中，请完成后再修改媒体目录")
            with request.app.state.db.read() as session:
                if session.scalar(
                    select(Video.id).where(Video.id.in_(reserved_video_ids())).limit(1)
                ):
                    raise LibraryError("operation_busy", "文件操作进行中，请完成后再修改媒体目录")
            return request.app.state.catalog.save_root(
                body.name,
                body.path,
                root_id,
                kind=body.kind,
                enabled=body.enabled,
                zone=body.zone,
            )

    @app.post("/api/v1/roots", dependencies=auth_required, status_code=201)
    def add_root(body: RootInput, request: Request):
        return save_root(body, request)

    @app.put("/api/v1/roots/{root_id}", dependencies=auth_required)
    def edit_root(root_id: str, body: RootInput, request: Request):
        return save_root(body, request, root_id)

    @app.get("/api/v1/directories", dependencies=auth_required)
    def directories(
        request: Request,
        parent_id: str | None = None,
        kind: Literal["video", "pack"] = "video",
        zone: Literal["library", "inbox"] = "library",
        offset: Annotated[int, Query(ge=0)] = 0,
        limit: Annotated[int | None, Query(ge=1, le=200)] = None,
    ):
        return request.app.state.catalog.directories(
            parent_id, kind, zone=zone, offset=offset, limit=limit
        )

    @app.get("/api/v1/directories/resolve", dependencies=auth_required)
    def resolve_directory(
        request: Request,
        path: Annotated[str, Query(min_length=1, max_length=4096)],
        kind: Literal["video", "pack"] = "video",
        zone: Literal["library", "inbox"] | None = None,
    ):
        return request.app.state.catalog.directory(path=path, kind=kind, zone=zone)

    @app.get("/api/v1/directories/{directory_id}", dependencies=auth_required)
    def directory(
        directory_id: str,
        request: Request,
        kind: Literal["video", "pack"] = "video",
        zone: Literal["library", "inbox"] | None = None,
    ):
        return request.app.state.catalog.directory(directory_id=directory_id, kind=kind, zone=zone)

    @app.get("/api/v1/pack-tags", dependencies=auth_required, response_model=PackTagPage)
    def pack_tags(
        request: Request,
        search: Annotated[str, Query(max_length=200)] = "",
        offset: Annotated[int, Query(ge=0)] = 0,
        limit: Annotated[int, Query(ge=1, le=200)] = 50,
        zone: Literal["library", "inbox"] = "library",
    ):
        return request.app.state.pack_tags.list(search, offset, limit, zone=zone)

    @app.get("/api/v1/pack-tags/resolve", dependencies=auth_required)
    def resolve_pack_tags(
        request: Request,
        tag_ids: Annotated[list[str], Query(min_length=1, max_length=256)],
    ):
        return request.app.state.pack_tags.resolve(tag_ids)

    @app.post(
        "/api/v1/pack-tags",
        dependencies=auth_required,
        status_code=201,
        response_model=PackTagResponse,
    )
    def create_pack_tag(body: TagInput, request: Request):
        return request.app.state.pack_tags.create(body.name, body.request_id)

    @app.patch(
        "/api/v1/pack-tags/{tag_id}", dependencies=auth_required, response_model=PackTagResponse
    )
    def rename_pack_tag(tag_id: str, body: TagInput, request: Request):
        return request.app.state.pack_tags.rename(tag_id, body.name, body.request_id)

    @app.delete("/api/v1/pack-tags/{tag_id}", dependencies=auth_required)
    def delete_pack_tag(tag_id: str, body: WriteInput, request: Request):
        return request.app.state.pack_tags.delete(tag_id, body.request_id)

    @app.patch("/api/v1/pack-tag-links", dependencies=auth_required)
    def assign_pack_tags(body: PackTagAssignment, request: Request):
        return request.app.state.pack_tags.assign(
            body.pack_ids, body.tag_ids, body.mode, body.request_id
        )

    @app.post("/api/v1/scans", dependencies=auth_required, status_code=202)
    def scan(request: Request, body: ScanInput | None = None):
        return request.app.state.scanner.submit(body.root_id if body else None)

    @app.get("/api/v1/tasks/{task_id}", dependencies=auth_required)
    def task(task_id: str, request: Request):
        return request.app.state.scanner.task(task_id)

    @app.get("/api/v1/tasks", dependencies=auth_required)
    def tasks(request: Request, limit: Annotated[int, Query(ge=1, le=100)] = 20):
        return {"items": request.app.state.scanner.tasks(limit)}

    @app.get("/api/v1/videos", dependencies=auth_required)
    def videos(
        request: Request,
        offset: Annotated[int, Query(ge=0)] = 0,
        limit: Annotated[int, Query(ge=1, le=200)] = 50,
        directory_id: str | None = None,
        status: Literal["available", "missing", "trash"] = "available",
        search: Annotated[str, Query(max_length=200)] = "",
        orientation: Literal["portrait", "landscape"] | None = None,
        duration: Literal["short", "long"] | None = None,
        file_type: Annotated[str | None, Query(max_length=16)] = None,
        tag_ids: Annotated[list[str] | None, Query(max_length=256)] = None,
        source: Literal["library", "tags", "recent"] = "library",
        sort: Literal["path", "name", "newest", "recent"] = "path",
        name_locale: Literal["zh-CN"] | None = None,
        anchor_ids: Annotated[list[str] | None, Query(max_length=16)] = None,
        zone: Literal["library", "inbox"] = "library",
    ):
        return request.app.state.catalog.videos(
            offset=offset,
            limit=limit,
            directory_id=directory_id,
            status=status,
            search=search,
            orientation=orientation,
            duration=duration,
            file_type=file_type,
            tag_ids=tag_ids or (),
            source=source,
            sort=localized_video_sort(sort, name_locale),
            anchor_ids=anchor_ids or (),
            zone=zone,
        )

    @app.get("/api/v1/videos/selection", dependencies=auth_required)
    def video_selection(
        request: Request,
        directory_id: str | None = None,
        search: Annotated[str, Query(max_length=200)] = "",
        orientation: Literal["portrait", "landscape"] | None = None,
        duration: Literal["short", "long"] | None = None,
        file_type: Annotated[str | None, Query(max_length=16)] = None,
        tag_ids: Annotated[list[str] | None, Query(max_length=256)] = None,
        source: Literal["library", "tags", "recent"] = "library",
        sort: Literal["path", "name", "newest", "recent"] = "path",
        name_locale: Literal["zh-CN"] | None = None,
        zone: Literal["library", "inbox"] = "library",
    ):
        return request.app.state.catalog.selection(
            directory_id=directory_id,
            search=search,
            orientation=orientation,
            duration=duration,
            file_type=file_type,
            tag_ids=tag_ids or (),
            source=source,
            sort=localized_video_sort(sort, name_locale),
            zone=zone,
        )

    @app.get("/api/v1/videos/{video_id}/thumbnail", dependencies=auth_required)
    def thumbnail(video_id: str, request: Request):
        state = request.app.state
        with state.db.read() as session:
            video = session.get(Video, video_id)
            if not video or not video.thumbnail:
                raise LibraryError("video_not_found", "视频缩略图不存在", 404)
            root = session.get(Root, video.root_id)
            if not root.available:
                raise LibraryError("root_unavailable", "媒体目录暂不可用")
            path = state.settings.data_dir / "thumbnails" / Path(video.thumbnail).name
        if not path.is_file():
            raise LibraryError("thumbnail_unavailable", "缩略图尚未生成，请刷新")
        return FileResponse(
            path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=300"}
        )

    @app.get("/api/v1/videos/{video_id}/stream", dependencies=auth_required)
    @app.head(
        "/api/v1/videos/{video_id}/stream", dependencies=auth_required, include_in_schema=False
    )
    def stream(video_id: str, request: Request):
        return request.app.state.streams.response(video_id)

    @app.get("/api/v1/playback", dependencies=auth_required)
    def playback(request: Request, create: bool = True):
        return request.app.state.playback.current(create=create)

    @app.post("/api/v1/rounds", dependencies=auth_required, status_code=201)
    def create_round(body: RoundInput, request: Request):
        scope = body.scope.model_dump(exclude_none=True)
        if not scope["search"]:
            scope.pop("search")
        if scope.get("zone") == "library":
            scope.pop("zone")
        return request.app.state.playback.create(
            body.order,
            scope,
            body.anchor_video_id,
            body.request_id,
            membership=body.membership,
            source=body.source,
            sort=localized_video_sort(body.sort, body.name_locale),
        )

    @app.patch("/api/v1/rounds/{round_id}/order", dependencies=auth_required)
    def reorder(round_id: str, body: OrderInput, request: Request):
        return request.app.state.playback.reorder(
            round_id, body.order, body.expected_revision, body.request_id, restart=body.restart
        )

    @app.post("/api/v1/rounds/{round_id}/opened", dependencies=auth_required)
    def opened(round_id: str, body: OpenedInput, request: Request):
        return request.app.state.playback.opened(
            round_id, body.video_id, body.expected_revision, body.request_id
        )

    @app.get("/api/v1/recent", dependencies=auth_required)
    def recent(
        request: Request,
        kind: Literal["video", "pack"] = "video",
        zone: Literal["library", "inbox"] = "library",
        offset: Annotated[int, Query(ge=0)] = 0,
        limit: Annotated[int, Query(ge=1, le=200)] = 24,
    ):
        if kind == "pack":
            return request.app.state.packs.list(
                offset=offset, limit=limit, source="recent", sort="recent", zone=zone
            )
        return request.app.state.catalog.videos(
            offset=offset, limit=limit, source="recent", sort="recent", zone=zone
        )

    @app.patch("/api/v1/rounds/{round_id}/position", dependencies=auth_required)
    def position(round_id: str, body: PositionInput, request: Request):
        return request.app.state.playback.move(
            round_id, body.expected_revision, body.video_id, body.finish
        )

    @app.get("/api/v1/rounds/{round_id}/entries", dependencies=auth_required)
    def round_entries(
        round_id: str,
        request: Request,
        offset: Annotated[int, Query(ge=0)] = 0,
        limit: Annotated[int, Query(ge=1, le=200)] = 50,
        v: Annotated[int | None, Query(ge=0)] = None,
    ):
        return request.app.state.playback.entries(round_id, offset, limit, v)

    @app.get("/api/v1/tags", dependencies=auth_required)
    def tags(
        request: Request,
        search: Annotated[str, Query(max_length=200)] = "",
        offset: Annotated[int, Query(ge=0)] = 0,
        limit: Annotated[int, Query(ge=1, le=200)] = 200,
        zone: Literal["library", "inbox"] = "library",
    ):
        return request.app.state.tags.list(search, offset, limit, zone=zone)

    @app.post("/api/v1/tags", dependencies=auth_required, status_code=201)
    def create_tag(body: TagInput, request: Request):
        return request.app.state.tags.create(body.name, body.request_id)

    @app.patch("/api/v1/tags/{tag_id}", dependencies=auth_required)
    def rename_tag(tag_id: str, body: TagInput, request: Request):
        return request.app.state.tags.rename(tag_id, body.name, body.request_id)

    @app.delete("/api/v1/tags/{tag_id}", dependencies=auth_required)
    def delete_tag(tag_id: str, body: WriteInput, request: Request):
        return request.app.state.tags.delete(tag_id, body.request_id)

    @app.patch("/api/v1/video-tags", dependencies=auth_required)
    def assign_tags(body: TagAssignment, request: Request):
        return request.app.state.tags.assign(
            body.video_ids, body.tag_ids, body.mode, body.request_id
        )

    @app.get("/api/v1/trash", dependencies=auth_required)
    def trash(
        request: Request,
        offset: Annotated[int, Query(ge=0)] = 0,
        limit: Annotated[int, Query(ge=1, le=200)] = 50,
        zone: Literal["library", "inbox"] = "library",
    ):
        return request.app.state.files.trash(offset, limit, zone=zone)

    @app.post("/api/v1/backups", dependencies=auth_required, status_code=202)
    def export_backup(body: WriteInput, request: Request):
        task_id = request.app.state.backups.submit("backup_export", body.request_id)
        return request.app.state.scanner.task(task_id)

    @app.get("/api/v1/backups", dependencies=auth_required)
    def list_backups(request: Request, limit: Annotated[int, Query(ge=1, le=100)] = 20):
        return {"items": request.app.state.backups.exports(limit)}

    @app.get("/api/v1/backups/{backup_id}/download", dependencies=auth_required)
    def download_backup(backup_id: str, request: Request):
        path = request.app.state.backups.artifact(backup_id)
        return FileResponse(
            path, media_type="application/json", filename=f"shika-backup-{path.stem}.json"
        )

    @app.post("/api/v1/backup-imports", dependencies=auth_required, status_code=202)
    async def inspect_backup(
        request: Request,
        idempotency_key: Annotated[str | None, Header(min_length=1, max_length=128)] = None,
    ):
        maximum = request.app.state.settings.backup_max_bytes
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > maximum:
                raise LibraryError("backup_too_large", "备份超过当前大小限制", 413)
            body.extend(chunk)
        # JSON parsing and schema validation run in the bounded backup executor.
        task_id = await run_in_threadpool(
            request.app.state.backups.submit,
            "backup_inspect",
            idempotency_key or uid(),
            bytes(body),
        )
        return request.app.state.scanner.task(task_id)

    @app.post("/api/v1/backup-restores", dependencies=auth_required, status_code=202)
    def restore_backup(body: RestoreInput, request: Request):
        task_id = request.app.state.backups.submit_restore(
            body.preview_id, body.root_mapping, body.request_id
        )
        return request.app.state.scanner.task(task_id)

    @app.get("/api/v1/backup-requests/{kind}/{request_id}", dependencies=auth_required)
    def backup_request(
        kind: Literal["export", "inspect", "restore"], request_id: str, request: Request
    ):
        namespace = {
            "export": "backup.backup_export",
            "inspect": "backup.backup_inspect",
            "restore": "backup.restore",
        }[kind]
        with request.app.state.db.read() as session:
            record = session.get(RequestRecord, namespace + ":" + request_id)
            from .management_history import historical_receipt

            retired = (
                historical_receipt(session, "request_records", namespace + ":" + request_id)
                if not record
                else None
            )
            if not record and not retired:
                raise LibraryError("backup_request_not_found", "未查询到已受理的备份任务", 404)
            task_id = record.result["id"] if record else retired["record"]["result"]["id"]
        return request.app.state.scanner.task(task_id)

    def operation_task(request, operation_id):
        return request.app.state.scanner.task(operation_id)

    @app.post("/api/v1/videos/trash", dependencies=auth_required, status_code=202)
    def delete_videos(body: DeleteInput, request: Request):
        return operation_task(
            request, request.app.state.files.submit("trash", body.video_ids, body.request_id)
        )

    @app.post("/api/v1/trash/restore", dependencies=auth_required, status_code=202)
    def restore_trash(body: TrashInput, request: Request):
        return operation_task(
            request, request.app.state.files.submit("restore", body.trash_ids, body.request_id)
        )

    @app.post("/api/v1/videos/forget-missing", dependencies=auth_required)
    def forget_missing_videos(body: ForgetMissingInput, request: Request):
        return forget_missing(request.app.state.db, body.request_id)

    @app.post("/api/v1/packs/forget-missing", dependencies=auth_required, status_code=202)
    def forget_missing_packs(body: ForgetMissingInput, request: Request):
        return {
            **operation_task(request, request.app.state.pack_missing.submit(body.request_id)),
            "request_id": body.request_id,
        }

    @app.get("/api/v1/pack-missing-requests/{request_id}", dependencies=auth_required)
    def missing_pack_receipt(request_id: str, request: Request):
        return {
            **operation_task(request, request.app.state.pack_missing.receipt(request_id)),
            "request_id": request_id,
        }

    @app.post("/api/v1/trash/permanent", dependencies=auth_required, status_code=202)
    def permanent_trash(body: PermanentInput, request: Request):
        return operation_task(
            request, request.app.state.files.submit("permanent", body.trash_ids, body.request_id)
        )

    @app.post("/api/v1/operations/{operation_id}/undo", dependencies=auth_required, status_code=202)
    def undo_delete(operation_id: str, body: WriteInput, request: Request):
        return operation_task(
            request,
            request.app.state.files.submit("undo", [], body.request_id, undo_of=operation_id),
        )

    @app.post(
        "/api/v1/operations/{operation_id}/retry", dependencies=auth_required, status_code=202
    )
    def retry_operation(operation_id: str, body: WriteInput, request: Request):
        return operation_task(request, request.app.state.files.retry(operation_id, body.request_id))

    @app.get("/api/v1/operations/{operation_id}", dependencies=auth_required)
    def operation(operation_id: str, request: Request):
        with request.app.state.db.read() as session:
            if not session.get(FileOperation, operation_id):
                from .management_history import historical_operation

                if historical_operation(session, "file_operations", identity=operation_id) is None:
                    raise LibraryError("operation_not_found", "文件操作不存在", 404)
        return operation_task(request, operation_id)

    @app.get("/api/v1/file-requests/{request_id}", dependencies=auth_required)
    def file_request(request_id: str, request: Request):
        # Read-only reconciliation after a lost submit response. Never enqueue
        # a missing or historical command merely because a client reopened.
        with request.app.state.db.read() as session:
            operation = session.scalar(
                select(FileOperation).where(FileOperation.request_key == "files:" + request_id)
            )
            if operation:
                operation_id = operation.id
            else:
                from .management_history import historical_operation

                retired = historical_operation(
                    session, "file_operations", request_key="files:" + request_id
                )
                operation_id = retired["record"]["id"] if retired else None
            if not operation_id:
                raise LibraryError("operation_not_found", "未查询到已受理的文件操作", 404)
        return operation_task(request, operation_id)

    return app
