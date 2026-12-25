"""Authenticated endpoints for promoting media from inbox roots into library roots."""

from typing import Annotated

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator

Identity = Annotated[str, Field(min_length=1, max_length=128)]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class PromoteBase(Input):
    request_id: Identity
    directory_id: Identity | None = None
    target_root_id: Identity
    preserve_subpath: bool = True
    target_subpath: str | None = Field(default=None, max_length=1024)


class PromoteVideos(PromoteBase):
    video_ids: list[Identity] | None = Field(default=None, min_length=1, max_length=1000)

    @model_validator(mode="after")
    def exactly_one_source(self):
        if bool(self.video_ids) == bool(self.directory_id):
            raise ValueError("Specify either video_ids or directory_id")
        return self


class PromotePacks(PromoteBase):
    pack_ids: list[Identity] | None = Field(default=None, min_length=1, max_length=1000)

    @model_validator(mode="after")
    def exactly_one_source(self):
        if bool(self.pack_ids) == bool(self.directory_id):
            raise ValueError("Specify either pack_ids or directory_id")
        return self


def router(auth_required):
    api = APIRouter(prefix="/api/v1/inbox", dependencies=auth_required)

    @api.post("/promote-videos", status_code=202)
    def promote_videos(body: PromoteVideos, request: Request):
        return request.app.state.inbox_promote.submit_videos(
            video_ids=body.video_ids,
            directory_id=body.directory_id,
            target_root_id=body.target_root_id,
            preserve_subpath=body.preserve_subpath,
            target_subpath=body.target_subpath,
            request_id=body.request_id,
        )

    @api.post("/promote-packs", status_code=202)
    def promote_packs(body: PromotePacks, request: Request):
        return request.app.state.inbox_promote.submit_packs(
            pack_ids=body.pack_ids,
            directory_id=body.directory_id,
            target_root_id=body.target_root_id,
            preserve_subpath=body.preserve_subpath,
            target_subpath=body.target_subpath,
            request_id=body.request_id,
        )

    @api.get("/promote-requests/{request_id}")
    def promote_receipt(request_id: str, request: Request):
        return request.app.state.inbox_promote.receipt(request_id)

    return api
