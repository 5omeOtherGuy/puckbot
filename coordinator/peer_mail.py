"""Durable peer-to-peer bot mail stored in the recipient's coordinator database."""

import json
import re
import time
from hashlib import sha256

from accounts import Principal

THREAD = re.compile(r'^T-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$')


def _text(value, label, limit):
    if not isinstance(value, str) or '\x00' in value:
        raise ValueError(f'Supply {label} as text up to {limit} characters.')
    cleaned = value.strip()
    if not cleaned or len(cleaned) > limit:
        raise ValueError(f'Supply {label} as nonempty text up to {limit} characters.')
    return cleaned


def _digest(priority: bool, body: str) -> str:
    payload = json.dumps([bool(priority), body], ensure_ascii=False, separators=(',', ':'))
    return sha256(payload.encode()).hexdigest()


class PeerMail:
    def __init__(self, inbox, clock=time.time):
        self.inbox = inbox
        self.db = inbox.db
        self.thread = inbox.thread
        self.clock = clock
        self.account = inbox.box.connected(Principal('peer', 'coordinator', 'Peer mail'))
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS peer_inbox(
                thread TEXT PRIMARY KEY,
                enabled INTEGER NOT NULL DEFAULT 0,
                revision INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS peer_links(
                thread TEXT NOT NULL,
                peer TEXT NOT NULL,
                PRIMARY KEY(thread, peer));
            CREATE TABLE IF NOT EXISTS peer_mail(
                seq INTEGER PRIMARY KEY,
                recipient TEXT NOT NULL,
                sender TEXT NOT NULL,
                id TEXT NOT NULL,
                priority INTEGER NOT NULL,
                body TEXT,
                digest TEXT NOT NULL,
                acknowledged INTEGER NOT NULL DEFAULT 0,
                created_at REAL NOT NULL,
                UNIQUE(recipient, sender, id));
            CREATE INDEX IF NOT EXISTS peer_mail_pending
                ON peer_mail(recipient, acknowledged, priority DESC, seq);
        ''')

    def state(self) -> tuple[bool, list[str], int]:
        row = self.db.execute('SELECT enabled, revision FROM peer_inbox WHERE thread=?', (self.thread,)).fetchone()
        peers = [r[0] for r in self.db.execute('SELECT peer FROM peer_links WHERE thread=? ORDER BY peer', (self.thread,))]
        if not row:
            return False, peers, 0
        return bool(row['enabled']), peers, int(row['revision'])

    def has_peer(self, peer: str) -> bool:
        return self.db.execute('SELECT 1 FROM peer_links WHERE thread=? AND peer=?', (self.thread, peer)).fetchone() is not None

    def configure(self, enabled: bool, peers: list[str], revision: int) -> dict[str, int]:
        if not isinstance(enabled, bool):
            raise ValueError('Supply enabled as a boolean.')
        if not isinstance(revision, int) or isinstance(revision, bool) or not 0 < revision < 2**53:
            raise ValueError('Invalid peer inbox revision.')
        if not isinstance(peers, list) or len(peers) > 200:
            raise ValueError('Supply up to 200 linked peer thread IDs.')
        for peer in peers:
            if not isinstance(peer, str) or not THREAD.fullmatch(peer) or peer == self.thread:
                raise ValueError('Use other bots’ Amp thread IDs.')
        target = sorted(set(peers))
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            current_enabled, current_peers, current_rev = self.state()
            if revision < current_rev:
                raise ValueError('Stale peer inbox update.')
            if revision == current_rev:
                if (current_enabled, current_peers) != (enabled, target):
                    raise ValueError('Conflicting peer inbox update.')
                return {'revision': revision}
            self.db.execute(
                '''INSERT INTO peer_inbox(thread, enabled, revision) VALUES(?,?,?)
                ON CONFLICT(thread) DO UPDATE SET enabled=excluded.enabled, revision=excluded.revision''',
                (self.thread, int(enabled), revision),
            )
            current_set, target_set = set(current_peers), set(target)
            removed = current_set - target_set
            added = target_set - current_set
            if removed:
                self.db.executemany('DELETE FROM peer_links WHERE thread=? AND peer=?',
                                    [(self.thread, peer) for peer in removed])
            if added:
                self.db.executemany('INSERT OR IGNORE INTO peer_links(thread, peer) VALUES(?,?)',
                                    [(self.thread, peer) for peer in added])
            # Suppress unsent wake stubs when disabled or unlinked; retain queued mail rows.
            if not enabled:
                self.db.execute(
                    'UPDATE inbound SET acknowledged=1 WHERE thread=? AND account=? AND NOT acknowledged',
                    (self.thread, self.account),
                )
            elif removed:
                self.db.executemany(
                    'UPDATE inbound SET acknowledged=1 WHERE thread=? AND account=? AND address=? AND NOT acknowledged',
                    [(self.thread, self.account, f'peer:{peer}') for peer in removed],
                )
        return {'revision': revision}

    def deliver(self, sender: str, message_id: str, body: str, priority: bool = False) -> tuple[str, str]:
        if not isinstance(sender, str) or not THREAD.fullmatch(sender) or sender == self.thread:
            raise ValueError('Cannot send peer mail to the same bot.')
        if not isinstance(priority, bool):
            raise ValueError('Supply priority as a boolean.')
        mid = _text(message_id, 'message ID', 100)
        cleaned = _text(body, 'message', 2000)
        digest = _digest(priority, cleaned)
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            existing = self.db.execute(
                'SELECT digest, acknowledged FROM peer_mail WHERE recipient=? AND sender=? AND id=?',
                (self.thread, sender, mid),
            ).fetchone()
            if existing:
                if existing['digest'] != digest:
                    raise ValueError('This ID belongs to a different message. Check the original before sending.')
                return mid, ('received' if existing['acknowledged'] else 'pending')
            enabled = self.db.execute('SELECT enabled FROM peer_inbox WHERE thread=?', (self.thread,)).fetchone()
            linked = self.db.execute('SELECT 1 FROM peer_links WHERE thread=? AND peer=?', (self.thread, sender)).fetchone()
            if not enabled or not enabled['enabled'] or not linked:
                raise PermissionError('Recipient is not accepting mail from this bot.')
            seq = self.db.execute(
                '''INSERT INTO peer_mail(recipient, sender, id, priority, body, digest, acknowledged, created_at)
                VALUES(?,?,?,?,?,?,0,?) RETURNING seq''',
                (self.thread, sender, mid, int(priority), cleaned, digest, self.clock()),
            ).fetchone()[0]
            if priority:
                stub = json.dumps({'seq': seq, 'sender': sender, 'id': mid}, ensure_ascii=False, separators=(',', ':'))
                self.db.execute(
                    'INSERT INTO inbound(thread, account, event, address, body) VALUES(?,?,?,?,?)',
                    (self.thread, self.account, f'peer:{seq}', f'peer:{sender}', stub),
                )
        if priority:
            self.inbox.wakes.available.set()
            return mid, 'wake_queued'
        return mid, 'queued'

    def pending(self, limit: int = 8) -> dict:
        enabled, _, revision = self.state()
        if not enabled:
            return {'enabled': False, 'revision': revision, 'messages': []}
        query = '''SELECT m.seq, m.sender, m.id, m.priority, m.body FROM peer_mail m
            JOIN peer_links l ON l.thread=m.recipient AND l.peer=m.sender
            WHERE m.recipient=? AND NOT m.acknowledged AND m.priority=?
            ORDER BY m.seq LIMIT ?'''
        rows = self.db.execute(query, (self.thread, 1, limit)).fetchall()
        if not rows:
            rows = self.db.execute(query, (self.thread, 0, limit)).fetchall()
        messages = [
            {'seq': r['seq'], 'sender': r['sender'], 'id': r['id'], 'priority': bool(r['priority']), 'body': r['body']}
            for r in rows
        ]
        return {'enabled': True, 'revision': revision, 'messages': messages}

    def acknowledge(self, seqs: list[int]) -> int:
        if not isinstance(seqs, list) or len(seqs) > 50:
            raise ValueError('Supply up to 50 message sequence numbers.')
        unique = []
        seen = set()
        for seq in seqs:
            if not isinstance(seq, int) or isinstance(seq, bool) or not 0 < seq < 2**53:
                raise ValueError('Invalid message sequence number.')
            if seq not in seen:
                seen.add(seq)
                unique.append(seq)
        if not unique:
            return 0
        changed = 0
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            for seq in unique:
                cursor = self.db.execute(
                    'UPDATE peer_mail SET acknowledged=1, body=NULL WHERE recipient=? AND seq=? AND NOT acknowledged',
                    (self.thread, seq),
                )
                if cursor.rowcount:
                    changed += 1
                self.db.execute(
                    'UPDATE inbound SET acknowledged=1 WHERE thread=? AND account=? AND event=? AND NOT acknowledged',
                    (self.thread, self.account, f'peer:{seq}'),
                )
        return changed
