"""Read new mail from a TLS inbox without changing the provider's flags."""

import asyncio
import imaplib
import json
import re
import ssl
from email import policy
from email.errors import MessageError
from email.parser import BytesParser

import authres
from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

from accounts import Principal
from mailbox_delivery import Submission, mailbox

ALIGNED = {('dkim', 'header', 'd'), ('dkim', 'header', 'i'), ('spf', 'smtp', 'mailfrom')}


def authenticated(results, domain):
    """Require DMARC, or an SPF or DKIM pass aligned with the From domain when it publishes no policy."""
    verdicts = {r.result for r in results if r.method == 'dmarc'}
    passes = [r for r in results if r.result == 'pass' and r.method in ('spf', 'dkim')]
    if verdicts - {'pass', 'none', 'bestguesspass'}:
        return False
    if 'pass' in verdicts:
        return bool(passes)
    for result in passes:
        for p in result.properties:
            other = (p.value or '').rsplit('@', 1)[-1].lower().rstrip('.')
            if (result.method, p.type, p.name) in ALIGNED and other and (
                    other == domain or other.endswith('.' + domain) or domain.endswith('.' + other)):
                return True
    return False


class Mailbox(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, hide_input_in_errors=True, str_min_length=1)
    host: str
    port: int = Field(default=993, ge=1, le=65535)
    username: str = Field(max_length=254)
    password: SecretStr = Field(min_length=1)
    ca_file: str | None = None
    authserv_id: str
    senders: list[str] | None = Field(default=None, min_length=1)
    sender_pattern: str | None = Field(default=None, max_length=512)
    tag: str | None = Field(default=None, pattern=r'^[a-zA-Z0-9_.-]{1,64}$')
    submission: Submission | None = None

    check_username = field_validator('username')(mailbox)

    @field_validator('senders')
    @classmethod
    def addresses(cls, values):
        return [mailbox(value) for value in values] if values is not None else None

    @field_validator('sender_pattern')
    @classmethod
    def pattern(cls, value):
        try:
            re.compile(value)
        except re.error:
            raise ValueError('Use a valid sender pattern') from None
        return value

    @model_validator(mode='after')
    def same_sender(self):
        if self.submission and self.submission.sender != self.username:
            raise ValueError('Use the same mailbox for incoming and outgoing mail')
        return self

    def principal(self):
        return Principal('email', json.dumps(['imap', self.host.lower(), self.port, self.username]), self.username)

    def message(self, raw):
        # The receiving server must strip untrusted delivery headers and Authentication-Results for its own ID.
        try:
            msg = BytesParser(policy=policy.default).parsebytes(raw)
            header = msg.get('Authentication-Results')
            if not header or len(msg.get_all('From', [])) != 1:
                return None
            if self.tag:
                local, domain = self.username.rsplit('@',1)
                if msg.get_all('Delivered-To', []) != [f'{local}+{self.tag}@{domain}']:
                    return None
            auth = authres.AuthenticationResultsHeader.parse('Authentication-Results: ' + str(header))
            sender, = msg['From'].addresses
            address = mailbox(sender.addr_spec)
            if auth.authserv_id != self.authserv_id or not authenticated(auth.results, address.rsplit('@', 1)[1].lower()):
                return None
            if len(address)>254 or ':' in address or any(c.isspace() for c in address):
                return None
            if self.senders and address not in self.senders:
                return None
            if self.sender_pattern and not re.search(self.sender_pattern, address):
                return None
            part = msg.get_body(preferencelist=('plain',))
            body = part.get_content() if part else '[No plain text]'
            text = f"Subject: {msg.get('Subject', '')}\n\n{body}"
            if len(raw) == 65536 or len(text) > 16000:
                text = text[:15980] + '\n[Truncated]'
            return 'email:' + address, text
        except (authres.AuthResError, MessageError, ValueError, LookupError, RecursionError):
            return None

    def fetch(self, cursor):
        context = ssl.create_default_context(cafile=self.ca_file)
        with imaplib.IMAP4_SSL(self.host, self.port, ssl_context=context, timeout=10) as client:
            try:
                client.login(self.username, self.password.get_secret_value())
            except imaplib.IMAP4.abort:
                raise
            except imaplib.IMAP4.error:
                return 'needs_auth', None, []
            if client.select('INBOX', readonly=True)[0] != 'OK':
                return 'unavailable', None, []
            validity = int(client.response('UIDVALIDITY')[1][0])
            next_uid = int(client.response('UIDNEXT')[1][0])
            if not cursor:
                return 'ready', (validity, next_uid), []
            if validity != cursor[0] or next_uid < cursor[1]:
                return 'mailbox_changed', None, []
            first = cursor[1]
            events = []
            if first < next_uid:
                status, rows = client.uid('SEARCH', None, 'UID', f'{first}:{next_uid-1}')
                if status != 'OK':
                    return 'unavailable', None, []
                uids = sorted({uid for uid in map(int, rows[0].split()) if first <= uid < next_uid})
                for uid in uids[:20]:
                    status, data = client.uid('FETCH', str(uid), '(UID BODY.PEEK[]<0.65536>)')
                    if status != 'OK':
                        return 'unavailable', None, []
                    for item in data:
                        if isinstance(item, tuple):
                            events.append((f'imap:{validity}:{uid}', self.message(item[1])))
                if len(uids)>20:
                    return 'catching_up', (validity, uids[19]+1), events
            return 'ready', (validity,next_uid), events


class Reader:
    def __init__(self, inbox, login):
        self.inbox = inbox
        self.login = login
        self.account = inbox.box.connected(login.principal())
        inbox.box.disconnect(self.account)
        self.state = 'connecting'
        inbox.db.execute('''CREATE TABLE IF NOT EXISTS imap_cursors(
            account TEXT PRIMARY KEY REFERENCES accounts(id), validity INTEGER NOT NULL, next_uid INTEGER NOT NULL,
            filtered INTEGER NOT NULL)''')

    def status(self):
        row = self.inbox.db.execute('SELECT filtered FROM imap_cursors WHERE account=?', (self.account,)).fetchone()
        return dict(account=self.account, state=self.state, filtered=row[0] if row else 0)

    async def sync(self):
        db = self.inbox.db
        row = db.execute('SELECT validity,next_uid FROM imap_cursors WHERE account=?', (self.account,)).fetchone()
        try:
            state, cursor, events = await asyncio.to_thread(self.login.fetch, tuple(row) if row else None)
        except (OSError, imaplib.IMAP4.error, ValueError, TypeError, IndexError):
            state, cursor, events = 'unavailable', None, []
        if state in ('needs_auth', 'mailbox_changed'):
            self.inbox.box.disconnect(self.account)
        if cursor:
            if self.state in ('connecting', 'unavailable', 'needs_auth', 'mailbox_changed'):
                self.inbox.box.connected(self.login.principal())
                self.inbox.wakes.available.set()
            filtered = 0
            for key, message in events:
                if message:
                    self.inbox.receive(self.account, key, *message)
                else:
                    filtered += 1
            # A crash before this commit replays the same account, UIDVALIDITY and UID.
            with db:
                db.execute('''INSERT INTO imap_cursors VALUES(?,?,?,?) ON CONFLICT(account) DO UPDATE SET
                    next_uid=excluded.next_uid, filtered=filtered+excluded.filtered''', (self.account,*cursor,filtered))
        self.state = state

    async def serve(self):
        while True:
            await self.sync()
            if self.state in ('needs_auth','mailbox_changed'):
                return
            if self.state != 'catching_up':
                await asyncio.sleep(60)
