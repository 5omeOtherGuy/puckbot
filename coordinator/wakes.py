"""Batch pending inbox events for a bot's private Amp webhook."""

import asyncio
import hashlib
import hmac
import json
import time
from contextlib import closing
from http.client import HTTPException, HTTPSConnection
from urllib.parse import urlsplit
from uuid import uuid4


class AmpWake:
    def __init__(self, thread, url, key):
        address = urlsplit(url)
        if (address.scheme != 'https' or address.netloc != 'ampcode.com' or not address.path.strip('/')
                or address.fragment or len(key) < 32):
            raise ValueError('Supply the Amp HTTPS webhook and its signing key')
        self.path = address.path + ('?' + address.query if address.query else '')
        self.key = key.encode()
        self.thread = thread

    def request(self, nonce, now):
        body = json.dumps({'at': int(now * 1000), 'nonce': nonce}, separators=(',', ':')).encode()
        signature = hmac.digest(self.key, self.thread.encode() + b'\n' + body, 'sha256').hex()
        return body, {'Content-Type': 'application/json', 'Idempotency-Key': nonce, 'x-bot-signature': signature}

    def post(self, nonce, first_attempt, now):
        # Amp rejects changed bodies for one key. Renew before the five-minute
        # signature limit, keeping the plugin receipt stable across renewals.
        window = max(0, int((now - first_attempt) // 240))
        body, headers = self.request(nonce, first_attempt + window * 240)
        if window:
            headers['Idempotency-Key'] = f'{nonce}-{window}'
        try:
            with closing(HTTPSConnection('ampcode.com', timeout=10)) as conn:
                conn.request('POST', self.path, body, headers)
                response = conn.getresponse()
                delay = response.getheader('Retry-After', '')
                return response.status, int(delay) if delay.isdecimal() and len(delay) < 9 else 0
        except (HTTPException, OSError, ValueError):
            return 0, 0


class WakeQueue:
    def __init__(self, inbox, clock=time.time):
        self.db = inbox.db
        self.thread = inbox.thread
        self.clock = clock
        self.available = asyncio.Event()
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS wake_batches(
                receipt TEXT PRIMARY KEY, thread TEXT NOT NULL, nonce TEXT UNIQUE NOT NULL,
                first_attempt REAL NOT NULL, retry_at REAL NOT NULL, attempts INTEGER NOT NULL,
                state TEXT NOT NULL, status INTEGER);
            CREATE TABLE IF NOT EXISTS wake_items(
                seq INTEGER PRIMARY KEY, receipt TEXT NOT NULL REFERENCES wake_batches(receipt));
            CREATE INDEX IF NOT EXISTS wake_retry ON wake_batches(thread,state,retry_at);
        ''')

    def _batch(self, sequences, state, now):
        nonce = uuid4().hex
        receipt = hashlib.sha256(nonce.encode()).hexdigest()
        self.db.execute('INSERT INTO wake_batches VALUES(?,?,?,?,?,0,?,NULL)',
                        (receipt, self.thread, nonce, now, now, state))
        self.db.executemany('INSERT INTO wake_items VALUES(?,?)', [(seq,receipt) for seq in sequences])
        return nonce

    def defer(self, seq):
        """Reserve this receipt in the caller's transaction without waking the bot."""
        self._batch([seq], 'deferred', self.clock())

    def _claim(self):
        now = self.clock()
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            # The plugin retains nonce receipts for two hours. Never retry an older uncertain send.
            self.db.execute('''UPDATE wake_batches SET state='check' WHERE thread=? AND state='open'
                AND first_attempt<=?''', (self.thread, now - 3600))
            row = self.db.execute('''SELECT nonce,retry_at FROM wake_batches b WHERE thread=? AND state='open'
                AND EXISTS (SELECT 1 FROM wake_items w JOIN inbound i ON i.seq=w.seq
                    JOIN accounts a ON a.id=i.account AND a.thread=i.thread
                    WHERE w.receipt=b.receipt AND i.thread=b.thread AND a.active AND NOT i.acknowledged)
                ORDER BY retry_at LIMIT 1''', (self.thread,)).fetchone()
            if row:
                nonce, due = row
                if now < due:
                    return None, due - now
            else:
                events = self.db.execute('''SELECT i.seq FROM inbound i JOIN accounts a ON a.id=i.account AND a.thread=i.thread
                    LEFT JOIN wake_items w ON i.seq=w.seq WHERE i.thread=? AND a.active AND NOT i.acknowledged
                    AND w.seq IS NULL ORDER BY i.seq LIMIT 20''', (self.thread,)).fetchall()
                if not events:
                    return None, None
                nonce = self._batch([r[0] for r in events], 'open', now)
            current = self.db.execute('''UPDATE wake_batches SET retry_at=?, attempts=attempts+1
                WHERE nonce=? RETURNING nonce,attempts,first_attempt''', (now + 60, nonce)).fetchone()
            return current, None

    async def dispatch(self, target):
        if target.thread != self.thread:
            raise ValueError('Wrong bot webhook')
        claim, delay = self._claim()
        if not claim:
            return delay
        nonce, attempt, first_attempt = claim
        status, retry = await asyncio.to_thread(target.post, nonce, first_attempt, self.clock())
        if status == 200:
            state, delay = 'queued', 0
        elif status in (0, 408, 429) or status >= 500:
            state, delay = 'open', max(retry, min(300, 5 * 2**min(attempt-1, 6)))
        else:
            state, delay = 'check', 0
        with self.db:
            self.db.execute('''UPDATE wake_batches SET state=?,status=?,retry_at=?
                WHERE thread=? AND nonce=? AND attempts=? AND state='open' ''',
                            (state, status, self.clock()+delay, self.thread, nonce, attempt))
        return delay

    async def serve(self, target):
        while True:
            self.available.clear()
            delay = await self.dispatch(target)
            if delay is None:
                await self.available.wait()
            elif delay > 0:
                await asyncio.sleep(delay)

    def outstanding(self):
        return [dict(row) for row in self.db.execute('''SELECT receipt,state,status,attempts FROM wake_batches
            WHERE thread=? AND state IN ('open','check') ORDER BY first_attempt''', (self.thread,))]

    def pending(self):
        rows = self.db.execute('''SELECT b.receipt,b.state,count(*) AS unread,
            CASE WHEN b.state='deferred' THEN i.seq END AS seq,
            CASE WHEN b.state='deferred' THEN json_extract(i.body,'$.request') END AS declined
            FROM wake_batches b JOIN wake_items w ON b.receipt=w.receipt JOIN inbound i ON w.seq=i.seq
            JOIN accounts a ON a.id=i.account AND a.thread=i.thread
            WHERE b.thread=? AND i.thread=b.thread AND a.active AND NOT i.acknowledged AND a.service!='peer'
            GROUP BY b.receipt ORDER BY b.state='deferred' DESC,b.first_attempt,min(i.seq) LIMIT 20''', (self.thread,))
        return [{k:v for k,v in dict(row).items() if v is not None} for row in rows]

    def messages(self, receipt):
        return [dict(row) for row in self.db.execute('''SELECT i.seq,a.service,i.account,i.address,i.body FROM inbound i
            JOIN accounts a ON a.id=i.account AND a.thread=i.thread JOIN wake_items w ON w.seq=i.seq
            WHERE i.thread=? AND w.receipt=? AND a.active AND NOT i.acknowledged ORDER BY i.seq''',
            (self.thread, receipt))]
