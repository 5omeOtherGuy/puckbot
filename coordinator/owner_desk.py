"""Serve owner decisions on a separate mutual-TLS listener. Never mount it under MCP."""

import asyncio
import json
import sqlite3
import ssl
from contextlib import closing, nullcontext
from dataclasses import asdict
from pathlib import Path
from typing import Annotated, Literal

import uvicorn
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter
from starlette.responses import JSONResponse, Response
from starlette.routing import Route, Router

from accounts import Draft, NotDelivered, Outbox
from calendar_delivery import CALENDAR, Appointment, Content
from slack_delivery import SlackRefused


class Desk(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_min_length=1)
    port: int = Field(ge=1024, le=65535)
    certificate: str
    private_key: str
    owner_ca: str


class Action(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, hide_input_in_errors=True)
    id: str
    thread: str


class Mail(Action):
    id: str = Field(min_length=1, max_length=128)
    subject: str = Field(max_length=512, pattern=r'^[^\r\n]*$')
    body: str = Field(max_length=12000)


class Send(Mail):
    action: Literal['send']
    remember: bool = False


class RequestMail(Mail):
    action: Literal['request_mail']
    account: str
    sender: str
    destination: str = Field(max_length=254)


class Discard(Action):
    action: Literal['discard']


class Answer(Action):
    action: Literal['choice', 'connect']
    choice: str


class Decision(Action):
    action: Literal['allow', 'deny', 'remember']
    tool: str


class SaveCalendar(Action):
    action: Literal['save_calendar']
    edits: list[Content] = Field(min_length=1, max_length=5)


class Revoke(Action):
    action: Literal['revoke']
    tool: str
    account: str


action = TypeAdapter(Annotated[Send | RequestMail | Discard | Answer | Decision | Revoke | SaveCalendar,
                               Field(discriminator='action')])


def cards(route):
    inbox = route.inbox
    for key, draft in inbox.box.pending().items():
        try:
            if inbox.box.provider is None:
                raise PermissionError
            inbox.box.verify(draft)
        except PermissionError:
            yield dict(kind='unavailable', id=key, sender=draft.sender)
        else:
            service = inbox.box.provider.identity(draft.account).service
            yield dict(kind='draft', id=key, service=service, **asdict(draft))
    for row in inbox.db.execute("SELECT id,original FROM drafts WHERE thread=? AND state='sending'", (inbox.thread,)):
        yield dict(kind='unconfirmed', id=row['id'], sender=json.loads(row['original'])['sender'])
    yield from inbox.review.unanswered()
    for key, tool, calls in inbox.review.pending():
        kind = 'calendar' if tool == CALENDAR else 'approval'
        yield dict(kind=kind, id=key, tool=tool, calls=calls)
    for tool, account, target in inbox.review.rules():
        yield dict(kind='rule', id=target, account=account, tool=tool)


def submit(box, decision):
    # Network I/O runs outside the webhook loop, with its own SQLite connection.
    with closing(sqlite3.connect(box.root / 'inbox.db')) as db:
        writer = Outbox(db, box.thread, box.root, box.provider)
        return writer.send(decision.id, subject=decision.subject, body=decision.body)


async def apply(inbox, decision):
    box, review = inbox.box, inbox.review
    if isinstance(decision, Mail):
        if not box.provider:
            raise PermissionError
        if isinstance(decision, RequestMail):
            # Only requests made on the owner listener may use a saved rule. MCP always drafts.
            box.select('email',decision.account)
            draft = Draft(decision.account, decision.sender, decision.destination, decision.subject, decision.body)
            box.verify(draft)
            mode = review.policy('Send email from ' + draft.sender, draft.destination, draft.account)
            if mode == 'block':
                raise PermissionError
            state = box.prepare(decision.id, draft)
            if mode != 'allow' or state != 'pending':
                return state
        else:
            row = box.get(decision.id)
            draft = Draft(**json.loads(row['original']))
            slack = box.provider.identity(draft.account).service == 'slack'
            if slack and (decision.remember or decision.subject or not decision.body.strip() or len(decision.body)>4000):
                raise PermissionError
            tool = 'Reply on Slack' if slack else 'Send email from ' + draft.sender
            mode = review.policy(tool, draft.destination, draft.account)
            if mode == 'block' or (decision.remember and draft.attachment):
                raise PermissionError
        receipt = await asyncio.to_thread(submit, box, decision)
        result = 'Sent from ' + receipt['sender'] + '.'
        if isinstance(decision, Send) and decision.remember and row['state'] == 'pending' and mode == 'ask':
            review.set_policy('Send email from ' + draft.sender, draft.destination, 'allow', draft.account)
            result += ' Rule saved.'
    elif isinstance(decision, Discard):
        if box.discard(decision.id) != 'declined':
            raise ValueError('Already submitted')
        result = 'Draft discarded.'
    elif isinstance(decision, Answer):
        if decision.action == 'connect':
            account = box.select('email', decision.choice)
            question = next((q for q in review.unanswered() if q['id']==decision.id and q['kind']=='connect'),None)
            if not question or not box.provider or decision.choice not in question['options']:
                raise PermissionError
            sender = question['options'][decision.choice]
            if sender != account['sender'] or sender != box.provider.identity(decision.choice).sender:
                raise PermissionError
            await asyncio.to_thread(box.provider.check_login, decision.choice)
        if not review.answer(decision.id, decision.action, decision.choice):
            raise ValueError('Already answered')
        result = 'Connection verified.' if decision.action == 'connect' else 'Answer recorded.'
    elif isinstance(decision, Revoke):
        review.revoke(decision.tool, decision.account, decision.id)
        return 'Rule removed.'
    elif isinstance(decision, SaveCalendar):
        calls = next((items for key, tool, items in review.pending() if key == decision.id and tool == CALENDAR), None)
        if not calls:
            raise ValueError('Request closed')
        account = calls[0]['account']
        calendar = inbox.calendars[account]
        sender = box.select('calendar', account)['sender']
        appointments = []
        for call, edit in zip(calls, decision.edits, strict=True):
            if call['account'] != account or call['calendar'] != sender or sender != calendar.name:
                raise PermissionError
            appointments.append(Appointment(target=call['target'], start=call['start'], end=call['end'], **edit.model_dump()))
        review.claim(decision.id, CALENDAR, calls, owner_click=True)
        receipts = None
        try:
            receipts = await asyncio.to_thread(calendar.save, account, appointments)
        finally:
            review.finish(decision.id, CALENDAR, receipts)
            inbox.resume_reviews()
        return f'Saved to {sender}.'
    else:
        if decision.tool == CALENDAR and decision.action != 'deny':
            raise PermissionError
        if not review.decide(decision.id, decision.tool, decision.action != 'deny', remember=decision.action == 'remember'):
            raise ValueError('Request closed')
        result = 'Decision recorded.'
    inbox.resume_reviews()
    return result


class OwnerServer(uvicorn.Server):
    def capture_signals(self):
        # Only the coordinator listener handles process signals and stops both servers.
        return nullcontext()


def owner_server(identity, config):
    host = f'127.0.0.1:{config.port}'
    page = Path(__file__).with_name('owner.html').read_bytes()
    script = Path(__file__).with_name('owner.js').read_bytes()
    headers = {'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
               'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}

    async def endpoint(request):
        if request.headers.get('host') != host or request.url.scheme != 'https':
            return Response(status_code=403)
        if request.method == 'GET':
            if request.url.path == '/':
                return Response(page, media_type='text/html', headers=headers)
            if request.url.path == '/owner.js':
                return Response(script, media_type='application/javascript', headers=headers)
            return JSONResponse([dict(thread=r.caller, project=r.name or r.project, cards=list(cards(r)))
                                 for r in identity.routes.values()], headers=headers)
        if (request.headers.get('origin') != 'https://' + host or request.headers.get('content-type') != 'application/json'
                or request.headers.get('x-owner-desk') != '1'):
            return Response(status_code=403)
        raw = bytearray()
        async for chunk in request.stream():
            raw.extend(chunk)
            if len(raw) > 65536:
                return Response(status_code=413)
        try:
            decision = action.validate_json(raw)
            route = identity.routes[decision.thread]
            result = await apply(route.inbox, decision)
        except SlackRefused:
            return JSONResponse('Slack refused the reply. Check the account and channel before retrying.', 422, headers)
        except NotDelivered:
            return JSONResponse('Mail was refused. Check the connection and edit the draft before retrying.', 422, headers)
        except (LookupError, ValueError, PermissionError):
            return JSONResponse('This request is no longer available. Refresh the list.', 409, headers)
        except (OSError, RuntimeError, sqlite3.Error):
            return JSONResponse('Could not confirm the result. Refresh and check the account before retrying.', 503, headers)
        return JSONResponse(result, headers=headers)

    app = Router(routes=[Route('/', endpoint), Route('/owner.js', endpoint), Route('/cards', endpoint, methods=['GET','POST'])])
    return OwnerServer(uvicorn.Config(app, host='127.0.0.1', port=config.port, access_log=False,
        proxy_headers=False, log_level='warning', ws='none', ssl_certfile=config.certificate,
        ssl_keyfile=config.private_key, ssl_cert_reqs=ssl.CERT_REQUIRED, ssl_ca_certs=config.owner_ca))
