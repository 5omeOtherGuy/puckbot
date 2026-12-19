"""Account and delivery state for one authenticated bot. No credentials enter this database."""

import json
import os
import sqlite3
import stat
from contextlib import ExitStack
from dataclasses import asdict, dataclass
from hashlib import sha256
from pathlib import Path
from uuid import uuid4


@dataclass(frozen=True)
class Principal:
    service: str
    subject: str
    sender: str


@dataclass(frozen=True)
class Draft:
    account: str
    sender: str
    destination: str
    subject: str
    body: str
    attachment: str | None = None


class NotDelivered(Exception):
    """The provider explicitly rejected this write without applying it."""


def asset(root, path):
    if path is None:
        return None
    relative = Path(path)
    if not relative.parts or relative.parts[0] not in ('assets', 'attachments') or '..' in relative.parts:
        raise PermissionError('Use a bot asset or attachment')
    with ExitStack() as stack:
        folder = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        stack.callback(os.close, folder)
        for part in relative.parts[:-1]:
            folder = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=folder)
            stack.callback(os.close, folder)
        fd = os.open(relative.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise PermissionError('Expected a regular bot file')
        with os.fdopen(fd, 'rb', closefd=False) as file:
            return file.read()


class Outbox:
    def __init__(self, db: sqlite3.Connection, thread: str, root: Path, provider):
        self.db = db
        self.thread = thread
        self.root = root.resolve(strict=True)
        self.provider = provider
        db.row_factory = sqlite3.Row
        db.executescript("""
            CREATE TABLE IF NOT EXISTS accounts(
                id TEXT PRIMARY KEY, thread TEXT NOT NULL, service TEXT NOT NULL, subject TEXT NOT NULL,
                sender TEXT NOT NULL, active INTEGER NOT NULL, UNIQUE(thread,service,subject));
            CREATE TABLE IF NOT EXISTS drafts(
                thread TEXT NOT NULL, id TEXT NOT NULL, original TEXT NOT NULL, attachment_digest TEXT,
                state TEXT NOT NULL, edited TEXT, receipt TEXT, PRIMARY KEY(thread,id));
        """)

    def connected(self, principal: Principal):
        """Called by the connector after it verifies the provider's stable subject ID."""
        with self.db:
            row = self.db.execute(
                """INSERT INTO accounts VALUES(?,?,?,?,?,1)
                ON CONFLICT(thread,service,subject) DO UPDATE SET active=1,sender=excluded.sender
                RETURNING id""",
                (
                    f'{principal.service}--{uuid4().hex}',
                    self.thread,
                    principal.service,
                    principal.subject,
                    principal.sender,
                ),
            ).fetchone()
            return row['id']

    def disconnect(self, account):
        with self.db:
            self.db.execute('UPDATE accounts SET active=0 WHERE thread=? AND id=?', (self.thread, account))

    def choices(self, service):
        return [
            dict(r)
            for r in self.db.execute(
                """SELECT id,sender FROM accounts
            WHERE thread=? AND service=? AND active ORDER BY sender""",
                (self.thread, service),
            )
        ]

    def select(self, service, account=None):
        matches = [row for row in self.choices(service) if account is None or row['id'] == account]
        if not matches:
            raise PermissionError('Connect the requested account')
        if len(matches) != 1:
            raise ValueError('Choose a sender')
        return matches[0]

    def verify(self, draft):
        row = self.db.execute(
            """SELECT service,subject,sender FROM accounts WHERE thread=? AND id=? AND active""",
            (self.thread, draft.account),
        ).fetchone()
        if (
            not row
            or row['sender'] != draft.sender
            or self.provider.identity(draft.account) != Principal(**row)
        ):
            raise PermissionError('Sender or connected account changed')
        if not self.provider.can_reach(draft.account, draft.destination):
            raise PermissionError('Destination unavailable to this account')

    def prepare(self, key, draft: Draft):
        self.verify(draft)
        data = asset(self.root, draft.attachment)
        digest = None if data is None else sha256(data).hexdigest()
        original = json.dumps(asdict(draft))
        with self.db:
            self.db.execute(
                """INSERT OR IGNORE INTO drafts(thread,id,original,attachment_digest,state)
                VALUES(?,?,?,?,'pending')""",
                (self.thread, key, original, digest),
            )
            row = self.get(key)
            if row['original'] != original or row['attachment_digest'] != digest:
                raise ValueError('This request already has a different draft')
            return row['state']

    def get(self, key):
        row = self.db.execute('SELECT * FROM drafts WHERE thread=? AND id=?', (self.thread, key)).fetchone()
        if not row:
            raise LookupError('Unknown draft')
        return row

    def pending(self):
        return {
            r['id']: Draft(**json.loads(r['original']))
            for r in self.db.execute(
                "SELECT * FROM drafts WHERE thread=? AND state='pending'", (self.thread,)
            )
        }

    def discard(self, key):
        with self.db:
            self.db.execute(
                "UPDATE drafts SET state='declined' WHERE thread=? AND id=? AND state='pending'",
                (self.thread, key),
            )
            return self.get(key)['state']

    def send(self, key, *, subject, body):
        """Owner action only. Retries read the provider receipt before any new write."""
        row = self.get(key)
        edited = json.dumps({'subject': subject, 'body': body})
        if row['state'] == 'declined':
            raise PermissionError('Draft discarded')
        if row['edited'] is not None and row['edited'] != edited:
            raise ValueError('Already submitted with different edits')
        if row['state'] == 'sent':
            return json.loads(row['receipt'])
        draft = Draft(**(json.loads(row['original']) | json.loads(edited)))
        self.verify(draft)
        request = sha256(json.dumps([self.thread, key]).encode()).hexdigest()
        if row['state'] == 'sending':
            receipt = self.provider.lookup(draft.account, request)
            if receipt is None:
                raise RuntimeError('Delivery unconfirmed. Check the provider before retrying.')
        else:
            data = asset(self.root, draft.attachment)
            digest = None if data is None else sha256(data).hexdigest()
            if digest != row['attachment_digest']:
                raise ValueError('Attachment changed since review')
            with self.db:
                written = self.db.execute(
                    """UPDATE drafts SET state='sending',edited=?
                    WHERE thread=? AND id=? AND state='pending'""",
                    (edited, self.thread, key),
                ).rowcount
                if not written:
                    raise RuntimeError('Draft changed. Refresh before retrying.')
            try:
                receipt = self.provider.send(request, draft, data)
            except NotDelivered:
                with self.db:
                    self.db.execute(
                        "UPDATE drafts SET state='pending',edited=NULL WHERE thread=? AND id=? AND state='sending'",
                        (self.thread, key),
                    )
                raise
        with self.db:
            self.db.execute(
                "UPDATE drafts SET state='sent',receipt=? WHERE thread=? AND id=? AND state='sending'",
                (json.dumps(receipt, ensure_ascii=False), self.thread, key),
            )
        return receipt
