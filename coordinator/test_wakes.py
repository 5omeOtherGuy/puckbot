"""Send disposable batches through the wake dispatcher. Never contact a live webhook."""

import asyncio
import json
import secrets
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from unittest.mock import Mock, patch

from accounts import Draft, Outbox
from channels import Channels
from synthetic import SCRATCH, PRIMARY, ROUTINE
from slack_delivery import Report, deliver
from test_delivery import Receiver
from wakes import AmpWake


class Endpoint:
    def __init__(self, thread=PRIMARY, *responses):
        self.thread = thread
        self.responses = iter(responses)
        self.calls = []

    def post(self, nonce, first_attempt, now):
        self.calls.append(nonce)
        return next(self.responses, (200, 0))

    def receipt(self, n=0):
        return sha256(self.calls[n].encode()).hexdigest()


class Wakes(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=SCRATCH, prefix='bots-events-')))
        self.receiver = Receiver()
        self.now = 100
        self.channel = self.open()
        self.account = self.receiver.connect(self.channel.box, 'test')

    def open(self, thread=PRIMARY):
        db = self.enterContext(closing(sqlite3.connect(self.root / 'events.db')))
        channel = Channels(Outbox(db, thread, self.root, self.receiver))
        channel.wakes.clock = lambda: self.now
        return channel

    async def test_old_slack_report_only_returns_an_existing_matching_receipt(self):
        account = self.receiver.connect(self.channel.box, 'reporter', 'slack')
        sender = Mock()
        self.channel.reports['daily', 'C1'] = (account, sender)
        report = Report(routine='daily', account=account, channel='C1', post='routine-' + 'a'*64, body='Hello', at=100000)
        with patch('slack_delivery.time.time', return_value=100):
            self.assertEqual(await deliver(self.channel, report), 'sent')
        self.assertEqual(await deliver(self.channel, report), 'sent')
        with self.assertRaises(ValueError):
            await deliver(self.channel, report.model_copy(update={'body': 'changed'}))
        other = report.model_copy(update={'post': 'routine-' + 'b'*64})
        with self.assertRaises(PermissionError):
            await deliver(self.channel, other)
        sender.post.assert_called_once_with('Hello')
        self.assertEqual(self.channel.db.execute('SELECT count(*) FROM slack_reports').fetchone()[0], 1)

    async def test_same_idempotency_key_always_has_the_same_signed_body(self):
        endpoint = AmpWake(PRIMARY, 'https://ampcode.com/example', secrets.token_hex(32))
        self.channel.receive(self.account, 'a', 'email:box', 'one')
        with patch('wakes.HTTPSConnection') as connection:
            conn = connection.return_value
            conn.getresponse.return_value.status = 503
            conn.getresponse.return_value.getheader.return_value = ''
            for elapsed in (0, 5, 310):
                self.now = 100 + elapsed
                await self.open().wakes.dispatch(endpoint)
            first, retry, renewed = [call.args[2:] for call in conn.request.call_args_list]
        self.assertTrue(first == retry, 'A retried webhook changed its signed payload')
        self.assertNotEqual(first[1]['Idempotency-Key'], renewed[1]['Idempotency-Key'])
        self.assertEqual(json.loads(first[0])['nonce'], json.loads(renewed[0])['nonce'])
        self.assertLess(abs(json.loads(renewed[0])['at'] - self.now * 1000), 300000)

    async def test_lost_response_rate_limit_and_restart(self):
        target = Endpoint(PRIMARY, (0,0), (429,73), (200,0))
        self.channel.receive(self.account, 'a', 'email:box', 'one')
        self.assertEqual(await self.channel.wakes.dispatch(target), 5)
        self.channel.db.close()
        channel = self.open()
        channel.receive(self.account, 'a', 'email:box', 'one')
        channel.receive(self.account, 'b', 'email:box', 'two')
        self.now += 5
        self.assertEqual(await channel.wakes.dispatch(target), 73)
        self.now += 72
        self.assertEqual(await channel.wakes.dispatch(target), 1)
        self.now += 1
        self.assertEqual(await channel.wakes.dispatch(target), 0)
        self.assertEqual(await channel.wakes.dispatch(target), 0)
        self.assertIsNone(await channel.wakes.dispatch(target))
        self.assertEqual(target.calls[:3], [target.calls[0]] * 3)
        self.assertNotEqual(target.calls[0], target.calls[3])
        self.assertEqual([e['body'] for e in channel.wakes.messages(target.receipt())], ['one'])
        self.assertEqual([e['body'] for e in channel.wakes.messages(target.receipt(3))], ['two'])
        self.assertEqual(self.open(ROUTINE).wakes.messages(target.receipt()), [])
        channel.box.disconnect(self.account)
        self.assertEqual(channel.wakes.messages(target.receipt()), [])

    async def test_hangup_collects_outstanding_answers_once_per_call_in_request_order(self):
        inbox = self.channel
        inbox.enable_review()
        a, b = [self.receiver.connect(inbox.box, name, 'voice') for name in ('a', 'b')]
        first = inbox.receive(a, '1', 'voice:shared', 'First?')
        second = inbox.receive(a, '2', 'voice:shared', 'Second?')
        peer = inbox.receive(b, '1', 'voice:shared', 'Independent?')
        other = inbox.receive(a, '3', 'voice:other', 'Other?')
        inbox.end_call(a, 'voice:shared')
        inbox.finish(second, 'two', 'details', end=True)
        inbox.finish(peer, 'heard', 'separate', end=True)
        inbox.finish(other, 'spoken', end=True)
        inbox.resume_reviews()
        self.assertEqual([json.loads(m['body'])['message'] for m in inbox.pending('review')], ['separate'])
        inbox.finish(first, 'one')
        inbox.db.close()
        inbox = self.open()
        inbox.enable_review()
        inbox.resume_reviews()
        target = Endpoint()
        await inbox.wakes.dispatch(target)
        notices = inbox.wakes.messages(target.receipt())
        self.assertEqual([json.loads(m['body']) for m in notices], [
            {'call':'voice:shared', 'message':'separate'}, {'call':'voice:shared', 'message':'one\ntwo\ndetails'}])
        for notice in notices:
            self.assertTrue(inbox.finish(notice['seq']))
        inbox.resume_reviews()
        self.assertIsNone(await inbox.wakes.dispatch(target))
        self.assertEqual(inbox.receive(a, '1', 'voice:shared', 'First?'), first)
        self.assertEqual(inbox.pending('voice'), [])
        late = inbox.receive(a, '4', 'voice:shared', 'Delayed request?')
        inbox.finish(late, 'late result')
        inbox.resume_reviews()
        self.assertEqual([json.loads(m['body'])['message'] for m in inbox.pending('review')], ['late result'])

    async def test_discard_survives_restart_without_waking_or_joining_a_batch(self):
        target = Endpoint()
        self.channel.enable_review()
        box = self.channel.box
        box.prepare('declined-17', Draft(self.account, 'test', 'receiver-test', 'Private', 'Unsent'))
        box.discard('declined-17')
        self.channel.db.close()
        inbox = self.open()
        inbox.enable_review()
        inbox.resume_reviews()
        self.assertIsNone(await inbox.wakes.dispatch(target))
        self.assertEqual(target.calls, [])
        self.assertEqual(inbox.wakes.outstanding(), [])
        notice, = inbox.wakes.pending()
        self.assertEqual((notice['state'], notice['declined']), ('deferred', 'declined-17'))
        self.assertNotIn('Unsent', str(notice))
        self.assertEqual(self.open(ROUTINE).wakes.pending(), [])
        inbox.receive(self.account, 'a', 'email:box', 'one')
        await inbox.wakes.dispatch(target)
        self.assertEqual([r['body'] for r in inbox.wakes.messages(target.receipt())], ['one'])
        self.assertTrue(inbox.finish(notice['seq']))
        inbox = self.open()
        inbox.enable_review()
        self.assertEqual([row['receipt'] for row in inbox.wakes.pending()], [target.receipt()])

    async def test_pending_backlog_does_not_hide_an_owner_discard(self):
        self.channel.enable_review()
        target = Endpoint()
        for index in range(20):
            self.channel.receive(self.account, str(index), 'email:box', 'waiting')
            await self.channel.wakes.dispatch(target)
            self.now += 1
        box = self.channel.box
        box.prepare('late', Draft(self.account, 'test', 'receiver-test', '', 'Unsent'))
        box.discard('late')
        self.channel.resume_reviews()
        self.assertIn('late', [item.get('declined') for item in self.channel.wakes.pending()])

    async def test_uncertain_or_rejected_wakes_stay_visible_without_resending(self):
        target = Endpoint(PRIMARY, (0,0), (403,0))
        self.channel.receive(self.account, 'a', 'email:box', 'one')
        with self.assertRaises(ValueError):
            await self.channel.wakes.dispatch(Endpoint(ROUTINE))
        await self.channel.wakes.dispatch(target)
        self.now += 3600
        self.channel.receive(self.account, 'b', 'email:box', 'two')
        await self.channel.wakes.dispatch(target)
        self.assertIsNone(await self.channel.wakes.dispatch(target))
        self.assertEqual(len(set(target.calls)), 2)
        self.assertEqual([(r['state'],r['status']) for r in self.channel.wakes.outstanding()], [('check',0),('check',403)])
        self.assertEqual(len(self.channel.pending('email')), 2)

    async def test_recovery_or_disconnect_cancels_an_unnecessary_retry(self):
        target = Endpoint(PRIMARY, (0, 0), (0, 0))
        seq = self.channel.receive(self.account, 'a', 'email:box', 'one')
        await self.channel.wakes.dispatch(target)
        self.assertTrue(self.channel.finish(seq))
        self.channel.receive(self.account, 'b', 'email:box', 'two')
        self.now += 5
        await self.channel.wakes.dispatch(target)
        self.assertNotEqual(target.calls[0], target.calls[1])
        self.channel.box.disconnect(self.account)
        self.now += 5
        self.assertIsNone(await self.channel.wakes.dispatch(target))
        self.assertEqual(len(target.calls), 2)
        self.assertEqual(self.channel.wakes.pending(), [])
        self.receiver.connect(self.channel.box, 'test')
        self.assertEqual([m['body'] for m in self.channel.wakes.messages(target.receipt(1))], ['two'])

    async def test_concurrent_dispatch_and_batch_limit(self):
        other = self.open()
        for i in range(21):
            self.channel.receive(self.account, str(i), 'email:box', str(i))
        target = Endpoint()
        await asyncio.gather(self.channel.wakes.dispatch(target), other.wakes.dispatch(target))
        await other.wakes.dispatch(target)
        self.assertEqual(len(target.calls), 2)
        batches = [self.channel.wakes.messages(target.receipt(i)) for i in (0,1)]
        self.assertEqual(list(map(len,batches)), [20,1])
        self.assertEqual([x['body'] for batch in batches for x in batch], list(map(str, range(21))))

    async def test_idle_service_restarts_delivery_on_new_event(self):
        loop = asyncio.get_running_loop()
        received = asyncio.Event()
        endpoint = AmpWake(PRIMARY, 'https://ampcode.com/example', secrets.token_hex(32))
        with patch('wakes.HTTPSConnection') as connection:
            conn = connection.return_value
            conn.getresponse.return_value.status = 200
            conn.getresponse.return_value.getheader.return_value = ''
            conn.request.side_effect = lambda *args: loop.call_soon_threadsafe(received.set)
            service = asyncio.create_task(self.channel.wakes.serve(endpoint))
            try:
                await asyncio.sleep(0)
                conn.request.assert_not_called()
                self.channel.receive(self.account, '1', 'email:box', 'private')
                await asyncio.wait_for(received.wait(), timeout=3)
                method, path, body, headers = conn.request.call_args.args
                self.assertEqual((method,path), ('POST','/example'))
                self.assertEqual(set(json.loads(body)), {'at','nonce'})
                self.assertEqual(json.loads(body)['nonce'], headers['Idempotency-Key'])
            finally:
                service.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await service


async def wire_fixture():
    data = json.load(sys.stdin)
    with closing(sqlite3.connect(':memory:')) as db:
        provider = Receiver()
        channel = Channels(Outbox(db, data['thread'], SCRATCH, provider))
        for service, address in [('slack','slack:C1:42'), ('email','email:box'), ('voice','voice:call')]:
            account = provider.connect(channel.box, 'person', service)
            channel.receive(account, 'event', address, 'private body')
        target = Endpoint(data['thread'])
        await channel.wakes.dispatch(target)
        nonce, = target.calls
        hook = AmpWake(data['thread'], 'https://ampcode.com/example', data['key'])
        body, headers = hook.request(nonce, data['now']/1000)
        json.dump(dict(body=body.decode(), signature=headers['x-bot-signature'], receipt=target.receipt(),
                       messages=channel.wakes.messages(target.receipt())), sys.stdout)


if __name__ == '__main__':
    if sys.argv[1:] == ['--wire']:
        asyncio.run(wire_fixture())
    else:
        unittest.main()
