"""Turns any Python value into bounded, plain JSON data."""

from __future__ import annotations

import dataclasses
import json
import math
from collections.abc import Mapping
from datetime import date, datetime, time
from enum import Enum
from typing import Any

_MAX_DEPTH = 30
_MAX_SAFE_INT = 2**53


def cut(text: str, limit: int) -> str:
    """Shortens at a word boundary when one is near, so the server's redaction does not see half a secret."""
    if len(text) <= limit:
        return text
    kept = text[:limit]
    space = max(kept.rfind(" "), kept.rfind("\n"))
    if limit - space < 1024 and space > 0:
        kept = kept[:space]
    return f"{kept}…[TRUNCATED: {len(text)} characters originally]"


def dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def to_json(value: Any, limit: int) -> Any:
    """A plain copy of any value. Never raises, and stops after about ``limit`` characters."""
    return _Copy(limit).walk(value, 0)


class _Copy:
    def __init__(self, limit: int) -> None:
        self.left = limit
        self.path: set[int] = set()

    def walk(self, node: Any, depth: int) -> Any:
        try:
            return self._walk(node, depth)
        except Exception:
            return "[unreadable]"

    def _walk(self, node: Any, depth: int) -> Any:
        if node is None or isinstance(node, bool):
            self.left -= 5
            return node
        if isinstance(node, Enum):
            return self.walk(node.value, depth)
        if isinstance(node, str):
            text = cut(str(node), max(self.left, 0))
            self.left -= len(text) + 2
            return text
        if isinstance(node, int):
            self.left -= 8
            # Larger numbers lose digits in JSON readers that use floats.
            return int(node) if abs(node) <= _MAX_SAFE_INT else str(int(node))
        if isinstance(node, float):
            self.left -= 8
            return float(node) if math.isfinite(node) else str(float(node))
        if isinstance(node, (bytes, bytearray, memoryview)):
            return f"[binary: {memoryview(node).nbytes} bytes]"
        if isinstance(node, (datetime, date, time)):
            return node.isoformat()
        if isinstance(node, type) or callable(node) and hasattr(node, "__name__"):
            return self.walk(f"[function {node.__name__}]", depth)
        if id(node) in self.path:
            return "[circular]"
        if depth >= _MAX_DEPTH:
            return "[TRUNCATED:depth]"
        self.path.add(id(node))
        try:
            return self._container(node, depth + 1)
        finally:
            self.path.discard(id(node))

    def _container(self, node: Any, depth: int) -> Any:
        if isinstance(node, BaseException):
            return self.walk({"name": type(node).__name__, "message": str(node)}, depth)
        if isinstance(node, Mapping):
            result: dict[str, Any] = {}
            for key in node:
                if self.left <= 0:
                    result["_truncated"] = True
                    break
                name = cut(str(key), 500)
                self.left -= len(name) + 4
                try:
                    item = node[key]
                except Exception:
                    item = "[unreadable]"
                result[name] = self.walk(item, depth)
            return result
        if isinstance(node, (list, tuple, set, frozenset)):
            items: list[Any] = []
            for item in node:
                if self.left <= 0:
                    items.append("[TRUNCATED]")
                    break
                self.left -= 1
                items.append(self.walk(item, depth))
            return items
        if dataclasses.is_dataclass(node):
            return self.walk({field.name: getattr(node, field.name, None) for field in dataclasses.fields(node)}, depth)
        # Pydantic models, which most provider libraries return.
        dump = getattr(node, "model_dump", None)
        if callable(dump):
            return self.walk(dump(), depth)
        # Not iterated: reading a generator or a stream here would take its items from the application.
        return self.walk(repr(node), depth)
