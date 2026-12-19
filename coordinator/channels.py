"""Durable channel routing after the provider has authenticated each event."""

import json
import re

from accounts import Principal
from review import Review
from wakes import WakeQueue


class Channels:
    def __init__(self, outbox):
        self.box = outbox
        self.db = outbox.db
        self.thread = outbox.thread
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS inbound(
                seq INTEGER PRIMARY KEY, thread TEXT NOT NULL, account TEXT NOT NULL,
                event TEXT NOT NULL, address TEXT NOT NULL, body TEXT NOT NULL,
                acknowledged INTEGER NOT NULL DEFAULT 0, UNIQUE(thread,account,event));
            CREATE TABLE IF NOT EXISTS replies(
                seq INTEGER PRIMARY KEY, inbound INTEGER NOT NULL, part TEXT NOT NULL,
                address TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(inbound,part));
            CREATE TABLE IF NOT EXISTS ended(
                thread TEXT NOT NULL, account TEXT NOT NULL, address TEXT NOT NULL,
                PRIMARY KEY(thread,account,address));
            CREATE TABLE IF NOT EXISTS slack_reports(
                thread TEXT NOT NULL, post TEXT NOT NULL, channel TEXT NOT NULL, routine TEXT NOT NULL,
                account TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(thread,post,channel));
        """)
        self.wakes = WakeQueue(self)
        self.review = None
        self.reports = {}
        self.voice_returns = set()
        self.calendars = {}
        self.readers = []

    def enable_review(self):
        self.review = Review(self.db, self.thread)
        with self.db:
            self.db.execute("UPDATE review SET state='unconfirmed' WHERE thread=? AND state='claimed'", (self.thread,))
        account = self.box.connected(Principal('review', 'owner', 'Owner review'))
        self.resume_reviews()
        return account

    def resume_reviews(self):
        account = self.box.select('review')['id']
        with self.db:
            # Recover committed decisions even after a crash between SMTP acceptance and wake dispatch.
            self.db.execute('''INSERT OR IGNORE INTO inbound(thread,account,event,address,body)
                SELECT thread,?, 'draft:' || id,'review:draft',json_object('request',id,'sent',json(receipt))
                FROM drafts WHERE thread=? AND state='sent'
                UNION ALL SELECT thread,?, 'answer:' || id,'review:' || kind,json_object('request',id,'answer',outcome)
                FROM questions WHERE thread=? AND outcome IS NOT NULL
                UNION ALL SELECT thread,?, json_array('approval',tool,request),'review:approval',
                    json_object('request',request,'tool',tool,'decision',state,'result',json(result))
                FROM review WHERE thread=? AND state IN ('allowed','denied','completed','unconfirmed')''',
                (account, self.thread)*3)
            # chat:N covers all answers through reply N for this relay and call, even after restart.
            self.db.execute('''INSERT OR IGNORE INTO inbound(thread,account,event,address,body)
                SELECT thread,?, 'chat:' || max(reply),'review:chat',
                    json_object('call',address,'message',group_concat(body,char(10) ORDER BY request))
                FROM (
                    SELECT i.thread,i.account,i.address,i.seq AS request,r.seq AS reply,r.body,
                        min(i.acknowledged) OVER call AS complete,
                        max(CASE WHEN sent.seq IS NOT NULL THEN r.seq ELSE 0 END) OVER call AS delivered
                    FROM inbound i LEFT JOIN replies r ON r.inbound=i.seq AND r.address='platform:chat'
                    LEFT JOIN inbound sent ON sent.thread=i.thread AND sent.account=? AND sent.event='chat:' || r.seq
                    WHERE i.thread=? AND i.address GLOB 'voice:*'
                    WINDOW call AS (PARTITION BY i.account,i.address)
                ) WHERE complete AND reply>delivered GROUP BY thread,account,address''', (account,account,self.thread))
            declined = self.db.execute('''INSERT OR IGNORE INTO inbound(thread,account,event,address,body)
                SELECT thread,?, 'draft:' || id,'review:discard',json_object('request',id,'state',state)
                FROM drafts WHERE thread=? AND state='declined' RETURNING seq''', (account,self.thread)).fetchall()
            for row in declined:
                self.wakes.defer(row['seq'])
        self.wakes.available.set()

    def receive(self, account, event, address, body):
        if not re.fullmatch(r'slack:[CDGU][A-Z0-9]+(?::\d+(?:\.\d+)?)?|email:[^\s:]+|voice:[^\s:]+|'
                            r'webhook:[a-z][a-z0-9-]{0,62}|github:[a-z][a-z0-9-]{0,62}:[a-z-]+(?::final)?', address):
            raise ValueError('Unknown address')
        self.box.select(address.split(':')[0], account)
        with self.db:
            if address.startswith('github:'):
                self.db.execute('BEGIN IMMEDIATE')
                if self.db.execute("SELECT 1 FROM inbound WHERE thread=? AND account=? AND address GLOB 'github:*:final'",
                                   (self.thread,account)).fetchone():
                    return None
            self.db.execute(
                """INSERT INTO inbound(thread,account,event,address,body) VALUES(?,?,?,?,?)
                ON CONFLICT(thread,account,event) DO NOTHING""",
                (self.thread, account, event, address, body),
            )
            row = self.db.execute(
                'SELECT * FROM inbound WHERE thread=? AND account=? AND event=?',
                (self.thread, account, event),
            ).fetchone()
            if (row['address'], row['body']) != (address, body):
                raise ValueError('Conflicting event')
        self.wakes.available.set()
        return row['seq']

    def pending(self, service, account=None):
        return [
            dict(r)
            for r in self.db.execute(
                """SELECT i.seq,i.account,i.address,i.body FROM inbound i
            JOIN accounts a ON a.thread=i.thread AND a.id=i.account
            WHERE i.thread=? AND a.active AND a.service=? AND NOT i.acknowledged
            AND (? IS NULL OR a.id=?) ORDER BY i.seq""",
                (self.thread, service, account, account),
            )
        ]

    def end_call(self, account, address):
        with self.db:
            self.db.execute('INSERT OR IGNORE INTO ended VALUES(?,?,?)', (self.thread,account,address))

    def voice_status(self, account, address, event):
        row = self.db.execute('''SELECT i.seq,i.acknowledged,r.body FROM inbound i
            LEFT JOIN replies r ON i.seq=r.inbound AND r.address=i.address AND r.part='result'
            WHERE i.thread=? AND i.account=? AND i.address=? AND i.event=?''',
            (self.thread,account,address,event)).fetchone()
        if not row:
            return None
        return dict(seq=row['seq'],done=bool(row['acknowledged']),result=row['body'])

    def finish(self, seq, result=None, remaining=None, *, end=False):
        """Commit the acknowledgment and reply together. Email only creates an inbox item."""
        with self.db:
            row = self.db.execute(
                """UPDATE inbound SET acknowledged=1 WHERE thread=? AND seq=?
                AND acknowledged=0 RETURNING account,address""",
                (self.thread, seq),
            ).fetchone()
            if not row:
                return False
            account, address = row
            service = address.split(':')[0]
            self.box.select(service, account)
            if service not in ('slack', 'voice') and (result or remaining):
                raise PermissionError('Only Slack and voice support channel replies')
            if (remaining or end) and service != 'voice':
                raise ValueError('Only live calls have remaining work')
            if service == 'voice':
                if self.db.execute(
                    'SELECT 1 FROM ended WHERE thread=? AND account=? AND address=?',
                    (self.thread, account, address),
                ).fetchone():
                    address = 'platform:chat'
                    result = '\n'.join(part for part in (result,remaining) if part)
                    remaining = None
                elif remaining or end:
                    self.db.execute('INSERT INTO ended VALUES(?,?,?)', (self.thread, account, address))
            if result:
                self.db.execute(
                    "INSERT INTO replies(inbound,part,address,body) VALUES(?,'result',?,?)",
                    (seq, address, result),
                )
            if remaining:
                self.db.execute(
                    "INSERT INTO replies(inbound,part,address,body) VALUES(?,'remaining','platform:chat',?)",
                    (seq, remaining),
                )
            return True

    def replies(self):
        return [
            dict(r)
            for r in self.db.execute(
                """SELECT r.seq,i.account,r.address,r.body FROM replies r
            JOIN inbound i ON r.inbound=i.seq WHERE i.thread=? ORDER BY r.seq""",
                (self.thread,),
            )
        ]
