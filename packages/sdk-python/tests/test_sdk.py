from __future__ import annotations

import asyncio
import dataclasses
import json
import os
import subprocess
import sys
import textwrap
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from enum import Enum
from typing import Any, Optional
from unittest import mock

from fake_server import HANG, RESET, SOURCE, FakeServer, Reply  # isort: skip

from llm_monitor import LLMMonitor, render_prompt
from llm_monitor._json import dumps, to_json
from llm_monitor._transport import parse_retry_after

KEY = "llmm_test_key_that_must_never_be_logged"
VERSION_ID = "0b0f7c0e-3b0a-4a53-9d5c-1d8a2f6f3f10"


class Case(unittest.TestCase):
    def setup_monitor(self, reply: Optional[Reply] = None, **options: Any) -> tuple[FakeServer, LLMMonitor, list[str]]:
        server = FakeServer(reply)
        warnings: list[str] = []
        settings = {"flush_interval": 60, "flush_on_exit": False, "on_warning": warnings.append, **options}
        monitor = LLMMonitor(KEY, server.url + "/", **settings)
        self.addCleanup(server.close)
        self.addCleanup(monitor.shutdown, 0)
        return server, monitor, warnings

    def wait_for(self, check: Any, seconds: float = 3) -> None:
        deadline = time.monotonic() + seconds
        while not check():
            self.assertLess(time.monotonic(), deadline, "timed out")
            time.sleep(0.005)


class Recording(Case):
    def test_nested_spans_in_the_documented_format(self) -> None:
        server, monitor, _ = self.setup_monitor()
        with monitor.start_trace("answer", user_id="u", session_id="s", tags=["a", "b"], metadata={"plan": "pro"}) as trace:
            with monitor.start_span("rag", kind="chain") as outer:
                with monitor.start_span("search", kind="retrieval", input="q") as inner:
                    inner.set_metadata(top=3)
                    inner.end(output=["d1"], metadata={"hits": 1})
                call = monitor.record_generation(
                    "generate", provider="openai", model="m", input=[{"role": "user", "content": "q"}], output="a",
                    latency_ms=1200, ttft_ms=200, input_tokens=10, cached_input_tokens=4, output_tokens=5, cost_usd=0.01,
                    prompt_version_id=VERSION_ID,
                )
            trace.set_metadata({"done": True})
        self.assertTrue(monitor.flush())

        sent = server.requests[0]
        self.assertEqual(sent["path"], "/api/v1/ingest")
        self.assertEqual(sent["headers"]["Authorization"], f"Bearer {KEY}")
        self.assertEqual(sent["headers"]["Content-Type"], "application/json")
        self.assertEqual(len(sent["events"]), 4)  # Start and end met in the queue.
        row = server.bodies("trace")["answer"]
        self.assertRegex(row.pop("startedAt"), r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertRegex(row.pop("endedAt"), r"Z$")
        self.assertEqual(
            row,
            {"id": trace.id, "name": "answer", "status": "ok", "userId": "u", "sessionId": "s", "tags": ["a", "b"], "metadata": {"plan": "pro", "done": True}},
        )
        spans = server.bodies("span")
        self.assertEqual(set(spans["rag"]), {"id", "traceId", "name", "kind", "status", "startedAt", "endedAt"})
        self.assertEqual(spans["search"]["parentSpanId"], outer.id)
        self.assertEqual((spans["search"]["input"], spans["search"]["output"]), ("q", ["d1"]))
        self.assertEqual(spans["search"]["metadata"], {"top": 3, "hits": 1})
        row = spans["generate"]
        self.assertEqual(row["id"], call.id)
        self.assertEqual(row["parentSpanId"], outer.id)
        expected = {"kind": "llm", "inputTokens": 10, "cachedInputTokens": 4, "outputTokens": 5, "costUsd": 0.01, "ttftMs": 200, "promptVersionId": VERSION_ID}
        self.assertEqual({key: row[key] for key in expected}, expected)
        start, end = (datetime.fromisoformat(row[key].replace("Z", "+00:00")) for key in ("startedAt", "endedAt"))
        self.assertAlmostEqual((end - start).total_seconds(), 1.2, delta=0.0011)
        self.assertEqual(monitor.stats, (0, 4, 0, 0))

    def test_updating_a_span_that_was_already_sent(self) -> None:
        server, monitor, _ = self.setup_monitor()
        span = monitor.start_trace("t").start_span("s", model="asked", input="in")
        monitor.flush()
        span.record_usage(input_tokens=3)
        span.end(model="answered", output="out")
        span.end(output="ignored")
        monitor.flush()
        first, second = server.requests[0]["events"][1], server.requests[1]["events"][0]
        self.assertEqual((first["body"]["status"], first["body"]["input"]), ("running", "in"))
        self.assertNotEqual(first["id"], second["id"])
        body = second["body"]
        self.assertEqual((body["name"], body["model"], body["inputTokens"], body["output"], body["status"]), ("s", "answered", 3, "out", "ok"))
        self.assertNotIn("input", body)

    def test_outside_a_trace_each_run_gets_its_own(self) -> None:
        server, monitor, _ = self.setup_monitor()
        monitor.record_generation(model="m", latency_ms=500, error=ValueError("too long"))
        with monitor.start_span("alone", kind="tool"):
            pass
        monitor.flush()
        traces, spans = server.bodies("trace"), server.bodies("span")
        self.assertEqual(spans["m"]["error"], {"type": "ValueError", "message": "too long"})
        self.assertEqual((traces["m"]["status"], traces["alone"]["status"]), ("error", "ok"))
        for name in ("m", "alone"):
            self.assertEqual(spans[name]["traceId"], traces[name]["id"])
        for key in ("startedAt", "endedAt"):
            self.assertEqual(spans["m"][key], traces["m"][key])

    def test_an_error_is_recorded_and_raised_unchanged(self) -> None:
        server, monitor, _ = self.setup_monitor()
        failure = KeyError("boom")
        with self.assertRaises(KeyError) as caught, monitor.start_trace("t"), monitor.start_span("s"):
            raise failure
        self.assertIs(caught.exception, failure)
        monitor.flush()
        span, trace = server.bodies("span")["s"], server.bodies("trace")["t"]
        self.assertEqual((span["status"], span["error"]), ("error", {"type": "KeyError", "message": "'boom'"}))
        self.assertEqual((trace["status"], trace["metadata"]["error"]["type"]), ("error", "KeyError"))
        self.assertIn("endedAt", span)

    def test_nesting_follows_tasks_and_not_other_threads(self) -> None:
        server, monitor, _ = self.setup_monitor()

        async def branch(name: str) -> None:
            with monitor.start_span(name):
                await asyncio.sleep(0.01)
                with monitor.start_span(f"{name}-child"):
                    await asyncio.sleep(0.01)

        async def main() -> None:
            with monitor.start_trace("t"):
                await asyncio.gather(branch("a"), branch("b"))

        asyncio.run(main())
        with monitor.start_trace("main"):
            worker = threading.Thread(target=lambda: monitor.start_span("elsewhere").end())
            worker.start()
            worker.join()
        monitor.flush()
        spans, traces = server.bodies("span"), server.bodies("trace")
        for name in "ab":
            self.assertEqual(spans[f"{name}-child"]["parentSpanId"], spans[name]["id"])
            self.assertEqual(spans[name]["traceId"], traces["t"]["id"])
        self.assertNotEqual(spans["elsewhere"]["traceId"], traces["main"]["id"])

    def test_what_the_server_would_refuse_is_left_out(self) -> None:
        server, monitor, warnings = self.setup_monitor()
        trace = monitor.start_trace("😀" * 600, id="not ok!", tags=["t"] * 30, started_at="nonsense")
        start = datetime(2026, 1, 2, tzinfo=timezone.utc)
        span = trace.start_span("s", kind="wrong", prompt_version_id="7", started_at=start)
        span.record_usage(cached_input_tokens=9, output_tokens=1.5, cost_usd=float("nan"), ttft_ms=-1)  # type: ignore[arg-type]
        span.end(input_tokens=5, ended_at=start - timedelta(days=1))
        monitor.flush()
        row = next(iter(server.bodies("trace").values()))
        self.assertEqual(len(row["tags"]), 20)
        self.assertLessEqual(len(row["name"].encode("utf-16-le")) // 2, 500)
        moment = "2026-01-02T00:00:00.000Z"
        self.assertEqual(
            server.bodies("span")["s"],
            {"id": span.id, "traceId": trace.id, "name": "s", "status": "ok", "inputTokens": 5, "cachedInputTokens": 9, "startedAt": moment, "endedAt": moment},
        )
        self.assertEqual(len(warnings), 3)


class Privacy(Case):
    def test_content_can_be_left_out(self) -> None:
        server, monitor, _ = self.setup_monitor(capture_content=False)
        monitor.record_generation(model="m", input="secret in", output="secret out", input_tokens=1)
        monitor.flush()
        self.assertNotIn("secret", json.dumps(server.requests[0]["events"]))
        self.assertEqual(server.bodies("span")["m"]["inputTokens"], 1)

    def test_redact_gets_a_copy_and_fails_closed(self) -> None:
        original = {"text": "card 4242"}

        def redact(value: Any, field: str) -> Any:
            if field == "output":
                raise RuntimeError("bug")
            if field == "error":
                return value.replace("4242", "****")
            value["text"] = "masked"
            return value

        server, monitor, warnings = self.setup_monitor(redact=redact)
        span = monitor.start_trace("t").start_span("s", input=original)
        span.record_error(RuntimeError("failed for 4242"))
        span.end(output="secret")
        monitor.flush()
        row = server.bodies("span")["s"]
        self.assertEqual(original["text"], "card 4242")
        self.assertEqual((row["input"], row["output"], row["error"]["message"]), ({"text": "masked"}, "[REDACTION FAILED]", "failed for ****"))
        self.assertEqual(len(warnings), 1)

    def test_the_key_is_never_logged(self) -> None:
        with self.assertLogs("llm_monitor", "DEBUG") as logs:
            _, monitor, _ = self.setup_monitor(lambda call, events: (401, {}, {"error": {"message": KEY}}), on_warning=None)
            monitor.start_trace()
            monitor.flush()
            self.assertFalse(LLMMonitor(f"{KEY}\n{KEY}", "http://127.0.0.1:1").enabled)
        self.assertEqual(len(logs.output), 2)
        self.assertNotIn(KEY, "".join(logs.output) + repr(monitor) + repr(monitor.start_trace()))


class Color(Enum):
    RED = "red"


@dataclasses.dataclass
class Point:
    x: int


class Values(unittest.TestCase):
    def test_any_value_is_copied_without_raising(self) -> None:
        class Broken:
            def __repr__(self) -> str:
                raise RuntimeError("no")

        class Model:
            def model_dump(self) -> dict[str, Any]:
                return {"m": 1}

        cycle: dict[str, Any] = {"n": 1}
        cycle["self"] = cycle
        shared = {"a": 1}
        items = iter([1, 2])
        value = {
            "cycle": cycle, "twice": [shared, shared], "big": 2**70, "nan": float("nan"), "bytes": b"abc", 5: (1, {2}),
            "when": datetime(2026, 1, 1), "enum": Color.RED, "data": Point(1), "model": Model(), "broken": Broken(), "money": Decimal("1.5"),
            "error": ValueError("e"),
        }
        self.assertEqual(
            to_json(value, 100_000),
            {
                "cycle": {"n": 1, "self": "[circular]"}, "twice": [{"a": 1}, {"a": 1}], "big": str(2**70), "nan": "nan", "bytes": "[binary: 3 bytes]",
                "5": [1, [2]], "when": "2026-01-01T00:00:00", "enum": "red", "data": {"x": 1}, "model": {"m": 1}, "broken": "[unreadable]",
                "money": "Decimal('1.5')", "error": {"name": "ValueError", "message": "e"},
            },
        )
        to_json(items, 100)
        self.assertEqual(next(items), 1, "reading a stream would take it from the application")
        deep: Any = 1
        for _ in range(50_000):
            deep = [deep]
        self.assertIn("TRUNCATED:depth", dumps(to_json(deep, 1000)))

    def test_size_is_limited(self) -> None:
        self.assertLess(len(dumps(to_json([f"item {i}" for i in range(1_000_000)], 10_000))), 20_000)
        self.assertTrue(to_json("word " * 10_000, 100).endswith("…[TRUNCATED: 50000 characters originally]"))


class Batches(Case):
    def test_full_batches_leave_without_a_flush(self) -> None:
        server, monitor, _ = self.setup_monitor(max_batch_size=10)
        for i in range(25):
            monitor.start_trace(f"t{i}")
        self.wait_for(lambda: monitor.stats.sent >= 20)
        monitor.flush()
        self.assertTrue(all(len(sent["events"]) <= 10 for sent in server.requests))
        self.assertEqual(len({event["id"] for sent in server.requests for event in sent["events"]}), 25)

    def test_split_by_bytes(self) -> None:
        server, monitor, _ = self.setup_monitor(max_batch_bytes=50_000)
        trace = monitor.start_trace("t")
        for i in range(10):
            trace.start_span(f"s{i}", input="ü" * 10_000).end()
        self.assertTrue(monitor.flush())
        self.assertLessEqual(max(sent["bytes"] for sent in server.requests), 50_000)
        self.assertEqual(monitor.stats.sent, 11)

    def test_sent_after_the_interval(self) -> None:
        server, monitor, _ = self.setup_monitor(flush_interval=0.03)
        monitor.start_trace()
        self.wait_for(lambda: len(server.requests) == 1)

    def test_a_batch_that_is_too_large_is_halved(self) -> None:
        _, monitor, _ = self.setup_monitor(lambda call, events: 413 if len(events) > 2 else None)
        for _ in range(7):
            monitor.start_trace()
        self.assertTrue(monitor.flush())
        self.assertEqual(monitor.stats, (0, 7, 0, 0))


class Delivery(Case):
    def test_retries_repeat_the_same_ids(self) -> None:
        for failure in (500, 503, RESET):
            with self.subTest(failure=failure):
                server, monitor, warnings = self.setup_monitor(lambda call, events: failure if call < 2 else None)
                monitor.start_trace("t").start_span("s").end()
                self.assertTrue(monitor.flush(10))
                self.assertEqual(len(server.requests), 3)
                self.assertEqual(len({json.dumps(sent["events"]) for sent in server.requests}), 1)
                self.assertEqual(monitor.stats, (0, 2, 0, 0))
                self.assertEqual(len(warnings), 1)

    def test_retry_after_is_respected_even_by_a_flush(self) -> None:
        server, monitor, _ = self.setup_monitor(lambda call, events: (429, {"Retry-After": "1"}, None) if call == 0 else None)
        monitor.start_trace()
        self.assertTrue(monitor.flush(5))
        self.assertGreaterEqual(server.requests[1]["at"] - server.requests[0]["at"], 0.99)
        self.assertEqual(parse_retry_after("99999"), 300)
        self.assertIsNone(parse_retry_after("soon"))

    def test_client_errors_are_not_retried(self) -> None:
        for status in (400, 401, 403, 404, 415, 302):
            with self.subTest(status=status):
                server, monitor, warnings = self.setup_monitor(lambda call, events: (status, {"Location": "/elsewhere"}, None))
                monitor.start_trace()
                self.assertFalse(monitor.flush())
                monitor.start_trace()
                monitor.flush()
                self.assertEqual(len(server.requests), 2)
                self.assertEqual(monitor.stats, (0, 0, 2, 0))
                self.assertEqual(len(warnings), 1)

    def test_a_request_has_a_time_limit(self) -> None:
        server, monitor, _ = self.setup_monitor(lambda call, events: HANG if call == 0 else None, request_timeout=0.1)
        monitor.start_trace()
        self.assertTrue(monitor.flush())
        self.assertEqual(len(server.requests), 2)

    def test_retries_have_a_limit(self) -> None:
        server, monitor, _ = self.setup_monitor(lambda call, events: 500, max_retries=1)
        monitor.start_trace()
        self.assertFalse(monitor.flush())
        self.assertEqual((len(server.requests), monitor.stats.dropped), (2, 1))

    def test_rejected_events_are_reported(self) -> None:
        issue = {"index": 0, "id": "x", "issues": [{"path": "startedAt", "message": "Bad."}]}
        _, monitor, warnings = self.setup_monitor(lambda call, events: (200, {}, {"accepted": 1, "duplicates": 0, "rejected": [issue]}))
        monitor.start_trace()
        monitor.start_trace()
        monitor.flush()
        self.assertEqual(monitor.stats, (0, 1, 0, 1))
        self.assertEqual(warnings, ["The server rejected an event. startedAt: Bad."])

    def test_a_full_queue_drops_the_oldest(self) -> None:
        server, monitor, warnings = self.setup_monitor(max_queue_size=5)
        for i in range(12):
            monitor.start_trace(f"t{i}")
        self.assertEqual(monitor.stats, (5, 0, 7, 0))
        monitor.flush()
        self.assertEqual([event["body"]["name"] for event in server.requests[0]["events"]], ["t7", "t8", "t9", "t10", "t11"])
        self.assertEqual(len(warnings), 1)

    def test_the_queue_is_limited_by_bytes(self) -> None:
        _, monitor, _ = self.setup_monitor(max_queue_bytes=100_000)
        trace = monitor.start_trace()
        for _ in range(50):
            trace.start_span(input="x" * 10_000)
        self.assertLess(monitor.stats.queued, 12)


class Host(Case):
    def test_a_server_that_is_down_does_not_matter(self) -> None:
        server, monitor, _ = self.setup_monitor()
        server.close()
        started = time.monotonic()
        for _ in range(1_000):
            with monitor.start_trace("t"), monitor.start_span("s", input="hello") as span:
                span.end(output="x")
        self.assertLess(time.monotonic() - started, 2)
        started = time.monotonic()
        self.assertFalse(monitor.flush(0.2))
        self.assertFalse(monitor.shutdown(0.1))
        self.assertLess(time.monotonic() - started, 1)
        self.assertEqual(monitor.stats, (0, 0, 2_000, 0))

    def test_flush_returns_at_its_deadline(self) -> None:
        _, monitor, _ = self.setup_monitor(lambda call, events: HANG)
        monitor.start_trace()
        started = time.monotonic()
        self.assertFalse(monitor.flush(0.15))
        self.assertLess(time.monotonic() - started, 0.6)

    def test_many_threads(self) -> None:
        server, monitor, _ = self.setup_monitor(max_batch_size=50)

        def work(number: int) -> None:
            with monitor.start_trace(f"t{number}"), monitor.start_span(f"s{number}") as span:
                span.set_metadata(number=number)
            if number % 50 == 0:
                monitor.flush()

        with ThreadPoolExecutor(8) as pool:
            list(pool.map(work, range(400)))
        self.assertTrue(monitor.flush())
        traces, spans = server.bodies("trace"), server.bodies("span")
        self.assertEqual((len(traces), len(spans)), (400, 400))
        for i in range(400):
            self.assertEqual((spans[f"s{i}"]["traceId"], spans[f"s{i}"]["metadata"]), (traces[f"t{i}"]["id"], {"number": i}))
        self.assertEqual((monitor.stats.queued, monitor.stats.dropped), (0, 0))

    def test_anything_goes_after_shutdown(self) -> None:
        server, monitor, _ = self.setup_monitor()
        trace = monitor.start_trace()
        self.assertTrue(monitor.shutdown())
        trace.start_span().end()
        trace.end()
        self.assertTrue(monitor.flush())
        self.assertTrue(monitor.shutdown())
        self.assertEqual(len(server.requests), 1)

    def test_silent_without_a_key(self) -> None:
        with mock.patch.dict(os.environ, {"LLM_MONITOR_API_KEY": ""}), mock.patch("llm_monitor._client._logger") as logger:
            monitor = LLMMonitor()
            self.assertFalse(monitor.enabled)
            with monitor.start_trace("t") as trace, monitor.start_span("s"):
                self.assertEqual(len(trace.id), 36)
            monitor.record_generation(model="m")
            self.assertIsNone(monitor.get_prompt("x"))
            self.assertTrue(monitor.shutdown())
            logger.warning.assert_not_called()

    def test_nonsense_values(self) -> None:
        class Hostile:
            def __str__(self) -> str:
                raise RuntimeError("no")

            __repr__ = __bool__ = __eq__ = __str__  # type: ignore[assignment]

        def broken_logger(message: str) -> None:
            raise RuntimeError("logger is broken")

        _, monitor, _ = self.setup_monitor(on_warning=broken_logger)
        for bad in (None, 5, "x", object(), Hostile(), float("inf")):
            with monitor.start_trace(bad, id=bad, tags=bad, metadata=bad, started_at=bad) as trace:  # type: ignore[arg-type]
                span = trace.start_span(bad, kind=bad, model=bad, input=bad, metadata=bad, prompt_version_id=bad, started_at=bad)  # type: ignore[arg-type]
                span.set_metadata(bad)  # type: ignore[arg-type]
                span.record_usage(input_tokens=bad, cost_usd=bad)  # type: ignore[arg-type]
                span.record_error(bad)
                span.end(output=bad, status=bad, error=bad, model=bad, ended_at=bad)  # type: ignore[arg-type]
                monitor.record_generation(bad, model=bad, latency_ms=bad, started_at=bad)  # type: ignore[arg-type]
        self.assertTrue(monitor.flush())

    def test_settings_from_the_environment(self) -> None:
        server, _, _ = self.setup_monitor()
        with mock.patch.dict(os.environ, {"LLM_MONITOR_API_KEY": KEY, "LLM_MONITOR_BASE_URL": server.url}):
            monitor = LLMMonitor(flush_on_exit=False)
        monitor.start_trace()
        self.assertTrue(monitor.shutdown())
        self.assertEqual(server.requests[0]["headers"]["Authorization"], f"Bearer {KEY}")

    def run_script(self, url: str, body: str) -> float:
        script = f"import os, time\nfrom llm_monitor import LLMMonitor\nmonitor = LLMMonitor({KEY!r}, {url!r}, flush_interval=60)\n" + textwrap.dedent(body)
        started = time.monotonic()
        done = subprocess.run([sys.executable, "-c", script], env={**os.environ, "PYTHONPATH": SOURCE}, timeout=20, capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        return time.monotonic() - started

    def test_exit_sends_what_is_left(self) -> None:
        server, _, _ = self.setup_monitor()
        self.run_script(server.url, "monitor.start_trace('last words').end()")
        self.assertIn("last words", server.bodies("trace"))
        hanging, _, _ = self.setup_monitor(lambda call, events: HANG)
        self.assertLess(self.run_script(hanging.url, "monitor.start_trace('stuck').end()"), 5)

    @unittest.skipUnless(hasattr(os, "fork"), "needs fork")
    def test_a_forked_child_sends_its_own_events_only(self) -> None:
        server, _, _ = self.setup_monitor()
        self.run_script(
            server.url,
            """
            monitor.start_trace('parent').end()
            child = os.fork()
            if child == 0:
                monitor.start_trace('child').end()
                monitor.flush()
                os._exit(0)
            _, status = os.waitpid(child, 0)
            assert status == 0
            """,
        )
        names = sorted(event["body"]["name"] for sent in server.requests for event in sent["events"])
        self.assertEqual(names, ["child", "parent"])


class Prompts(Case):
    PROMPT = {
        "id": "p", "slug": "a b", "name": "n", "version": 2, "versionId": "v", "status": "published",
        "messages": [{"role": "user", "content": "Hi {{ name }}, {{other}} {{ n }}"}], "variables": ["name"],
    }

    def test_loaded_cached_and_kept_when_the_server_is_down(self) -> None:
        down = threading.Event()
        server, monitor, warnings = self.setup_monitor(lambda call, events: 503 if down.is_set() else (200, {}, self.PROMPT))
        prompt = monitor.get_prompt("a b", cache_ttl=0)
        assert prompt is not None
        self.assertEqual((prompt.version_id, prompt.version), ("v", 2))
        self.assertEqual(server.requests[0]["path"], "/api/v1/prompts/a%20b")
        down.set()
        self.assertIs(monitor.get_prompt("a b"), prompt)
        self.assertIs(monitor.get_prompt("a b"), prompt)
        self.assertEqual(len(server.requests), 2)
        self.assertIsNone(monitor.get_prompt("other", 3))
        self.assertEqual(server.requests[2]["path"], "/api/v1/prompts/other?version=3")
        self.assertEqual(len(warnings), 1)

    def test_variables_are_filled_in_once(self) -> None:
        rendered = render_prompt(self.PROMPT["messages"], {"name": "{{ n }}", "n": 5})  # type: ignore[arg-type]
        self.assertEqual(rendered[0]["content"], "Hi {{ n }}, {{other}} 5")


if __name__ == "__main__":
    unittest.main()
