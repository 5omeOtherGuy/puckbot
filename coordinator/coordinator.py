"""Run the bot coordinator on loopback. Read its private configuration on stdin."""

import argparse
import asyncio
import fcntl
import hmac
import json
import os
import re
import sqlite3
import sys
import time
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path
from typing import Annotated, Literal, Self
from urllib.parse import urlsplit

import uvicorn
from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route as Endpoint

from accounts import Outbox, Principal
from calendar_delivery import Collection
from channels import Channels
from connector import Registration, Route, WorkloadIdentity, application
from github_listener import GitHub
from mailbox_delivery import Deliveries, Submission
from mailbox_reader import Mailbox, Reader
from owner_desk import Desk, owner_server
from peer_mail import PeerMail
from slack_delivery import Slack, SlackLogin
from timers import Timers


class Input(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, hide_input_in_errors=True, str_min_length=1)


Key = Annotated[SecretStr, Field(min_length=32)]


class Keyword(Input):
    keyword: str = Field(max_length=256, pattern=r'\S')


class Reaction(Input):
    reaction: str = Field(pattern=r'^(\*|[a-zA-Z0-9_+-]{1,100})$')
    user: str | None = Field(default=None, pattern=r'^[UW][A-Z0-9]+$')


class Source(Input):
    name: str = Field(pattern=r'^[a-z][a-z0-9-]{0,62}$')
    secret: Key
    service: Literal['slack', 'email', 'voice', 'webhook']
    subject: str
    channel: str | None = Field(default=None, pattern=r'^(\*|[CG][A-Z0-9]+)$')
    match: Literal['message', 'mention'] | Keyword | Reaction | None = None
    submission: Submission | None = None
    slack: SlackLogin | None = None
    voice_return: bool = False

    @model_validator(mode='after')
    def check_channel(self) -> Self:
        if (self.service == 'slack') != bool(self.channel):
            raise ValueError('Set a channel only for Slack')
        if self.match is not None and self.service != 'slack':
            raise ValueError('Only Slack accepts channel filters')
        if self.channel == '*' and self.slack:
            raise ValueError('Use a specific channel for Slack replies')
        if self.submission and self.service != 'email':
            raise ValueError('Only an email source can submit mail')
        if self.slack and self.service != 'slack':
            raise ValueError('Slack login requires a Slack source')
        if self.voice_return and self.service != 'voice':
            raise ValueError('Only a voice relay can read voice results')
        return self


class Bot(Input):
    thread: str = Field(pattern=r'^T-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
    project: str
    name: str | None = Field(default=None, max_length=80)
    secret: Key
    sources: list[Source | GitHub]
    mailboxes: list[Mailbox] = Field(default_factory=list)
    calendars: list[Collection] = Field(default_factory=list)
    timers: bool = False


class Config(Input):
    origin: str
    owner: str
    workspace: str | None = None
    desk: Desk | None = None
    bots: list[Bot] = Field(min_length=1)

    @model_validator(mode='after')
    def distinct(self) -> Self:
        sources = [s for b in self.bots for s in b.sources]
        calendars = [(b.thread, collection) for b in self.bots for collection in b.calendars]
        mailboxes = [(b.thread, m) for b in self.bots for m in b.mailboxes]
        if not self.desk and (calendars or any(m.submission for _, m in mailboxes)
                              or any(s.submission or s.slack or s.voice_return for s in sources if isinstance(s,Source))):
            raise ValueError('Outbound channels require the private owner desk')
        for values in ([b.thread for b in self.bots], [b.project for b in self.bots], [b.name or b.project for b in self.bots],
                       [(thread,c.name) for thread,c in calendars], [(thread,c.principal().subject) for thread,c in calendars],
                       [s.name for s in sources], [s.secret for s in sources + self.bots],
                       [(b.thread, routine, s.channel) for b in self.bots for s in b.sources
                        if isinstance(s,Source) and s.slack for routine in s.slack.reports],
                       [(b.thread, s.service, s.subject) for b in self.bots for s in b.sources if isinstance(s,Source)] +
                       [(thread, 'email', m.principal().subject) for thread,m in mailboxes]):
            if len(values) != len(set(values)):
                raise ValueError('Use independent bots, sources and keys')
        return self


class Event(Input):
    event: str = Field(max_length=256)
    address: str = Field(max_length=512)
    body: str = Field(max_length=16000)


class CallStatus(Input):
    operation: Literal['result','end']
    address: str = Field(pattern=r'^voice:[^\s:]+$',max_length=512)
    event: str = Field(max_length=256)


def slack_event(source, data):
    if not isinstance(data, dict):
        raise ValueError('Invalid Slack message')
    if data.get('type') == 'url_verification' and isinstance(data.get('challenge'), str):
        return JSONResponse({'challenge': data['challenge']})
    message = data.get('event')
    if (data.get('type') != 'event_callback' or data.get('team_id') != source.subject
            or not isinstance(message, dict) or message.get('bot_id') or message.get('subtype')
            or message.get('channel_type') in ('im','mpim')):
        return Response(status_code=204)
    sender, kind, match = message.get('user'), message.get('type'), source.match
    if isinstance(match, Reaction):
        item, emoji = message.get('item'), message.get('reaction')
        if (kind != 'reaction_added' or not isinstance(item, dict) or item.get('type') != 'message'
                or not isinstance(emoji, str) or not emoji or match.reaction not in ('*', emoji)
                or (match.user and sender != match.user)):
            return Response(status_code=204)
        channel, ts, text = item.get('channel'), item.get('ts'), f'reacted :{emoji}:'
    else:
        if kind not in ('message', 'app_mention') or (match == 'mention' and kind != 'app_mention'):
            return Response(status_code=204)
        channel, ts, text = message.get('channel'), message.get('thread_ts', message.get('ts')), message.get('text')
        if isinstance(match, Keyword) and (not isinstance(text, str) or match.keyword.casefold() not in text.casefold()):
            return Response(status_code=204)
    if (not isinstance(channel, str) or not re.fullmatch(r'[CG][A-Z0-9]+', channel) or source.channel not in ('*', channel)
            or (source.channel == '*' and channel.startswith('G') and message.get('channel_type') != 'group')):
        return Response(status_code=204)
    if not all(isinstance(v, str) and v for v in (sender, text, ts)) or not re.fullmatch(r'\d+\.\d+', ts):
        raise ValueError('Missing Slack sender, text or timestamp')
    return Event(event=data.get('event_id'), address=f'slack:{channel}:{ts}', body=f'{sender}: {text}')


def ingress(host, sources):
    async def receive(request: Request):
        name = request.path_params['name']
        if name not in sources or request.headers.get('host') != host:
            return Response(status_code=404)
        source, inbox, account = sources[name]
        if isinstance(source,GitHub):
            signature = request.headers.get('x-hub-signature-256','')
            signed, scheme, limit = '', 'sha256=', 2**20
        else:
            slack = source.service == 'slack'
            prefix = 'x-slack' if slack else 'x-bot'
            ts = request.headers.get(prefix + '-request-timestamp', '')
            signature = request.headers.get(prefix + '-signature', '')
            if not re.fullmatch('[0-9]{10}', ts) or abs(time.time() - int(ts)) > 300:
                return Response(status_code=401)
            signed = f'v0:{ts}:' if slack else f'v1:{name}:{ts}:'
            scheme, limit = ('v0=' if slack else 'v1='), 65536
        if not signature.isascii() or not signature.startswith(scheme):
            return Response(status_code=401)
        raw = bytearray()
        async for chunk in request.stream():
            if len(raw) + len(chunk) > limit:
                return Response(status_code=413)
            raw.extend(chunk)
        mac = hmac.digest(source.secret.get_secret_value().encode(), signed.encode() + raw, 'sha256').hex()
        if not hmac.compare_digest(signature, scheme + mac):
            return Response(status_code=401)
        try:
            if isinstance(source,GitHub):
                selected = source.select(raw)
                if not selected:
                    return Response(status_code=204)
                inbox.receive(account,*selected)
                return Response(status_code=202)
            if source.voice_return:
                payload = json.loads(raw)
                if isinstance(payload,dict) and 'operation' in payload:
                    call = CallStatus.model_validate(payload)
                    status = inbox.voice_status(account,call.address,call.event)
                    if not status:
                        return Response(status_code=404)
                    if call.operation == 'end':
                        inbox.end_call(account,call.address)
                        return Response(status_code=204)
                    return JSONResponse(status,headers={'Cache-Control':'no-store'})
            event = slack_event(source, json.loads(raw)) if slack else Event.model_validate_json(raw)
            if isinstance(event, Response):
                return event
            if not event.address.startswith(source.service + ':'):
                return Response(status_code=400)
            if source.service == 'webhook' and event.address != f'webhook:{name}':
                return Response(status_code=400)
        except (ValueError, RecursionError):
            return Response(status_code=400)
        try:
            inbox.receive(account, event.event, event.address, event.body)
        except ValueError:
            return Response(status_code=409)
        return Response(status_code=202)

    return receive


def private_directory(root):
    root.mkdir(mode=0o700, exist_ok=True)
    if root.is_symlink() or root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        raise PermissionError('Use a private, owner-only state directory')


@contextmanager
def build(root, config):
    private_directory(root)
    sources, routes = {}, []
    with ExitStack() as stack:
        lock = stack.enter_context((root / 'coordinator.lock').open('a'))
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for bot in config.bots:
            folder = root / bot.thread
            private_directory(folder)
            db = stack.enter_context(closing(sqlite3.connect(folder / 'inbox.db')))
            db.execute('PRAGMA foreign_keys=ON')
            db.execute('CREATE TABLE IF NOT EXISTS scope(id INTEGER PRIMARY KEY, subject TEXT NOT NULL)')
            outgoing = any(s.submission or s.slack for s in bot.sources if isinstance(s,Source)) or any(m.submission for m in bot.mailboxes)
            provider = Deliveries() if outgoing else None
            inbox = Channels(Outbox(db, bot.thread, folder, provider))
            registration = Registration(inbox, config.owner, bot.secret.get_secret_value())
            route = Route(config.owner, bot.project, bot.thread, inbox, config.workspace, registration, bot.name)
            with db:
                db.execute('INSERT OR IGNORE INTO scope VALUES (1,?)', (route.subject,))
                if db.execute('SELECT subject FROM scope WHERE id=1').fetchone()[0] != route.subject:
                    raise ValueError('The inbox belongs to a different workload')
            routes.append(route)
        identity = WorkloadIdentity(config.origin, routes)
        for bot, route in zip(config.bots, routes, strict=True):
            box = route.inbox.box
            active = set()
            route.registration.peer_mail = PeerMail(route.inbox)
            active.add(route.registration.peer_mail.account)
            if bot.timers:
                route.registration.timers = Timers(route.inbox)
                active.add(route.registration.timers.account)
            if config.desk:
                active.add(route.inbox.enable_review())
            for calendar in bot.calendars:
                account = box.connected(calendar.principal())
                route.inbox.calendars[account] = calendar
                active.add(account)
            for mailbox in bot.mailboxes:
                reader = Reader(route.inbox, mailbox)
                route.inbox.readers.append(reader)
                if mailbox.submission:
                    box.provider.bind(reader.account, mailbox.principal(), mailbox.submission)
                active.add(reader.account)
            for source in bot.sources:
                if isinstance(source,GitHub):
                    account = box.connected(source.principal())
                    active.add(account)
                    sources[source.name] = source, route.inbox, account
                    continue
                sender = source.submission.sender if source.submission else source.name
                principal = Principal(source.service, source.subject, sender)
                delivery = source.submission
                if source.slack:
                    principal = Principal('slack', json.dumps([source.subject, source.slack.user]), source.slack.user)
                    delivery = Slack(source.subject, source.channel, source.slack)
                account = box.connected(principal)
                if delivery:
                    box.provider.bind(account, principal, delivery)
                if source.slack:
                    for routine in source.slack.reports:
                        route.inbox.reports[routine, source.channel] = account, delivery
                if source.voice_return:
                    route.inbox.voice_returns.add(account)
                active.add(account)
                sources[source.name] = source, route.inbox, account
            for row in box.db.execute('SELECT id FROM accounts WHERE active').fetchall():
                if row[0] not in active:
                    box.disconnect(row[0])
        app = application(identity)
        app.router.routes.insert(0, Endpoint('/events/{name}', ingress(urlsplit(config.origin).netloc, sources), methods=['POST']))
        yield identity, app


async def serve(identity, server, *, sockets=None, desk=None):
    async with asyncio.TaskGroup() as group:
        jobs = [group.create_task(route.registration.serve()) for route in identity.routes.values()]
        jobs.extend(group.create_task(reader.serve()) for route in identity.routes.values() for reader in route.inbox.readers)
        if desk:
            for route in identity.routes.values():
                inbox = route.inbox
                jobs.append(group.create_task(inbox.review.expire(inbox.resume_reviews)))
            group.create_task(desk.serve())
        try:
            await server.serve(sockets=sockets)
        finally:
            if desk:
                desk.should_exit = True
            for job in jobs:
                job.cancel()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--state', type=Path, required=True)
    parser.add_argument('--port', type=int, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        config = Config.model_validate_json(sys.stdin.buffer.read())
    except ValueError:
        parser.error('Invalid private bot configuration')
    with build(args.state, config) as (identity, app):
        server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=args.port, access_log=False,
                                               proxy_headers=False, log_level='warning', ws='none'))
        desk = owner_server(identity, config.desk) if config.desk else None
        asyncio.run(serve(identity, server, desk=desk))
