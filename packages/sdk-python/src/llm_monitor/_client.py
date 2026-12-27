from __future__ import annotations

import atexit
import contextvars
import functools
import json
import logging
import math
import os
import re
import time
import urllib.parse
import uuid
import weakref
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Mapping, Optional, TypeVar, Union, cast

from ._json import cut, to_json
from ._prompt import Prompt
from ._transport import Stats, Transport, encode, reason, request

Time = Union[datetime, float, int, str]
#: ``(value, field) -> value``; field is ``input``, ``output``, ``metadata`` or ``error``.
Redact = Callable[[Any, str], Any]
_F = TypeVar("_F", bound=Callable[..., Any])
_N = TypeVar("_N", bound="_Node")

# The server keeps 256 KB of an input or output. Sending more would only cost bandwidth.
_MAX_CONTENT = 200_000
_MAX_METADATA = 30_000
_MAX_ERROR = 8_000
_MAX_INT = 2_147_483_647
_MAX_PROMPTS = 200
_RETRY_PROMPT = 10.0
_ID = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
_GUID = re.compile(r"[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
_KINDS = {"llm", "embedding", "retrieval", "tool", "agent", "chain", "other"}
_logger = logging.getLogger("llm_monitor")

_current: contextvars.ContextVar[Optional["_Node"]] = contextvars.ContextVar("llm_monitor_current", default=None)


def _safe(method: _F) -> _F:
    """Monitoring must not break the application, so what goes wrong inside a method is only reported."""

    @functools.wraps(method)
    def wrapper(self: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            return method(self, *args, **kwargs)
        except Exception:
            client = self if isinstance(self, LLMMonitor) else self._client
            client._warn("internal", "Something could not be recorded.")
            return None

    return cast(_F, wrapper)


def _parse_time(value: Optional[Time]) -> Optional[datetime]:
    """Seconds since 1970, an ISO 8601 text, or a datetime. As usual in Python, one without a zone is local time."""
    if value is None or isinstance(value, bool):
        return None
    try:
        if isinstance(value, str):
            value = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
        moment = value.astimezone(timezone.utc) if isinstance(value, datetime) else datetime.fromtimestamp(value, timezone.utc)
    except (ValueError, OverflowError, OSError, TypeError, AttributeError):
        return None
    return moment if moment.year >= 1970 else None


def _iso(moment: datetime) -> str:
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _text(value: Any, limit: int) -> Optional[str]:
    if value is None or value == "":
        return None
    text = str(value)[:limit]
    # The server counts UTF-16 units, where an emoji is two.
    return text if len(text.encode("utf-16-le", "replace")) <= limit * 2 else text[: limit // 2]


def _clamp(value: Any, fallback: float, low: float, high: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or math.isnan(value):
        return fallback
    return min(max(value, low), high)


class _Node:
    """What a trace and a span share. Use it as a context manager, or call ``end`` yourself."""

    id: str
    trace_id: str

    def __init__(self, client: "LLMMonitor", id_: Any, started_at: Optional[Time]) -> None:
        self._client = client
        self.id = client._id(id_)
        given = _parse_time(started_at)
        self._start = given or datetime.now(timezone.utc)
        # A steady clock, so a clock correction cannot give a negative latency.
        self._origin = None if given else time.monotonic()
        self._failed = False
        self._ended = False
        self._tokens: list[contextvars.Token[Optional[_Node]]] = []

    def _end_time(self, ended_at: Optional[Time]) -> str:
        given = _parse_time(ended_at)
        if given is None and self._origin is None:
            given = datetime.now(timezone.utc)
        if given is None:
            given = self._start + timedelta(seconds=time.monotonic() - cast(float, self._origin))
        return _iso(max(given, self._start))

    def _status(self, wanted: Any) -> str:
        return wanted if wanted in ("ok", "error") else "error" if self._failed else "ok"

    def start_span(self, name: Optional[str] = None, **options: Any) -> "Span":
        """Starts a span inside this one. Takes the arguments of :meth:`LLMMonitor.start_span`."""
        return Span(self._client, self.trace_id, self._parent_id(), name=name, **options)

    def record_generation(self, name: Optional[str] = None, **generation: Any) -> "Span":
        """Records a finished model call here. Takes the arguments of :meth:`LLMMonitor.record_generation`."""
        return _record(self._client, self.trace_id, self._parent_id(), name, generation)

    def _parent_id(self) -> Optional[str]:
        return None

    def record_error(self, error: Any) -> None:
        raise NotImplementedError

    def end(self) -> None:
        raise NotImplementedError

    def __enter__(self: _N) -> _N:
        self._tokens.append(_current.set(self))
        return self

    def __exit__(self, kind: Any, error: Optional[BaseException], traceback: Any) -> None:
        """Ends the run. An error is recorded and goes on unchanged."""
        try:
            if self._tokens:
                _current.reset(self._tokens.pop())
        except ValueError:
            pass  # Left in another context than it was entered in, for example by an async generator.
        # A generator that is closed early did not fail.
        if error is not None and not isinstance(error, GeneratorExit):
            self.record_error(error)
        self.end()


class Trace(_Node):
    def __init__(
        self,
        client: "LLMMonitor",
        name: Optional[str] = None,
        *,
        id: Optional[str] = None,
        user_id: Optional[str] = None,
        session_id: Optional[str] = None,
        tags: Optional[list[str]] = None,
        metadata: Optional[Mapping[str, Any]] = None,
        started_at: Optional[Time] = None,
    ) -> None:
        super().__init__(client, id, started_at)
        self.trace_id = self.id
        #: Sent again with the end, so a trace stays readable if its first event was lost.
        self._identity: dict[str, Any] = {"startedAt": _iso(self._start)}
        self._begin(name, user_id, session_id, tags, metadata)

    @_safe
    def _begin(self, name: Any, user_id: Any, session_id: Any, tags: Any, metadata: Any) -> None:
        self._identity.update(name=_text(name, 500), userId=_text(user_id, 200), sessionId=_text(session_id, 200))
        if isinstance(tags, (list, tuple, set, frozenset)):
            self._identity["tags"] = [text for text in (_text(tag, 100) for tag in tags) if text][:20]
        self._client._send("trace", self.id, {**self._identity, "status": "running"}, metadata=metadata)

    @_safe
    def set_metadata(self, metadata: Optional[Mapping[str, Any]] = None, **values: Any) -> None:
        """Adds keys to the metadata. Other keys stay."""
        self._client._send("trace", self.id, {}, metadata={**(metadata or {}), **values})

    @_safe
    def record_error(self, error: Any) -> None:
        """Marks the trace as failed. A trace has no error field, so the error is kept in its metadata under ``error``."""
        self._failed = True
        body = {"status": "error"} if self._ended else {}
        self._client._send("trace", self.id, body, metadata={"error": self._client._error(error)})

    @_safe
    def end(self, *, status: Optional[str] = None, metadata: Optional[Mapping[str, Any]] = None, ended_at: Optional[Time] = None) -> None:
        """Ends the trace. Only the first call counts."""
        if self._ended:
            return
        self._ended = True
        self._client._send(
            "trace", self.id, {**self._identity, "status": self._status(status), "endedAt": self._end_time(ended_at)}, metadata=metadata
        )


class Span(_Node):
    def __init__(
        self,
        client: "LLMMonitor",
        trace_id: str,
        parent_id: Optional[str],
        name: Optional[str] = None,
        *,
        id: Optional[str] = None,
        kind: Optional[str] = None,
        provider: Optional[str] = None,
        model: Optional[str] = None,
        input: Any = None,
        metadata: Optional[Mapping[str, Any]] = None,
        prompt_version_id: Optional[str] = None,
        started_at: Optional[Time] = None,
    ) -> None:
        super().__init__(client, id, started_at)
        self.trace_id = trace_id
        #: Set when this span has a trace of its own, which ends with it.
        self._own_trace: Optional[Trace] = None
        self._usage: dict[str, Any] = {}
        #: Sent again with the end, so a span stays readable if its first event was lost.
        self._identity: dict[str, Any] = {"traceId": trace_id, "parentSpanId": parent_id, "startedAt": _iso(self._start)}
        self._begin(name, kind, provider, model, input, metadata, prompt_version_id)

    @_safe
    def _begin(self, name: Any, kind: Any, provider: Any, model: Any, input: Any, metadata: Any, prompt_version_id: Any) -> None:
        self._identity.update(
            name=_text(name, 500) or _text(model, 200),
            kind=kind if isinstance(kind, str) and kind in _KINDS else None,
            provider=_text(provider, 100),
            model=_text(model, 200),
            promptVersionId=self._client._prompt_version(prompt_version_id),
        )
        self._client._send("span", self.id, {**self._identity, "status": "running"}, {"input": input}, metadata)

    def _parent_id(self) -> Optional[str]:
        return self.id

    def _update(self, body: Mapping[str, Any], content: Optional[Mapping[str, Any]] = None, metadata: Optional[Mapping[str, Any]] = None) -> None:
        self._client._send("span", self.id, {"traceId": self.trace_id, **body}, content or {}, metadata)

    @_safe
    def set_metadata(self, metadata: Optional[Mapping[str, Any]] = None, **values: Any) -> None:
        """Adds keys to the metadata. Other keys stay."""
        self._update({}, metadata={**(metadata or {}), **values})

    @_safe
    def record_usage(
        self,
        *,
        input_tokens: Optional[int] = None,
        cached_input_tokens: Optional[int] = None,
        output_tokens: Optional[int] = None,
        cost_usd: Optional[float] = None,
        ttft_ms: Optional[float] = None,
    ) -> None:
        """Token counts and cost. ``input_tokens`` includes the cached ones. Leave ``cost_usd`` out
        unless you know the real cost: the server works it out from its price table."""
        self._update(self._add_usage(input_tokens, cached_input_tokens, output_tokens, cost_usd, ttft_ms))

    def _add_usage(self, input_tokens: Any, cached: Any, output_tokens: Any, cost_usd: Any, ttft_ms: Any) -> dict[str, Any]:
        def number(value: Any, limit: float, whole: bool = False) -> Any:
            kinds = int if whole else (int, float)
            return value if isinstance(value, kinds) and not isinstance(value, bool) and 0 <= value <= limit else None

        sent = {
            "inputTokens": number(input_tokens, _MAX_INT, True),
            "cachedInputTokens": number(cached, _MAX_INT, True),
            "outputTokens": number(output_tokens, _MAX_INT, True),
            "costUsd": number(cost_usd, 1_000_000),
            "ttftMs": number(ttft_ms, _MAX_INT),
        }
        self._usage.update((name, value) for name, value in sent.items() if value is not None)
        # Checked together with what came before, because the server would refuse the whole event.
        if self._usage.get("cachedInputTokens", 0) > self._usage.get("inputTokens", _MAX_INT):
            del self._usage["cachedInputTokens"]
            self._client._warn("cached", "cached_input_tokens was left out: input_tokens must include the cached tokens.")
        return self._usage

    @_safe
    def record_error(self, error: Any) -> None:
        """Records the class and message of an error. The span then ends as failed."""
        self._failed = True
        self._update({"error": self._client._error(error)})

    @_safe
    def end(
        self,
        *,
        output: Any = None,
        status: Optional[str] = None,
        error: Any = None,
        model: Optional[str] = None,
        input_tokens: Optional[int] = None,
        cached_input_tokens: Optional[int] = None,
        output_tokens: Optional[int] = None,
        cost_usd: Optional[float] = None,
        ttft_ms: Optional[float] = None,
        metadata: Optional[Mapping[str, Any]] = None,
        ended_at: Optional[Time] = None,
    ) -> None:
        """Ends the span. Only the first call counts. ``model`` is the one that really answered."""
        if self._ended:
            return
        self._ended = True
        try:
            if error is not None:
                self.record_error(error)
            body = {
                **self._identity,
                **self._add_usage(input_tokens, cached_input_tokens, output_tokens, cost_usd, ttft_ms),
                "status": self._status(status),
                "endedAt": self._end_time(ended_at),
            }
            if model:
                body["model"] = _text(model, 200)
            self._update(body, {"output": output}, metadata)
        finally:
            if self._own_trace:
                self._own_trace.end(status=self._status(status), ended_at=ended_at)


_SPAN_OPTIONS = ("id", "provider", "model", "input", "metadata", "prompt_version_id")


def _period(started_at: Any, ended_at: Any, latency_ms: Any) -> tuple[datetime, datetime]:
    """When a finished call started and ended, from whichever of the three are known."""
    known = isinstance(latency_ms, (int, float)) and 0 <= latency_ms <= _MAX_INT
    lasted = timedelta(milliseconds=latency_ms if known else 0)
    start, end = _parse_time(started_at), _parse_time(ended_at)
    if end is None:
        end = start + lasted if start and known else datetime.now(timezone.utc)
    return start or end - lasted, end


def _record(client: "LLMMonitor", trace_id: str, parent_id: Optional[str], name: Optional[str], call: dict[str, Any]) -> Span:
    start, end = _period(call.pop("started_at", None), call.pop("ended_at", None), call.pop("latency_ms", None))
    options = {key: call.pop(key) for key in _SPAN_OPTIONS if key in call}
    span = Span(client, trace_id, parent_id, name, kind=call.pop("kind", None) or "llm", started_at=start, **options)
    span.end(ended_at=end, **call)
    return span


class LLMMonitor:
    """Sends traces to LLM Monitor from a background thread.

    Create one per process. Recording returns at once and does not raise because of monitoring:
    problems are reported once each, without the API key. Without a key nothing is sent.

    :param api_key: project API key; falls back to ``LLM_MONITOR_API_KEY``.
    :param base_url: falls back to ``LLM_MONITOR_BASE_URL``, then ``http://localhost:3100``.
    :param capture_content: ``False`` never sends inputs and outputs. Names, metadata and errors are still sent.
    :param redact: called as ``redact(value, field)`` with a copy of every input, output, metadata object and
        error message. Return what may be sent. If it raises, a placeholder is sent, never the original.
    :param flush_interval: longest time in seconds an event waits before it is sent.
    :param max_batch_bytes: keep it below the server's body limit of 4 MB.
    :param max_queue_size: events held in memory; the oldest are dropped past this.
    :param max_retries: tries after the first one, for network errors, 429 and 5xx.
    :param flush_on_exit: send what is left at interpreter exit, for up to two seconds.
    :param on_warning: receives warnings. They go to the ``llm_monitor`` logger by default.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        *,
        enabled: bool = True,
        capture_content: bool = True,
        redact: Optional[Redact] = None,
        flush_interval: float = 2.0,
        max_batch_size: int = 100,
        max_batch_bytes: int = 3_000_000,
        max_queue_size: int = 10_000,
        max_queue_bytes: int = 32_000_000,
        request_timeout: float = 10.0,
        max_retries: int = 8,
        flush_on_exit: bool = True,
        on_warning: Optional[Callable[[str], None]] = None,
    ) -> None:
        self._capture_content = capture_content
        self._redact = redact
        self._on_warning = on_warning
        self._warned: set[str] = set()
        self._prompts: dict[tuple[str, Optional[int]], tuple[Optional[Prompt], float]] = {}
        self._timeout = _clamp(request_timeout, 10.0, 0.001, 300)
        self._transport: Optional[Transport] = None

        key = str(api_key or os.environ.get("LLM_MONITOR_API_KEY") or "").strip()
        if not key or not enabled:
            return
        address = str(base_url or os.environ.get("LLM_MONITOR_BASE_URL") or "http://localhost:3100").strip()
        # An invalid header value would make the HTTP client raise an error that quotes the key.
        if not re.fullmatch(r"[\x21-\x7e]+", key):
            return self._warn("key", "The API key has characters that are not valid. Nothing will be sent.")
        if not re.fullmatch(r"https?://[^/?#@\s]+(/[^?#\s]*)?", address):
            return self._warn("url", "base_url must be an http or https address. Nothing will be sent.")
        # Names without a dot are this machine or a container network.
        if re.match(r"http://(?!127\.|\[::1\]|[^.:/]+(?:[:/]|$))", address):
            self._warn("http", "The API key and all content travel unencrypted. Use an https address for base_url.")
        self._api_key = key
        self._url = address.rstrip("/")
        self._transport = Transport(
            self._url,
            key,
            self._warn,
            flush_interval=_clamp(flush_interval, 2.0, 0, 600),
            max_batch_size=int(_clamp(max_batch_size, 100, 1, 500)),
            max_batch_bytes=int(_clamp(max_batch_bytes, 3_000_000, 1_000, 100_000_000)),
            max_queue_size=int(_clamp(max_queue_size, 10_000, 1, 1_000_000)),
            max_queue_bytes=int(_clamp(max_queue_bytes, 32_000_000, 1_000, 1_000_000_000)),
            request_timeout=self._timeout,
            max_retries=int(_clamp(max_retries, 8, 0, 100)),
        )
        if flush_on_exit:
            atexit.register(_flush_at_exit, weakref.ref(self))

    def __repr__(self) -> str:
        return f"<LLMMonitor enabled={self.enabled}>"

    @property
    def enabled(self) -> bool:
        """``False`` without a key, with ``enabled=False``, or with an address that is not valid."""
        return self._transport is not None

    @property
    def stats(self) -> Stats:
        return self._transport.stats if self._transport else Stats(0, 0, 0, 0)

    def start_trace(self, name: Optional[str] = None, **options: Any) -> Trace:
        """Starts a trace. Use it with ``with``, or call ``end`` yourself.

        Options: ``id``, ``user_id``, ``session_id``, ``tags``, ``metadata``, ``started_at``.
        """
        return Trace(self, name, **options)

    def start_span(self, name: Optional[str] = None, **options: Any) -> Span:
        """Starts a span inside the current ``with`` block of a trace or span, or in a trace of its own.

        Options: ``id``, ``kind``, ``provider``, ``model``, ``input``, ``metadata``, ``prompt_version_id``, ``started_at``.
        """
        current = _current.get()
        if current is not None and current._client is self:
            return current.start_span(name, **options)
        trace = self.start_trace(name or options.get("model"), started_at=options.get("started_at"))
        span = trace.start_span(name, **options)
        span._own_trace = trace
        return span

    def record_generation(self, name: Optional[str] = None, **generation: Any) -> Span:
        """Records a finished model call inside the current ``with`` block, or as a trace of its own.

        Takes the options of :meth:`start_span` and of :meth:`Span.end`, and ``latency_ms`` for
        when ``started_at`` or ``ended_at`` is not known.
        """
        current = _current.get()
        if current is not None and current._client is self:
            return current.record_generation(name, **generation)
        start, end = _period(generation.get("started_at"), generation.get("ended_at"), generation.get("latency_ms"))
        generation.update(started_at=start, ended_at=end)
        trace = self.start_trace(name or generation.get("model"), started_at=start)
        failed = generation.get("status") or ("error" if generation.get("error") is not None else None)
        span = trace.record_generation(name, **generation)
        trace.end(ended_at=end, status=failed)
        return span

    def flush(self, timeout: float = 5.0) -> bool:
        """Sends what is queued and waits for it. ``False`` if some was dropped or the deadline passed."""
        return self._transport.flush(_clamp(timeout, 5.0, 0, 600)) if self._transport else True

    def shutdown(self, timeout: float = 5.0) -> bool:
        """Flushes, then stops for good. What is left at the deadline is dropped. Later calls do nothing."""
        return self._transport.close(_clamp(timeout, 5.0, 0, 600)) if self._transport else True

    def get_prompt(self, slug: str, version: Optional[int] = None, *, cache_ttl: float = 60.0) -> Optional[Prompt]:
        """The published version of a prompt, or a given version. This one waits for the server.

        When the server cannot be reached the last known version is returned, or ``None``.
        """
        if not self._transport:
            return None
        key = (slug, version)
        known, until = self._prompts.get(key, (None, 0.0))
        if until > time.monotonic():
            return known
        try:
            query = "" if version is None else "?" + urllib.parse.urlencode({"version": version})
            response = request(f"{self._url}/api/v1/prompts/{urllib.parse.quote(slug, safe='')}{query}", self._api_key, self._timeout)
            if response.status == 404:
                self._warn(f"prompt-404:{slug[:200]}", "A prompt was not found, or it has no published version.")
                return self._remember(key, None, _RETRY_PROMPT)
            if response.status == 200:
                data = json.loads(response.body)
                fields = {name: data[name] for name in ("id", "slug", "name", "version", "status", "messages", "variables")}
                return self._remember(key, Prompt(version_id=data["versionId"], **fields), cache_ttl)
            problem = f"status {response.status}"
        except Exception as error:
            problem = reason(error)
        self._warn("prompt", f"A prompt could not be loaded ({problem}).{' Using the last known version.' if known else ''}")
        # Remembered for a moment too, so an unreachable server does not delay every call.
        return self._remember(key, known, _RETRY_PROMPT)

    def _remember(self, key: tuple[str, Optional[int]], prompt: Optional[Prompt], seconds: float) -> Optional[Prompt]:
        if len(self._prompts) >= _MAX_PROMPTS:
            self._prompts.clear()
        self._prompts[key] = (prompt, time.monotonic() + seconds)
        return prompt

    # --- Used by traces and spans ---------------------------------------------------

    def _warn(self, kind: str, message: str) -> None:
        if kind in self._warned or len(self._warned) > 100:
            return
        self._warned.add(kind)
        try:
            if self._on_warning:
                self._on_warning(message)
            else:
                _logger.warning(message)
        except Exception:
            pass  # A broken logger must not reach the application either.

    def _id(self, wanted: Any) -> str:
        if isinstance(wanted, str) and _ID.fullmatch(wanted):
            return wanted
        if wanted is not None:
            self._warn("id", "An id was replaced: ids are 1 to 128 letters, digits, or _ - . :")
        return str(uuid.uuid4())

    def _prompt_version(self, wanted: Any) -> Optional[str]:
        if wanted is None:
            return None
        if _GUID.fullmatch(str(wanted)):
            return str(wanted)
        self._warn("prompt-version", "prompt_version_id was left out: use the version_id of a prompt.")
        return None

    def _copy(self, value: Any, field: str, limit: int) -> Any:
        plain = to_json(value, limit)
        if self._redact is None:
            return plain
        try:
            kept = self._redact(plain, field)
            if hasattr(kept, "__await__"):
                getattr(kept, "close", lambda: None)()
                raise TypeError("asynchronous")
            return to_json(kept, limit)
        except Exception:
            self._warn("redact", "The redact function failed or was asynchronous. A placeholder is sent instead.")
            return "[REDACTION FAILED]"

    def _error(self, error: Any) -> dict[str, Any]:
        if isinstance(error, BaseException):
            name: Any = type(error).__name__
            try:
                message: Any = str(error)
            except Exception:
                message = "[unreadable]"
        else:
            name, message = "Error", error
        kept = self._copy(message, "error", _MAX_ERROR)
        return {"type": _text(name, 200), "message": cut(kept if isinstance(kept, str) else encode(kept).decode(), _MAX_ERROR)}

    def _send(
        self,
        type_: str,
        id_: str,
        body: Mapping[str, Any],
        content: Optional[Mapping[str, Any]] = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> None:
        if self._transport is None:
            return
        fields = {name: encode(value) for name, value in {"id": id_, **body}.items() if value is not None}
        if self._capture_content:
            for name, value in (content or {}).items():
                if value is not None:
                    fields[name] = encode(self._copy(value, name, _MAX_CONTENT))
        extra: dict[str, bytes] = {}
        if metadata:
            plain = self._copy(metadata, "metadata", _MAX_METADATA)
            extra = {key: encode(value) for key, value in (plain if isinstance(plain, dict) else {"redacted": plain}).items()}
        self._transport.add(type_, id_, fields, extra)


def _flush_at_exit(client: "weakref.ref[LLMMonitor]") -> None:
    monitor = client()
    if monitor is not None:
        monitor.flush(2.0)
