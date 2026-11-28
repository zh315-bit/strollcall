"""Invite endpoints (DEV_DOC section 7). Accepting starts planning; there is no separate plan call."""

from datetime import datetime
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Header, HTTPException, Response
from pydantic import BaseModel, Field

from app.api.coverage import outside_message
from app.models.schemas import WalkIntent, WalkOptions
from app.services import invites

router = APIRouter(prefix="/api/invites", tags=["invites"])


class LatLon(BaseModel):
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)


class CreateInviteRequest(BaseModel):
    a_intent: WalkIntent
    a_origin: LatLon
    a_text: str = Field(default="", max_length=500)
    pass_by_ids: list[str] = Field(default=[], max_length=3)  # "Add to my wish" from Near you: soft
    a_options: WalkOptions = WalkOptions()  # "More options", for A's side (no route shape for two)


class CreateInviteResponse(BaseModel):
    token: str
    invite_path: str
    a_key: str  # A's private key: polling with it shows A's own full leg; never share it
    expires_at: datetime
    view: invites.InviteView


class AcceptRequest(BaseModel):
    b_origin: LatLon
    b_text: str = Field(default="", max_length=500)


class AcceptResponse(BaseModel):
    b_key: str
    view: invites.InviteView


class ConfirmRequest(BaseModel):
    key: str
    candidate_id: str | None = None  # default: the top candidate


def _raise(e: invites.InviteError):
    raise HTTPException(status_code=e.status, detail=e.message)


@router.post("", status_code=201)
def create_invite(req: CreateInviteRequest) -> CreateInviteResponse:
    if msg := outside_message((req.a_origin.lat, req.a_origin.lon)):
        raise HTTPException(status_code=422, detail=msg)
    from app.core.config import get_settings, reasoning_override

    reasoning_override.set(get_settings().accept_reasoning_effort)  # A is waiting for the link
    invite, a_key = invites.create(req.a_intent, (req.a_origin.lat, req.a_origin.lon), req.a_text, req.pass_by_ids,
                                   req.a_options)
    return CreateInviteResponse(token=invite.token, invite_path=f"/i/{invite.token}", a_key=a_key,
                                expires_at=invite.expires_at, view=invites.view(invite.token, a_key))


@router.get("/{token}")
def get_invite(token: str, x_invite_key: str | None = Header(default=None)) -> invites.InviteView:
    """The owner key travels in the X-Invite-Key header, never in the URL (URLs end up in access logs)."""
    v = invites.view(token, x_invite_key)
    if v is None:
        raise HTTPException(status_code=404, detail="invite not found")
    return v


@router.post("/{token}/accept")
def accept_invite(token: str, req: AcceptRequest, background: BackgroundTasks) -> AcceptResponse:
    if msg := outside_message((req.b_origin.lat, req.b_origin.lon)):
        raise HTTPException(status_code=422, detail=msg)
    try:
        b_key = invites.accept(token, (req.b_origin.lat, req.b_origin.lon), req.b_text)
    except invites.InviteError as e:
        _raise(e)
    background.add_task(invites.run_planning, token)
    return AcceptResponse(b_key=b_key, view=invites.view(token, b_key))


class AdoptDurationRequest(BaseModel):
    key: str
    duration_min: int = Field(ge=15, le=60)


@router.post("/{token}/adopt-duration")
def adopt_duration(token: str, req: AdoptDurationRequest) -> invites.InviteView:
    try:
        invites.adopt_longer_walk(token, req.key, req.duration_min)
    except invites.InviteError as e:
        _raise(e)
    return invites.view(token, req.key)


@router.post("/{token}/confirm")
def confirm_invite(token: str, req: ConfirmRequest) -> invites.InviteView:
    try:
        invites.confirm(token, req.key, req.candidate_id)
    except invites.InviteError as e:
        _raise(e)
    return invites.view(token, req.key)


class MeetupCheckin(BaseModel):
    candidate_id: str
    state: Literal["departed", "arrived"]


@router.get("/{token}/meetup-status")
def get_meetup_status(token: str, response: Response, x_invite_key: str | None = Header(default=None)):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return invites.meetup_status(token, x_invite_key)
    except invites.InviteError as e:
        _raise(e)


@router.post("/{token}/meetup-status")
def share_meetup_status(token: str, req: MeetupCheckin, x_invite_key: str | None = Header(default=None)):
    try:
        return invites.meetup_status(token, x_invite_key, req.candidate_id, req.state)
    except invites.InviteError as e:
        _raise(e)


class FeedbackRequest(invites.Feedback):
    key: str
    consent: bool = False


@router.post("/{token}/feedback", status_code=204)
def give_feedback(token: str, req: FeedbackRequest) -> Response:
    try:
        invites.give_feedback(token, req.key, req.consent,
                              invites.Feedback(**req.model_dump(exclude={"key", "consent"})))
    except invites.InviteError as e:
        _raise(e)
    return Response(status_code=204)


class RecapResponse(BaseModel):
    recap_path: str


@router.post("/{token}/recap", status_code=201)
def share_recap(token: str, req: invites.RecapRequest) -> RecapResponse:
    try:
        recap_id = invites.make_recap(token, req)
    except invites.InviteError as e:
        _raise(e)
    return RecapResponse(recap_path=f"/r/{recap_id}")


recaps = APIRouter(prefix="/api/recaps", tags=["recaps"])


@recaps.get("/{recap_id}")
def get_recap(recap_id: str) -> dict:
    data = invites.get_recap(recap_id)
    if data is None:
        raise HTTPException(status_code=404, detail="this recap does not exist or has expired")
    return data
