"""Routes whose answers must never be stored: they depend on the account."""

from __future__ import annotations

from fastapi.responses import PlainTextResponse
from fastapi.routing import APIRoute
from starlette.datastructures import MutableHeaders
from starlette.exceptions import HTTPException
from starlette.types import Message, Receive, Scope, Send

_NO_STORE = {"Cache-Control": "no-store"}


class NoStoreRoute(APIRoute):
    """``no-store`` on every answer of the route: refusals and unexpected errors included.

    TODO(debt): ``event_interest._NoStoreRoute`` does the same with ``private, no-store``.
    Left as it is: EV-01 must not change the interest commands. Merge them in a lot of
    their own.
    """

    async def handle(self, scope: Scope, receive: Receive, send: Send) -> None:
        started = False

        async def _send(message: Message) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                MutableHeaders(scope=message).update(_NO_STORE)
            await send(message)

        try:
            await super().handle(scope, receive, _send)
        except HTTPException as refusal:
            # Method not allowed: answered by the application, out of reach of the route.
            refusal.headers = {**(refusal.headers or {}), **_NO_STORE}
            raise
        except Exception:
            # Starlette's own 500 is built outside the application. The error still
            # propagates, so the server logs and reports it as for any other route.
            if not started:
                answer = PlainTextResponse("Internal Server Error", status_code=500)
                await answer(scope, receive, _send)
            raise
