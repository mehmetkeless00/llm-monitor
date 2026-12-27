"""A stand-in for the real server, on a free local port. Import it first: it makes the package importable without an install."""

from __future__ import annotations

import json
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Optional

SOURCE = str(Path(__file__).resolve().parent.parent / "src")
if SOURCE not in sys.path:
    sys.path.insert(0, SOURCE)

HANG = "hang"
RESET = "reset"
Reply = Callable[[int, list], Any]


class FakeServer:
    """``reply(call, events)`` returns ``None`` for success, a status, ``(status, headers, body)``, HANG or RESET."""

    def __init__(self, reply: Optional[Reply] = None) -> None:
        self.requests: list[dict[str, Any]] = []
        lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def handle_any(self) -> None:
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                events = json.loads(raw)["events"] if raw else []
                with lock:
                    call = len(outer.requests)
                    outer.requests.append(
                        {"events": events, "bytes": len(raw), "headers": dict(self.headers), "path": self.path, "at": time.monotonic()}
                    )
                answer = reply(call, events) if reply else None
                if answer == HANG:
                    outer.stopping.wait(10)
                    return
                if answer == RESET:
                    self.connection.shutdown(socket.SHUT_RDWR)
                    return
                status, headers, body = answer if isinstance(answer, tuple) else (answer or 200, {}, None)
                data = json.dumps(body or {"accepted": len(events), "duplicates": 0, "rejected": []}).encode()
                self.send_response(status)
                for name, value in {"Content-Length": str(len(data)), **headers}.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = handle_any

            def log_message(self, *args: Any) -> None:
                pass

        self.stopping = threading.Event()
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.handle_error = lambda *args: None  # type: ignore[method-assign]
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    def bodies(self, type_: str) -> dict[str, dict[str, Any]]:
        """Bodies by name, with the updates of one id merged and repeated events skipped."""
        seen: set[str] = set()
        rows: dict[str, dict[str, Any]] = {}
        for event in [event for request in self.requests for event in request["events"]]:
            if event["type"] != type_ or event["id"] in seen:
                continue
            seen.add(event["id"])
            body = event["body"]
            row = rows.setdefault(body["id"], {})
            metadata = {**row.get("metadata", {}), **body.get("metadata", {})}
            row.update(body)
            if metadata:
                row["metadata"] = metadata
        return {row.get("name", key): row for key, row in rows.items()}

    def close(self) -> None:
        self.stopping.set()
        self._server.shutdown()
        self._server.server_close()
