"""Shared Server-Sent Events (SSE) frame parser for batch simulation streams."""

from __future__ import annotations

import json
import re
from typing import List, Optional

from .exceptions import StellarFootprintError
from .models import (
    BatchStreamCompleteData,
    BatchStreamCompleteEvent,
    BatchStreamEvent,
    BatchStreamProgressData,
    BatchStreamProgressEvent,
    BatchStreamResultData,
    BatchStreamResultEvent,
)

_FRAME_SEP_RE = re.compile(r"\r?\n\r?\n")


def parse_sse_frame(raw_frame: str) -> Optional[BatchStreamEvent]:
    """Parse a single SSE frame, ignoring comment lines such as ``: ping``."""
    event_type = "message"
    data_lines: List[str] = []

    for line in raw_frame.splitlines():
        if not line or line.startswith(":"):
            continue
        if line.startswith("event:"):
            event_type = line[6:].strip()
        elif line.startswith("data:"):
            data_lines.append(line[5:].lstrip())

    if not data_lines:
        return None

    raw_data = "\n".join(data_lines)
    try:
        payload = json.loads(raw_data)
    except json.JSONDecodeError as exc:
        raise StellarFootprintError(f"Invalid SSE JSON payload: {exc}") from exc

    if event_type == "progress":
        return BatchStreamProgressEvent(
            data=BatchStreamProgressData.model_validate(payload)
        )
    if event_type == "result":
        return BatchStreamResultEvent(
            data=BatchStreamResultData.model_validate(payload)
        )
    if event_type == "complete":
        return BatchStreamCompleteEvent(
            data=BatchStreamCompleteData.model_validate(payload)
        )

    raise StellarFootprintError(f"Unsupported SSE event type: {event_type}")


class SseFrameParser:
    """Incremental parser for chunked SSE streams."""

    def __init__(self) -> None:
        self._buffer = ""

    def feed(self, chunk: str) -> List[BatchStreamEvent]:
        """Feed a decoded text chunk and return any complete events."""
        self._buffer += chunk
        events: List[BatchStreamEvent] = []
        last_index = 0

        for match in _FRAME_SEP_RE.finditer(self._buffer):
            frame = self._buffer[last_index:match.start()]
            last_index = match.end()
            parsed = parse_sse_frame(frame)
            if parsed is not None:
                events.append(parsed)

        if last_index > 0:
            self._buffer = self._buffer[last_index:]

        return events

    def flush(self) -> List[BatchStreamEvent]:
        """Flush any trailing buffered frame at end-of-stream."""
        if not self._buffer.strip():
            self._buffer = ""
            return []
        parsed = parse_sse_frame(self._buffer)
        self._buffer = ""
        return [parsed] if parsed is not None else []
