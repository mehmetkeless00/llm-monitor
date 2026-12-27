from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Mapping

from ._json import dumps

# The same rules as the server uses for evaluation runs.
_PLACEHOLDER = re.compile(r"\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,99})\s*\}\}")


@dataclass(frozen=True)
class Prompt:
    id: str
    slug: str
    name: str
    version: int
    #: Pass this as ``prompt_version_id`` so calls are counted for this version.
    version_id: str
    status: str
    #: ``{"role": ..., "content": ...}`` with ``{{ name }}`` placeholders.
    messages: list[dict[str, str]]
    variables: list[str]

    def render(self, **variables: Any) -> list[dict[str, str]]:
        return render_prompt(self.messages, variables)


def render_prompt(messages: list[dict[str, str]], variables: Mapping[str, Any]) -> list[dict[str, str]]:
    """Fills in ``{{ name }}`` once: a value that contains a placeholder stays as it is. Missing variables stay visible."""

    def fill(match: re.Match[str]) -> str:
        value = variables.get(match[1])
        if value is None:
            return match[0]
        return value if isinstance(value, str) else dumps(value)

    return [{"role": message["role"], "content": _PLACEHOLDER.sub(fill, message["content"])} for message in messages]
