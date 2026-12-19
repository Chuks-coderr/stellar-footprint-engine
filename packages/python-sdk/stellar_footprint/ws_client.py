"""
WebSocket clients (async and sync) for the Stellar Footprint Engine ``/ws`` gateway.

Requires the optional ``ws`` extra (``pip install stellar-footprint[ws]``).
"""

from __future__ import annotations

import asyncio
import json
import os
import threading
from typing import Any, AsyncIterator, Callable, Dict, List, Optional, Set
from urllib.parse import urlparse, urlunparse

from .exceptions import StellarFootprintError
from .models import Network, SimulationResult


def normalize_ws_url(raw_url: Optional[str] = None) -> str:
    """Convert an HTTP(S) or WS(S) base URL into a ``/ws`` WebSocket URL."""
    url = (
        raw_url or os.environ.get("SFE_BASE_URL", "http://localhost:3000")
    ).strip()
    parsed = urlparse(url)
    scheme = parsed.scheme
    if scheme == "http":
        scheme = "ws"
    elif scheme == "https":
        scheme = "wss"

    path = parsed.path or ""
    if path in ("", "/", "/api/v1", "/api/v1/"):
        path = "/ws"

    return urlunparse((scheme, parsed.netloc, path, "", parsed.query, ""))


def _load_websockets_connect() -> Any:
    try:
        import websockets  # type: ignore[import-not-found]
    except ImportError as exc:
        raise StellarFootprintError(
            "WebSocket support requires the 'websockets' package. "
            "Install it with: pip install stellar-footprint[ws]"
        ) from exc
    return websockets.connect


class AsyncStellarFootprintWsClient:
    """
    Asynchronous WebSocket client for ``/ws`` supporting ``subscribe``,
    ``unsubscribe``, and correlated ``simulate`` calls.
    """

    def __init__(
        self,
        url: Optional[str] = None,
        api_key: Optional[str] = None,
        token: Optional[str] = None,
        headers: Optional[Dict[str, str]] = None,
        reconnect: bool = True,
        max_reconnect_attempts: int = 5,
        reconnect_delay: float = 0.5,
        request_timeout: float = 30.0,
        connect_fn: Optional[Callable[..., Any]] = None,
    ) -> None:
        self._url = normalize_ws_url(url)
        self._headers: Dict[str, str] = dict(headers or {})
        resolved_key = api_key or os.environ.get("SFE_API_KEY")
        if resolved_key:
            self._headers.setdefault("x-api-key", resolved_key)
        if token:
            self._headers.setdefault("Authorization", f"Bearer {token}")

        self._reconnect = reconnect
        self._max_reconnect_attempts = max(0, max_reconnect_attempts)
        self._reconnect_delay = max(0.05, reconnect_delay)
        self._request_timeout = max(0.1, request_timeout)
        self._connect_fn = connect_fn

        self._ws: Any = None
        self._recv_task: Optional[asyncio.Task[None]] = None
        self._closed_by_client = False
        self._seq = 0
        self._active_subscriptions: Set[str] = set()
        self._pending_simulations: Dict[str, asyncio.Future[SimulationResult]] = {}
        self._pending_order: List[str] = []
        self._pending_acks: Dict[str, List[asyncio.Future[None]]] = {}
        self._event_queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue()

    async def __aenter__(self) -> "AsyncStellarFootprintWsClient":
        await self.connect()
        return self

    async def __aexit__(self, *_: Any) -> None:
        await self.close()

    @property
    def is_connected(self) -> bool:
        return self._ws is not None

    async def connect(self) -> None:
        """Open the WebSocket connection and start the receive loop."""
        if self._ws is not None:
            return
        self._closed_by_client = False
        await self._open_socket()

    async def _open_socket(self) -> None:
        connect_fn = self._connect_fn or _load_websockets_connect()
        kwargs: Dict[str, Any] = {}
        if self._headers:
            kwargs["additional_headers"] = self._headers

        self._ws = await connect_fn(self._url, **kwargs)
        self._recv_task = asyncio.create_task(self._recv_loop())

        for channel in list(self._active_subscriptions):
            await self._send_json({"action": "subscribe", "channel": channel})

    async def subscribe(self, channel: str) -> None:
        """Subscribe to ``simulate`` or ``network_status`` events."""
        await self.connect()
        self._active_subscriptions.add(channel)
        loop = asyncio.get_running_loop()
        ack_fut: asyncio.Future[None] = loop.create_future()
        key = f"subscribed:{channel}"
        self._pending_acks.setdefault(key, []).append(ack_fut)
        await self._send_json({"action": "subscribe", "channel": channel})
        await asyncio.wait_for(ack_fut, timeout=self._request_timeout)

    async def unsubscribe(self, channel: str) -> None:
        """Unsubscribe from a previously subscribed channel."""
        self._active_subscriptions.discard(channel)
        if self._ws is None:
            return
        loop = asyncio.get_running_loop()
        ack_fut: asyncio.Future[None] = loop.create_future()
        key = f"unsubscribed:{channel}"
        self._pending_acks.setdefault(key, []).append(ack_fut)
        await self._send_json({"action": "unsubscribe", "channel": channel})
        await asyncio.wait_for(ack_fut, timeout=self._request_timeout)

    async def simulate(
        self,
        xdr: str,
        network: Optional[Network] = None,
    ) -> SimulationResult:
        """Send a ``simulate`` action with a correlation ID and await its result."""
        if not xdr:
            raise StellarFootprintError("Transaction XDR must be a non-empty string")
        await self.connect()

        self._seq += 1
        req_id = f"sfe-{self._seq}"
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[SimulationResult] = loop.create_future()
        self._pending_simulations[req_id] = fut
        self._pending_order.append(req_id)

        payload: Dict[str, Any] = {"action": "simulate", "xdr": xdr, "id": req_id}
        if network is not None:
            payload["network"] = network.value

        try:
            await self._send_json(payload)
            return await asyncio.wait_for(fut, timeout=self._request_timeout)
        finally:
            self._pending_simulations.pop(req_id, None)
            if req_id in self._pending_order:
                self._pending_order.remove(req_id)

    async def listen(self) -> AsyncIterator[Dict[str, Any]]:
        """Yield incoming decoded JSON messages from the WebSocket."""
        while True:
            msg = await self._event_queue.get()
            if msg.get("__ws_closed__"):
                break
            yield msg

    async def close(self) -> None:
        """Close the WebSocket connection cleanly."""
        self._closed_by_client = True
        if self._recv_task is not None:
            self._recv_task.cancel()
            try:
                await self._recv_task
            except asyncio.CancelledError:
                pass
            self._recv_task = None

        if self._ws is not None:
            try:
                await self._ws.close()
            finally:
                self._ws = None

        self._reject_all_pending(StellarFootprintError("WebSocket closed by client"))
        await self._event_queue.put({"__ws_closed__": True})

    async def _send_json(self, payload: Dict[str, Any]) -> None:
        if self._ws is None:
            raise StellarFootprintError("WebSocket is not connected")
        await self._ws.send(json.dumps(payload))

    async def _recv_loop(self) -> None:
        attempts = 0
        while not self._closed_by_client:
            try:
                async for raw in self._ws:
                    attempts = 0
                    self._handle_raw_message(str(raw))
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                if self._closed_by_client:
                    break
                self._ws = None
                if not self._reconnect or attempts >= self._max_reconnect_attempts:
                    self._reject_all_pending(
                        StellarFootprintError(f"WebSocket disconnected: {exc}")
                    )
                    await self._event_queue.put({"__ws_closed__": True})
                    return
                delay = self._reconnect_delay * (2**attempts)
                attempts += 1
                await asyncio.sleep(delay)
                try:
                    await self._open_socket()
                    return
                except Exception:
                    continue
            else:
                self._ws = None
                if self._closed_by_client or not self._reconnect:
                    self._reject_all_pending(
                        StellarFootprintError("WebSocket connection closed")
                    )
                    await self._event_queue.put({"__ws_closed__": True})
                    return
                if attempts >= self._max_reconnect_attempts:
                    self._reject_all_pending(
                        StellarFootprintError("WebSocket reconnect attempts exhausted")
                    )
                    await self._event_queue.put({"__ws_closed__": True})
                    return
                delay = self._reconnect_delay * (2**attempts)
                attempts += 1
                await asyncio.sleep(delay)
                try:
                    await self._open_socket()
                    return
                except Exception:
                    continue

    def _handle_raw_message(self, raw: str) -> None:
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            return
        if not isinstance(msg, dict):
            return

        self._event_queue.put_nowait(msg)
        msg_type = msg.get("type")

        if msg_type in ("subscribed", "unsubscribed"):
            key = f"{msg_type}:{msg.get('channel')}"
            queue = self._pending_acks.get(key)
            if queue:
                fut = queue.pop(0)
                if not queue:
                    self._pending_acks.pop(key, None)
                if not fut.done():
                    fut.set_result(None)
        elif msg_type == "simulation_result":
            target_id = msg.get("id")
            if target_id is None and self._pending_order:
                target_id = self._pending_order[0]
            if target_id is not None and str(target_id) in self._pending_simulations:
                fut = self._pending_simulations.pop(str(target_id))
                if str(target_id) in self._pending_order:
                    self._pending_order.remove(str(target_id))
                if not fut.done():
                    fut.set_result(SimulationResult.model_validate(msg))
        elif msg_type == "simulation_error":
            target_id = msg.get("id")
            if target_id is None and self._pending_order:
                target_id = self._pending_order[0]
            if target_id is not None and str(target_id) in self._pending_simulations:
                fut = self._pending_simulations.pop(str(target_id))
                if str(target_id) in self._pending_order:
                    self._pending_order.remove(str(target_id))
                if not fut.done():
                    fut.set_exception(
                        StellarFootprintError(str(msg.get("error", "Simulation failed")))
                    )

    def _reject_all_pending(self, exc: Exception) -> None:
        for fut in self._pending_simulations.values():
            if not fut.done():
                fut.set_exception(exc)
        self._pending_simulations.clear()
        self._pending_order.clear()

        for queue in self._pending_acks.values():
            for fut in queue:
                if not fut.done():
                    fut.set_exception(exc)
        self._pending_acks.clear()


class StellarFootprintWsClient:
    """
    Synchronous WebSocket client wrapper around
    :class:`AsyncStellarFootprintWsClient` using a background event-loop thread.
    """

    def __init__(self, **kwargs: Any) -> None:
        self._async_client = AsyncStellarFootprintWsClient(**kwargs)
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._run_loop, daemon=True)
        self._thread.start()

    def _run_loop(self) -> None:
        asyncio.set_event_loop(self._loop)
        self._loop.run_forever()

    def _run(self, coro: Any) -> Any:
        future = asyncio.run_coroutine_threadsafe(coro, self._loop)
        return future.result()

    def __enter__(self) -> "StellarFootprintWsClient":
        self.connect()
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()

    def connect(self) -> None:
        self._run(self._async_client.connect())

    def subscribe(self, channel: str) -> None:
        self._run(self._async_client.subscribe(channel))

    def unsubscribe(self, channel: str) -> None:
        self._run(self._async_client.unsubscribe(channel))

    def simulate(
        self,
        xdr: str,
        network: Optional[Network] = None,
    ) -> SimulationResult:
        return self._run(self._async_client.simulate(xdr, network=network))

    def close(self) -> None:
        try:
            self._run(self._async_client.close())
        finally:
            self._loop.call_soon_threadsafe(self._loop.stop)
            self._thread.join(timeout=2.0)
            self._loop.close()
