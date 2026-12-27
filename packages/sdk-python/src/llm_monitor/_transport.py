"""Queue and background sender."""

from __future__ import annotations

import json
import os
import random
import re
import threading
import time
import urllib.error
import urllib.request
import uuid
import weakref
from collections import OrderedDict
from email.utils import parsedate_to_datetime
from typing import Any, Callable, NamedTuple, Optional

from ._json import dumps

VERSION = "0.1.0"
_BASE_DELAY = 0.5
_MAX_DELAY = 30.0
_MAX_RETRY_AFTER = 300.0
_EVENT_OVERHEAD = 80


class Stats(NamedTuple):
    #: Waiting or being sent.
    queued: int
    #: Accepted by the server, or already known to it.
    sent: int
    #: Given up: queue full, retries used up, or refused as a whole.
    dropped: int
    #: Refused by the server as not valid.
    rejected: int


class Response(NamedTuple):
    status: int
    body: bytes
    retry_after: Optional[float]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect means a wrong address, and following it could carry the key to another host."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def request(url: str, api_key: str, timeout: float, body: Optional[bytes] = None) -> Response:
    """One HTTP exchange. Raises only when there was no answer."""
    headers = {"Authorization": f"Bearer {api_key}", "User-Agent": f"llm-monitor-python/{VERSION}"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    message = urllib.request.Request(url, data=body, headers=headers, method="GET" if body is None else "POST")
    try:
        with _opener.open(message, timeout=timeout) as answer:
            return Response(answer.status, answer.read(), None)
    except urllib.error.HTTPError as error:
        with error:
            return Response(error.code, b"", parse_retry_after(error.headers.get("Retry-After")))


def parse_retry_after(value: Optional[str]) -> Optional[float]:
    """Seconds or a date, held between 0 and 5 minutes."""
    if not value:
        return None
    try:
        seconds = float(value) if re.fullmatch(r"\d+(\.\d+)?", value) else parsedate_to_datetime(value).timestamp() - time.time()
    except (ValueError, TypeError, OverflowError):
        return None
    return min(max(seconds, 0.0), _MAX_RETRY_AFTER)


def reason(error: BaseException) -> str:
    """Only the class of an error: its message can quote headers, and with them the key."""
    inner = getattr(error, "reason", None)
    return type(inner if isinstance(inner, BaseException) else error).__name__


class _Event:
    """Values are JSON text already, so updating an event never writes its large fields again."""

    __slots__ = ("id", "type", "fields", "metadata", "bytes")

    def __init__(self, type_: str) -> None:
        self.id = str(uuid.uuid4())
        self.type = type_
        self.fields: dict[str, bytes] = {}
        self.metadata: dict[str, bytes] = {}
        self.bytes = _EVENT_OVERHEAD

    def update(self, target: dict[str, bytes], values: dict[str, bytes]) -> int:
        change = 0
        for name, value in values.items():
            old = target.get(name)
            extra = len(name.encode("utf-8", "replace")) + 6
            change += len(value) + extra - (len(old) + extra if old is not None else 0)
            target[name] = value
        self.bytes += change
        return change

    def write(self) -> bytes:
        fields = dict(self.fields)
        if self.metadata:
            fields["metadata"] = b"{" + _members(self.metadata) + b"}"
        head = f'{{"id":{dumps(self.id)},"type":"{self.type}","body":{{'.encode()
        return head + _members(fields) + b"}}"


def _members(values: dict[str, bytes]) -> bytes:
    return b",".join(encode(name) + b":" + value for name, value in values.items())


def encode(value: Any) -> bytes:
    """JSON as UTF-8. Half a surrogate pair has no UTF-8 form and becomes a question mark."""
    return dumps(value).encode("utf-8", "replace")


class Transport:
    """One daemon thread sends one request at a time, so updates to a span reach the server in order."""

    def __init__(
        self,
        url: str,
        api_key: str,
        warn: Callable[[str, str], None],
        flush_interval: float,
        max_batch_size: int,
        max_batch_bytes: int,
        max_queue_size: int,
        max_queue_bytes: int,
        request_timeout: float,
        max_retries: int,
    ) -> None:
        self._url = f"{url}/api/v1/ingest"
        self._api_key = api_key
        self._warn = warn
        self._flush_interval = flush_interval
        self._max_batch_size = max_batch_size
        self._max_batch_bytes = max_batch_bytes
        self._max_queue_size = max_queue_size
        self._max_queue_bytes = max_queue_bytes
        self._request_timeout = request_timeout
        self._max_retries = max_retries
        self._sent = self._dropped = self._rejected = 0
        self._closed = False
        self._reset()
        _transports.add(self)

    def _reset(self) -> None:
        self._lock = threading.Condition()
        self._queue: OrderedDict[tuple[str, str], _Event] = OrderedDict()
        self._queued_bytes = 0
        self._in_flight = 0
        self._flushing = 0
        self._flush_calls = 0
        self._oldest_at = 0.0
        self._thread: Optional[threading.Thread] = None

    def after_fork_in_child(self) -> None:
        """The thread does not exist in a child, a lock may be held for ever, and the parent sends the queue."""
        self._sent = self._dropped = self._rejected = 0
        self._reset()

    @property
    def stats(self) -> Stats:
        with self._lock:
            return Stats(len(self._queue) + self._in_flight, self._sent, self._dropped, self._rejected)

    def add(self, type_: str, id_: str, fields: dict[str, bytes], metadata: dict[str, bytes]) -> None:
        """Updates of a trace or span that still waits here become one event."""
        overflow = False
        with self._lock:
            if self._closed:
                return
            if not self._queue:
                self._oldest_at = time.monotonic()
            event = self._queue.get((type_, id_))
            if event is None:
                event = self._queue[(type_, id_)] = _Event(type_)
                self._queued_bytes += event.bytes
            self._queued_bytes += event.update(event.fields, fields) + event.update(event.metadata, metadata)
            while len(self._queue) > self._max_queue_size or (self._queued_bytes > self._max_queue_bytes and len(self._queue) > 1):
                self._pop()
                self._dropped += 1
                overflow = True
            self._start()
            if self._is_due():
                self._lock.notify_all()
        if overflow:
            self._warn("overflow", "The queue is full, so the oldest events are dropped. Is the server reachable?")

    def flush(self, timeout: float) -> bool:
        """True when everything queued before the call was sent, False at the deadline or when some was dropped."""
        deadline = time.monotonic() + timeout
        with self._lock:
            queued = len(self._queue) + self._in_flight
            if not queued:
                return True
            if not self._start():
                return False
            # Events leave in order, so it is enough to count how many are done.
            target = self._handled() + queued
            dropped = self._dropped
            self._flushing += 1
            self._flush_calls += 1
            self._lock.notify_all()
            try:
                while self._handled() < target:
                    left = deadline - time.monotonic()
                    if left <= 0 or self._closed:
                        return False
                    self._lock.wait(left)
                return self._dropped == dropped
            finally:
                self._flushing -= 1

    def close(self, timeout: float) -> bool:
        complete = self.flush(timeout)
        with self._lock:
            self._closed = True
            # A request that is still running belongs to a daemon thread and cannot hold up the exit.
            self._dropped += len(self._queue) + self._in_flight
            self._in_flight = 0
            self._queue.clear()
            self._queued_bytes = 0
            self._lock.notify_all()
        return complete

    # The methods below run with the lock held.

    def _handled(self) -> int:
        return self._sent + self._dropped + self._rejected

    def _is_due(self) -> bool:
        return bool(self._flushing) or len(self._queue) >= self._max_batch_size or self._queued_bytes >= self._max_batch_bytes

    def _pop(self) -> _Event:
        _, event = self._queue.popitem(last=False)
        self._queued_bytes -= event.bytes
        return event

    def _start(self) -> bool:
        if self._thread is None or not self._thread.is_alive():
            thread = threading.Thread(target=self._run, name="llm-monitor", daemon=True)
            try:
                thread.start()
            except RuntimeError:  # The interpreter is shutting down.
                return False
            self._thread = thread
        return True

    def _take(self) -> list[_Event]:
        events: list[_Event] = []
        size = 0
        while self._queue and len(events) < self._max_batch_size:
            following = next(iter(self._queue.values())).bytes
            if events and size + following > self._max_batch_bytes:
                break
            events.append(self._pop())
            size += following
        return events

    # The sender thread.

    def _run(self) -> None:
        lock = self._lock
        while True:
            with lock:
                while not self._closed and not self._ready():
                    lock.wait(self._wait_time())
                if self._closed:
                    return
                events = self._take()
                self._in_flight = len(events)
                self._oldest_at = time.monotonic()
            try:
                self._deliver(events)
            except Exception:
                self._finish(dropped=self._in_flight)
                self._warn("internal", "Sending failed unexpectedly.")

    def _ready(self) -> bool:
        return bool(self._queue) and (self._is_due() or self._wait_time() == 0)

    def _wait_time(self) -> Optional[float]:
        return max(self._oldest_at + self._flush_interval - time.monotonic(), 0) if self._queue else None

    def _finish(self, sent: int = 0, dropped: int = 0, rejected: int = 0) -> None:
        with self._lock:
            if self._closed:  # `close` has counted these events already.
                return
            self._in_flight -= sent + dropped + rejected
            self._sent += sent
            self._dropped += dropped
            self._rejected += rejected
            self._lock.notify_all()

    def _deliver(self, events: list[_Event]) -> None:
        # Written once, so every retry repeats the same event ids and the server can skip duplicates.
        body = b'{"events":[' + b",".join(event.write() for event in events) + b"]}"
        count = len(events)
        attempt = 0
        while True:
            retry_after = None
            try:
                response = request(self._url, self._api_key, self._request_timeout, body)
            except Exception as error:
                problem = reason(error)
            else:
                status = response.status
                if 200 <= status < 300:
                    return self._count(response.body, count)
                if status == 413 and count > 1:
                    self._deliver(events[: count // 2])
                    return self._deliver(events[count // 2 :])
                if status != 429 and status < 500:
                    self._finish(dropped=count)
                    hint = " Check the API key." if status == 401 else ""
                    return self._warn(f"status-{status}", f"The server refused a batch with status {status}; it is not sent again.{hint}")
                problem = f"status {status}"
                retry_after = response.retry_after
            if attempt >= self._max_retries:
                self._finish(dropped=count)
                return self._warn("undelivered", f"Events could not be delivered and were dropped ({problem}).")
            self._warn("retry", f"The server cannot be reached or is busy ({problem}). Retrying in the background.")
            backoff = min(_BASE_DELAY * 2**attempt, _MAX_DELAY) * random.uniform(0.5, 1)
            attempt += 1
            if not self._sleep(retry_after, backoff):
                return None

    def _sleep(self, retry_after: Optional[float], backoff: float) -> bool:
        """A flush may cut a backoff short, but not a wait the server asked for. False when closed."""
        until = time.monotonic() + (backoff if retry_after is None else retry_after)
        with self._lock:
            calls = self._flush_calls
            while not self._closed:
                left = until - time.monotonic()
                if left <= 0 or (retry_after is None and self._flush_calls != calls):
                    return True
                self._lock.wait(left)
            return False

    def _count(self, body: bytes, count: int) -> None:
        rejected: list[Any] = []
        try:
            found = json.loads(body).get("rejected")
            rejected = found if isinstance(found, list) else []
        except Exception:
            pass  # A 2xx without a readable body still means the batch arrived.
        refused = min(len(rejected), count)
        self._finish(sent=count - refused, rejected=refused)
        if refused:
            try:
                issue = rejected[0]["issues"][0]
                detail = f" {issue['path']}: {str(issue['message'])[:200]}"
            except Exception:
                detail = ""
            self._warn("rejected", f"The server rejected an event.{detail}")


_transports: "weakref.WeakSet[Transport]" = weakref.WeakSet()


def _after_fork_in_child() -> None:
    for transport in list(_transports):
        transport.after_fork_in_child()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_after_fork_in_child)
