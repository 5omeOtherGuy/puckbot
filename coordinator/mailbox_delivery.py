"""Authenticated submissions. Only the coordinator's owner endpoint calls send."""

import smtplib
import ssl
from email.errors import HeaderParseError
from email.headerregistry import Address
from email.message import EmailMessage
from email.policy import SMTP
from email.utils import formatdate
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator

from accounts import NotDelivered, Principal
from slack_delivery import Slack


def mailbox(value):
    if not value.isascii() or not value.isprintable():
        raise ValueError('Use one mailbox address')
    try:
        address = Address(addr_spec=value)
    except (HeaderParseError, ValueError, IndexError):
        raise ValueError('Use one mailbox address') from None
    if not address.username or not address.domain or address.addr_spec != value:
        raise ValueError('Use one mailbox address')
    return value


class Submission(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, hide_input_in_errors=True, str_min_length=1)
    host: str
    port: int = Field(default=465, ge=1, le=65535)
    sender: str
    username: str
    password: SecretStr = Field(min_length=1)
    ca_file: str | None = None

    check_sender = field_validator('sender')(mailbox)

    def login(self):
        context = ssl.create_default_context(cafile=self.ca_file)
        # Use an address literal for EHLO instead of resolving or exposing the workstation name.
        client = smtplib.SMTP_SSL(self.host, self.port, timeout=10, context=context, local_hostname='[127.0.0.1]')
        try:
            address = client.sock.getsockname()[0]
            client.local_hostname = f'[IPv6:{address}]' if ':' in address else f'[{address}]'
            client.login(self.username, self.password.get_secret_value())
        except Exception:
            client.close()
            raise
        return client


class Deliveries:
    def __init__(self):
        self.routes = {}

    def bind(self, account, principal, submission: Submission | Slack):
        self.routes[account] = (principal, submission)

    def identity(self, account):
        if account not in self.routes:
            raise PermissionError('No sending connection for this account')
        return self.routes[account][0]

    def can_reach(self, account, destination):
        provider = self.routes[account][1]
        if isinstance(provider, Slack):
            return provider.accepts(destination)
        return mailbox(destination) == destination

    def check_login(self, account):
        self.identity(account)
        provider = self.routes[account][1]
        if isinstance(provider, Slack):
            provider.check()
        else:
            provider.login().close()

    def send(self, request, draft, data):
        principal = self.identity(draft.account)
        provider = self.routes[draft.account][1]
        if isinstance(provider, Slack):
            return provider.send(draft)
        message = EmailMessage(policy=SMTP)
        try:
            message['From'] = principal.sender
            message['To'] = mailbox(draft.destination)
            message['Date'] = formatdate(localtime=False, usegmt=True)
            message['Message-ID'] = f'<{request}@{principal.sender.rsplit("@",1)[1]}>'
            message['Subject'] = draft.subject
            message.set_content(draft.body, cte='quoted-printable')
            if data is not None:
                message.add_attachment(data, maintype='application', subtype='octet-stream', filename=Path(draft.attachment).name)
            raw = message.as_bytes()
            client = provider.login()
        except (OSError, ValueError):
            raise NotDelivered('Check the message and account connection') from None
        try:
            client.sendmail(principal.sender, [draft.destination], raw)
        except (smtplib.SMTPResponseException, smtplib.SMTPRecipientsRefused):
            raise NotDelivered('The mail server refused this message') from None
        finally:
            client.close()
        return dict(sender=principal.sender, destination=draft.destination, subject=draft.subject,
                    body=draft.body, message_id=str(message['Message-ID']))

    def lookup(self, account, request):
        # Neither transport guarantees readback after a lost acknowledgment.
        return None
