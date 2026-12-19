"""Create calendar entries without inviting attendees or overwriting an existing resource."""

import ssl
from datetime import UTC, datetime
from hashlib import sha256
from urllib.parse import urlsplit

import httpx
from icalendar import Calendar, Event
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

from accounts import Principal
from review import encode

CALENDAR = 'Add to calendar'


class Content(BaseModel):
    model_config = ConfigDict(extra='forbid', hide_input_in_errors=True)
    title: str = Field(min_length=1, max_length=256, pattern=r'^[^\r\n]+$')
    notes: str = Field(default='', max_length=2000)

    @field_validator('title')
    @classmethod
    def title_present(cls, value):
        if not value.strip():
            raise ValueError('Give the event a title')
        return value


class Appointment(Content):
    target: str = Field(pattern=r'^[A-Za-z0-9_-]{1,96}$')
    start: AwareDatetime
    end: AwareDatetime

    @model_validator(mode='after')
    def interval(self):
        self.start, self.end = self.start.astimezone(UTC), self.end.astimezone(UTC)
        if self.end <= self.start or self.start.microsecond or self.end.microsecond:
            raise ValueError('Use whole seconds and an end after the start')
        return self


class Collection(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, hide_input_in_errors=True, str_min_length=1)
    name: str = Field(max_length=80)
    url: str
    username: str
    password: SecretStr = Field(min_length=1)
    ca_file: str | None = None

    @field_validator('url')
    @classmethod
    def collection_url(cls, value):
        parts = urlsplit(value)
        if (parts.scheme != 'https' or not parts.hostname or parts.username is not None or parts.query
                or parts.fragment or not parts.path.endswith('/') or not parts.path.strip('/')):
            raise ValueError('Use a CalDAV HTTPS collection URL ending in /')
        return value

    def principal(self):
        return Principal('calendar', encode([self.url, self.username]), self.name)

    def save(self, account, appointments):
        context = ssl.create_default_context(cafile=self.ca_file)
        try:
            with httpx.Client(base_url=self.url, auth=(self.username, self.password.get_secret_value()),
                              verify=context, timeout=10, trust_env=False) as client:
                return [save_event(client, account, entry) for entry in appointments]
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            raise RuntimeError('Could not verify the saved calendar entries') from None


def save_event(client, account, entry):
    # The event ID survives a new approval request. Only a conditional create can follow a missing read.
    uid = sha256(encode([account, entry.target]).encode()).hexdigest()
    path = uid + '.ics'
    response = client.get(path)
    if response.status_code == 404:
        calendar = Calendar()
        calendar.add('prodid', '-//Amp Bots//Calendar//EN')
        calendar.add('version', '2.0')
        event = Event()
        for key, value in [('uid', uid), ('dtstamp', datetime.now(UTC)), ('dtstart', entry.start),
                           ('dtend', entry.end), ('summary', entry.title), ('description', entry.notes)]:
            event.add(key, value)
        calendar.add_component(event)
        created = client.put(path, content=calendar.to_ical(), headers={'If-None-Match':'*', 'Content-Type':'text/calendar; charset=utf-8'})
        if created.status_code != 412:
            created.raise_for_status()
        response = client.get(path)
    saved, = Calendar.from_ical(response.raise_for_status().content).walk('VEVENT')
    if (str(saved['UID']) != uid or str(saved['SUMMARY']) != entry.title or str(saved.get('DESCRIPTION','')) != entry.notes
            or saved.decoded('DTSTART') != entry.start or saved.decoded('DTEND') != entry.end
            or any(key in saved for key in ('RRULE', 'RDATE', 'ATTENDEE', 'RECURRENCE-ID'))):
        raise RuntimeError('The calendar already contains a different event')
    return entry.model_dump(mode='json') | {'uid':uid, 'account':account}
