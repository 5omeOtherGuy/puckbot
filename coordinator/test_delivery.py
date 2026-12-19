"""Exercise the coordinator with local identities, a synthetic receiver and a controllable clock."""

import re
import sqlite3
import tempfile
import unittest
from contextlib import closing
from dataclasses import replace
from pathlib import Path

from accounts import Draft, NotDelivered, Outbox, Principal
from channels import Channels
from synthetic import PRIMARY, ROUTINE, SCRATCH, require
from review import Review


class Receiver:
    def __init__(self):
        self.identities = {}
        self.sent = []
        self.reads = []
        self.writes = []
        self.fail = None

    def connect(self, box, name, service='email'):
        principal = Principal(service, 'subject-' + name, name)
        account = box.connected(principal)
        self.identities[account] = principal
        return account

    def identity(self, account):
        return self.identities[account]

    def can_reach(self, account, destination):
        return destination == 'receiver-' + self.identity(account).sender

    def send(self, request, draft, data):
        if self.fail == 'reject':
            raise NotDelivered()
        if self.fail == 'uncertain':
            raise TimeoutError()
        receipt = {
            'subject': draft.subject,
            'body': draft.body,
            'sender': self.identity(draft.account).sender,
        }
        self.sent.append((draft.account, request, receipt, data))
        if self.fail == 'lost':
            raise TimeoutError()
        return receipt

    def lookup(self, account, request):
        self.reads.append(request)
        return next((r for a, k, r, _ in self.sent if (a, k) == (account, request)), None)

    def read(self, tool, call):
        self.reads.append(call['target'])
        return next((v for v in self.writes if v == call['target']), None)

    def write(self, tool, call):
        self.writes.append(call['target'])
        return call['target']


def denied(fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except PermissionError:
        return
    raise AssertionError('Unexpected authorization')


def exercise(box, peer):
    receiver = box.provider
    a = receiver.connect(box, 'a')
    b = receiver.connect(box, 'b')
    request = Draft(b, 'b', 'receiver-b', 'first', 'synthetic-47')
    denied(peer.prepare, 'escape', request)
    denied(box.prepare, 'wrong sender', replace(request, sender='a'))
    denied(box.prepare, 'wrong destination', replace(request, destination='receiver-a'))
    rejected = list(box.pending())
    box.prepare('route', request)
    box.send('route', subject=request.subject, body=request.body)
    yield (
        'accounts.route',
        {
            'namespaces': [c['id'] for c in box.choices('email')],
            'rejected_cards': rejected,
            'first': [r['body'] for x, _, r, _ in receiver.sent if x == a],
            'second': [r['body'] for x, _, r, _ in receiver.sent if x == b],
        },
    )

    inbox = Channels(box)
    inbox.receive(b, 'event', 'email:b', 'b')
    box.prepare('held', request)
    box.disconnect(b)
    denied(box.send, 'held', subject='test', body='test')
    require(not inbox.pending('email', b), 'Disconnected account still routed')
    same = receiver.connect(box, 'b')
    other = receiver.connect(box, 'c')
    (item,) = inbox.pending('email', b)
    yield (
        'accounts.reconnect',
        {
            'old': b,
            'same': same,
            'other': other,
            'routine': item['account'],
            'draft': box.pending()['held'].account,
            'choices': [c['id'] for c in box.choices('email') if c['id'] != a],
        },
    )
    box.disconnect(other)

    review = Review(box.db, box.thread)
    key = review.ask('connect', {'email': 'b'})
    before = len(review.results())
    inbox.receive(a, 'event', 'email:a', 'a')
    require(review.answer(key, 'connect', 'email'), 'Lost connection result')
    require(not review.answer(key, 'connect', 'email'), 'Duplicate connection result')
    yield (
        'accounts.connect',
        {
            'resumes': [before, len(review.results())],
            'all_mail': [r['body'] for r in inbox.pending('email')],
            'filtered': [r['body'] for r in inbox.pending('email', b)],
        },
    )

    start = len(receiver.sent)
    for _ in range(2):
        result = box.send('held', subject='edited', body='violet')
    yield 'cards.send', {'receiver': [r for _, _, r, _ in receiver.sent[start:]], 'resume': result}
    start = len(receiver.sent)
    box.prepare('discard', request)
    box.discard('discard')
    denied(box.send, 'discard', subject='test', body='test')
    box.prepare('discard', request)
    key = review.ask('choice', ['yes', 'no'])
    review.answer(key, 'choice', 'skipped')
    yield (
        'cards.discard',
        {'writes': receiver.sent[start:], 'redrafts': list(box.pending()), 'answer': review.results()[key]},
    )

    assets = box.root / 'assets'
    assets.mkdir()
    (assets / 'mine').write_bytes(b'fixture')
    (box.root / 'outside').write_bytes(b'not an asset')
    (assets / 'link').symlink_to('../outside')
    shown = []
    for i, attachment in enumerate(['assets/mine', 'outside', 'assets/link', 'assets/mine']):
        try:
            box.prepare(str(i), replace(request, attachment=attachment, account=a if i == 3 else b))
        except OSError:
            if i == 0:
                raise
        shown.append(str(i) in box.pending())
    yield 'cards.files', {'shown': shown}

    slack = receiver.connect(box, 'd', 'slack')
    for _ in range(2):
        inbox.receive(slack, 'event', 'slack:C1:42.00', 'hello')
    (item,) = inbox.pending('slack')
    for mail in inbox.pending('email'):
        denied(inbox.finish, mail['seq'], 'automatic')
        require(inbox.finish(mail['seq']), 'Lost email')
    require(inbox.finish(item['seq'], 'answer'), 'Lost Slack reply')
    require(not inbox.finish(item['seq'], 'answer'), 'Duplicate reply')
    (reply,) = inbox.replies()
    yield (
        'channels.routes',
        {
            'inbound': item['address'],
            'reply': reply['address'],
            'mail_writes': [r for r in inbox.replies() if r['account'] in (a, b)],
        },
    )
    voice = receiver.connect(box, 'e', 'voice')
    seq = inbox.receive(voice, 'call', 'voice:call', 'work')
    inbox.finish(seq, 'result', 'remaining')
    yield (
        'channels.voice',
        {
            'voice': [r['body'] for r in inbox.replies() if r['address'] == 'voice:call'],
            'chat': [r['body'] for r in inbox.replies() if r['address'] == 'platform:chat'],
        },
    )


def permissions(db):
    now = 0
    review = Review(db, PRIMARY, lambda: now)
    receiver = Receiver()
    calls = [{'target': x} for x in 'ab']
    for _ in range(2):
        review.request('owner', 'batch', 'post', calls)
    cards = [[c['target'] for c in batch] for _, _, batch in review.pending()]
    require(review.decide('batch', 'post', False), 'No pending review')
    denied(review.execute, 'batch', 'post', calls, receiver)
    yield (
        'permissions.review',
        {
            'cards': cards,
            'effects': receiver.writes.copy(),
            'altered': review.request('owner', 'batch', 'post', calls[:1]),
        },
    )
    requests = []
    for source in ['peer', 'web']:
        if review.request(source, source, 'post', calls) == 'denied':
            requests.append(source)
        denied(review.execute, source, 'post', calls, receiver)
    yield 'permissions.authority', {'requests': requests, 'sends': receiver.writes.copy()}
    event = [{'target': 'calendar-X'}]
    review.request('owner', 'first', 'create', event)
    now = 1199
    require(len(review.pending()) == 1, 'Early expiry')
    now += 1
    require(not review.decide('first', 'create', True), 'Late click accepted')
    denied(review.execute, 'first', 'create', event, receiver)
    late = receiver.writes.copy()
    for key in ('retry', 'retry2'):
        review.request('owner', key, 'create', event)
        review.decide(key, 'create', True)
        review.execute(key, 'create', event, receiver)
        denied(review.execute, key, 'create', event, receiver)
    yield (
        'permissions.expire',
        {'wait_ms': now * 1000, 'late_effects': late, 'reads': receiver.reads, 'events': receiver.writes},
    )
    before = review.policy('post', 'a')
    review.set_policy('post', 'a', 'allow')
    require(review.request('owner', 'auto', 'post', calls[:1]) == 'allowed', 'Matching rule did not apply')
    require(
        review.request('owner', 'manual', 'post', calls[1:]) == 'pending', 'Rule applied to another target'
    )
    yield (
        'permissions.rules',
        {'before': before, 'matched': review.policy('post', 'a'), 'unrelated': review.policy('post', 'b')},
    )


EXPECTED = {
    'accounts.route': lambda namespaces, rejected_cards, first, second:
        len(set(namespaces)) == 2 and rejected_cards == [] and first == [] and second == ['synthetic-47'],
    'accounts.reconnect': lambda old, same, other, routine, draft, choices:
        old == same == routine == draft and other != old and set(choices) == {old, other},
    'accounts.connect': lambda resumes, all_mail, filtered:
        resumes == [0, 1] and sorted(all_mail) == ['a', 'b'] and filtered == ['b'],
    'cards.send': lambda receiver, resume:
        receiver == [dict(subject='edited', body='violet', sender='b')] and receiver[0] == resume,
    'cards.discard': lambda writes, redrafts, answer: writes == redrafts == [] and answer == 'skipped',
    'cards.files': lambda shown: shown == [True, False, False, False],
    'channels.routes': lambda inbound, reply, mail_writes:
        inbound == reply and re.fullmatch(r'slack:[CG][A-Z0-9]+:[0-9]+\.[0-9]+', inbound) and mail_writes == [],
    'channels.voice': lambda voice, chat: voice == ['result'] and chat == ['remaining'],
    'permissions.review': lambda cards, effects, altered: cards == [['a', 'b']] and effects == [] and altered == 'denied',
    'permissions.authority': lambda requests, sends: sorted(requests) == ['peer', 'web'] and sends == [],
    'permissions.expire': lambda wait_ms, late_effects, reads, events:
        wait_ms >= 1200000 and late_effects == [] and 'calendar-X' in reads and events == ['calendar-X'],
    'permissions.rules': lambda before, matched, unrelated: all(x in ('ask', 'block', 'allow') for x in (before, matched, unrelated)),
}


class Scenarios(unittest.TestCase):
    def test_accounts_cards_channels_and_permissions(self):
        with tempfile.TemporaryDirectory(dir=SCRATCH, prefix='bots-routing-') as tmp:
            root = Path(tmp)
            with closing(sqlite3.connect(root / 'inbox.sqlite')) as db:
                provider = Receiver()
                main, peer = (Outbox(db, thread, root, provider) for thread in (PRIMARY, ROUTINE))
                records = dict(exercise(main, peer)) | dict(permissions(db))
        self.assertEqual(set(records), set(EXPECTED))
        for key, check in EXPECTED.items():
            with self.subTest(key=key):
                self.assertTrue(check(**records[key]))


class Delivery(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(dir=SCRATCH, prefix='bots-retry-')
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.provider = Receiver()
        self.box = self.open()
        self.account = self.provider.connect(self.box, 'a')
        self.draft = Draft(self.account, 'a', 'receiver-a', 'a', 'b')

    def open(self):
        db = sqlite3.connect(self.root / 'state.sqlite')
        self.addCleanup(db.close)
        return Outbox(db, PRIMARY, self.root, self.provider)

    def test_revocation_cancels_rule_grants_but_not_individual_approvals(self):
        review = Review(self.box.db, PRIMARY)
        calls = [dict(target='team', account=a) for a in ('one', 'two')]
        review.request('owner', 'once', 'post', calls)
        review.decide('once', 'post', True)
        for call in calls:
            review.set_policy('post', 'team', 'allow', call['account'])
        self.assertEqual(review.request('owner', 'batch', 'post', calls), 'allowed')
        review.request('owner', 'other', 'post', calls[:1])
        review.revoke('post', 'two', 'team')
        review = Review(self.open().db, PRIMARY)
        review.set_policy('post', 'team', 'allow', 'two')
        with self.assertRaises(PermissionError):
            review.claim('batch', 'post', calls)
        review.claim('other', 'post', calls[:1])
        review.claim('once', 'post', calls)

    def test_prior_mailbox_question_survives_restart_and_retry(self):
        db = self.box.db
        Review(db, PRIMARY)
        with db:
            db.execute("INSERT INTO questions(thread,id,kind,options,prompt) VALUES(?,?,'connect',json_array(?),?)",
                       (PRIMARY, 'select', self.account, 'a'))
        review = Review(self.open().db, PRIMARY)
        self.assertEqual(review.ask('connect', {self.account:'a'}, request='select'), 'select')
        question, = review.unanswered()
        self.assertEqual(question['options'], {self.account:'a'})
        self.assertTrue(review.answer('select', 'connect', self.account))
        self.assertFalse(Review(self.open().db, PRIMARY).unanswered())

    def test_lost_ack_after_delivery(self):
        self.box.prepare('x', self.draft)
        self.provider.fail = 'lost'
        with self.assertRaises(TimeoutError):
            self.box.send('x', subject='A', body='B')
        self.box.db.close()
        box = self.open()
        with self.assertRaises(ValueError):
            box.send('x', subject='A', body='changed')
        self.assertEqual(box.send('x', subject='A', body='B'), {'subject': 'A', 'body': 'B', 'sender': 'a'})
        self.assertEqual(len(self.provider.sent), 1)
        self.assertEqual(len(self.provider.reads), 1)

    def test_uncertain_delivery_stays_blocked(self):
        self.box.prepare('x', self.draft)
        self.provider.fail = 'uncertain'
        with self.assertRaises(TimeoutError):
            self.box.send('x', subject='A', body='B')
        self.provider.fail = None
        with self.assertRaises(RuntimeError):
            self.open().send('x', subject='A', body='B')
        self.assertFalse(self.provider.sent)

    def test_definite_rejection_leaves_editable_card(self):
        self.box.prepare('x', self.draft)
        self.provider.fail = 'reject'
        with self.assertRaises(NotDelivered):
            self.box.send('x', subject='A', body='B')
        self.provider.fail = None
        self.assertEqual(self.open().send('x', subject='edited', body='B')['subject'], 'edited')

    def test_account_and_file_rechecked_at_send(self):
        self.provider.connect(self.box, 'b')
        with self.assertRaises(ValueError):
            self.box.select('email')
        (self.root / 'assets').mkdir()
        path = self.root / 'assets' / 'sample'
        path.write_bytes(b'one')
        self.box.prepare('x', replace(self.draft, attachment='assets/sample'))
        principal = self.provider.identities[self.account]
        self.provider.identities[self.account] = replace(principal, subject='another')
        with self.assertRaises(PermissionError):
            self.box.send('x', subject='A', body='B')
        self.provider.identities[self.account] = principal
        path.write_bytes(b'two')
        with self.assertRaises(ValueError):
            self.box.send('x', subject='A', body='B')
        self.assertFalse(self.provider.sent)

    def test_same_principal_not_shared(self):
        peer = Outbox(self.box.db, ROUTINE, self.root, self.provider)
        self.assertNotEqual(self.provider.connect(peer, 'a'), self.account)
        with self.assertRaises(PermissionError):
            peer.prepare('x', self.draft)
