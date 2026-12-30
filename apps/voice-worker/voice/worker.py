import asyncio
import logging
import os
from dataclasses import dataclass, field
from hmac import compare_digest
from uuid import UUID

import aiohttp
import grpc
from aiohttp import web

from .api import CallAPI, Models, bearer
from .conversation import Conversation
from .media import run_media
from .v1 import voice_pb2 as pb
from .v1 import voice_pb2_grpc

log = logging.getLogger("worker")


@dataclass
class Session:
    assignment: pb.Reserve
    api: CallAPI
    prepared: bool = False
    socket: web.WebSocketResponse | None = None
    attached: asyncio.Event = field(default_factory=asyncio.Event)
    started: asyncio.Event = field(default_factory=asyncio.Event)
    done: asyncio.Event = field(default_factory=asyncio.Event)
    task: asyncio.Task | None = None


class Worker:
    def __init__(self, http):
        self.http = http
        self.models = Models(http, synthetic=os.getenv("SYNTHETIC", "false") == "true")
        self.worker_id = os.environ["HOSTNAME"]
        self.capacity = int(os.getenv("WORKER_CAPACITY", "3"))
        self.token = os.environ["PIPECAT_TOKEN"]
        self.sessions = {}
        self.tasks = set()
        self.events = asyncio.Queue()
        self.connected = self.healthy = self.draining = False

    def emit(self, kind, reserve):
        assignment = pb.Assignment(call_id=reserve.call_id, epoch=reserve.epoch)
        self.events.put_nowait(pb.WorkerEvent(**{kind: assignment}))

    async def run_call(self, session):
        reserve = session.assignment
        try:
            config = await session.api.request("config")
            if (
                config["direction"] != reserve.direction
                or config["number"] != reserve.number
            ):
                raise ValueError("misrouted call")
            conversation = Conversation(config, session.api, self.models)
            session.prepared = True
            self.emit("ready", reserve)
            await asyncio.wait_for(session.attached.wait(), timeout=40)
            self.emit("attached", reserve)
            await asyncio.wait_for(session.started.wait(), timeout=10)
            await run_media(session.socket, conversation, reserve.recovery)
        except (
            RuntimeError,
            ValueError,
            TypeError,
            KeyError,
            aiohttp.ClientError,
            OSError,
        ) as error:
            log.error(
                "call=%s epoch=%d %s",
                reserve.call_id,
                reserve.epoch,
                str(error) if isinstance(error, RuntimeError) else type(error).__name__,
            )
        finally:
            if self.sessions.get(reserve.call_id) is session:
                del self.sessions[reserve.call_id]
                self.emit("failed", reserve)
            session.done.set()
            if session.started.is_set():
                try:
                    await session.api.webhook("end")
                except (
                    RuntimeError,
                    ValueError,
                    TypeError,
                    KeyError,
                    aiohttp.ClientError,
                    OSError,
                ) as error:
                    log.warning(
                        "call=%s end report: %s", reserve.call_id, type(error).__name__
                    )

    def command(self, message):
        action = message.WhichOneof("action")
        if action == "drain":
            self.draining = message.drain
            return
        if not action:
            return
        assignment = getattr(message, action)
        call = assignment.call_id
        session = self.sessions.get(call)
        if action == "reserve":
            if session and session.assignment == assignment:
                return
            try:
                valid_id = str(UUID(call)) == call
            except ValueError:
                valid_id = False
            if (
                assignment.worker_id != self.worker_id
                or not assignment.epoch
                or not valid_id
                or not assignment.channel_id
                or session
                or len(self.sessions) >= self.capacity
            ):
                self.emit("failed", assignment)
                return
            api = CallAPI(self.http, call, self.worker_id, assignment.epoch)
            session = Session(assignment, api)
            self.sessions[call] = session
            session.task = asyncio.create_task(self.run_call(session))
            self.tasks.add(session.task)
            session.task.add_done_callback(self.tasks.discard)
        elif session and session.assignment.epoch == assignment.epoch:
            if action == "start" and session.attached.is_set():
                session.started.set()
            elif action == "release":
                del self.sessions[call]
                session.task.cancel()

    async def stream(self):
        domain = os.getenv(
            "WORKER_DOMAIN",
            f"voice-worker.{os.getenv('NAMESPACE', 'ayerf')}.svc.cluster.local",
        )
        host = "127.0.0.1" if domain == "localhost" else f"{self.worker_id}.{domain}"
        yield pb.WorkerEvent(
            hello=pb.Hello(
                worker_id=self.worker_id, address=host + ":7861", capacity=self.capacity
            )
        )
        while True:
            self.healthy = await self.models.ready()
            yield pb.WorkerEvent(
                heartbeat=pb.Heartbeat(
                    ready=self.healthy,
                    occupied=len(self.sessions),
                    draining=self.draining,
                )
            )
            deadline = asyncio.get_running_loop().time() + 2
            while True:
                try:
                    remaining = deadline - asyncio.get_running_loop().time()
                    yield await asyncio.wait_for(self.events.get(), timeout=remaining)
                except TimeoutError:
                    break

    async def disconnect(self):
        self.connected = False
        sessions = list(self.sessions.values())
        self.sessions.clear()
        for session in sessions:
            session.task.cancel()
        # A released call may still be delivering its final report.
        await asyncio.gather(*self.tasks, return_exceptions=True)
        self.events = asyncio.Queue()

    async def connect(self):
        target = os.getenv("TELEPHONY_ADDR", "telephony:50051")
        auth = bearer("SVC_VOICE_AGENT_KEY")["Authorization"]
        while True:
            try:
                async with grpc.aio.insecure_channel(target) as channel:
                    # A Service can exist before its first endpoint during rollout.
                    await asyncio.wait_for(channel.channel_ready(), timeout=3)
                    client = voice_pb2_grpc.VoiceStub(channel)
                    async for cmd in client.Connect(
                        self.stream(), metadata=(("authorization", auth),)
                    ):
                        self.connected = True
                        self.command(cmd)
            except TimeoutError:
                log.warning("TELEPHONY_ADDR is not ready")
            except grpc.aio.AioRpcError as error:
                if error.code() in (
                    grpc.StatusCode.UNAUTHENTICATED,
                    grpc.StatusCode.PERMISSION_DENIED,
                ):
                    log.error("telephony rejected SVC_VOICE_AGENT_KEY")
                else:
                    log.warning("telephony control stream closed: %s", error.code())
            finally:
                await self.disconnect()
            await asyncio.sleep(1)

    async def prefetch(self, request):
        expected = f"Bearer {self.token}"
        if not compare_digest(
            request.headers.get("Authorization", "").encode(), expected.encode()
        ):
            raise web.HTTPUnauthorized()
        try:
            data = await request.json()
            session = self.sessions.get(data["call_id"])
            epoch = data["epoch"]
        except (TypeError, KeyError, ValueError):
            raise web.HTTPBadRequest()
        if not session or not session.prepared or session.assignment.epoch != epoch:
            raise web.HTTPConflict()
        return web.json_response({"ok": True})

    async def websocket(self, request):
        if not compare_digest(
            request.query.get("token", "").encode(), self.token.encode()
        ):
            raise web.HTTPUnauthorized()
        call_id = request.headers.get("X-Call-ID")
        session = self.sessions.get(call_id)
        if (
            not session
            or not session.prepared
            or session.socket is not None
            or str(session.assignment.epoch) != request.headers.get("X-Epoch")
        ):
            raise web.HTTPConflict()
        socket = web.WebSocketResponse(
            protocols=("media",), max_msg_size=65536, compress=False
        )
        await socket.prepare(request)
        try:
            event = await socket.receive_json(timeout=3)
            if (
                self.sessions.get(call_id) is not session
                or session.socket is not None
                or not isinstance(event, dict)
                or event.get("event") != "MEDIA_START"
                or event.get("channel_id") != session.assignment.channel_id
                or event.get("format") != "ulaw"
                or event.get("unbuffered")
            ):
                raise ValueError("bad MEDIA_START")
            session.socket = socket
            session.attached.set()
            await session.done.wait()
        except (TimeoutError, ValueError, TypeError):
            await socket.close(code=1008)
        finally:
            await socket.close()
        return socket

    async def health(self, request):
        ok = self.connected and self.healthy
        status = 503 if request.path == "/readyz" and not ok else 200
        return web.json_response(
            {"ready": ok, "draining": self.draining, "occupied": len(self.sessions)},
            status=status,
        )

    async def metrics(self, request):
        return web.Response(
            text=f"ayerf_worker_occupied {len(self.sessions)}\n"
            f"ayerf_worker_capacity {self.capacity}\n"
            f"ayerf_worker_ready {int(self.connected and self.healthy)}\n"
        )


async def app():
    for key in ("SVC_VOICE_AGENT_KEY", "PIPECAT_TOKEN", "WEBHOOK_SECRET"):
        if not os.getenv(key):
            raise RuntimeError(f"missing {key}")
    if os.getenv("TELEPHONY_WS_AUTH", "required") != "required":
        raise RuntimeError("TELEPHONY_WS_AUTH must be required")
    http = aiohttp.ClientSession()
    worker = Worker(http)
    server = web.Application(client_max_size=4096)
    server.add_routes(
        [
            web.get("/healthz", worker.health),
            web.get("/readyz", worker.health),
            web.get("/metrics", worker.metrics),
            web.get("/telephony/ws", worker.websocket),
            web.post("/prefetch", worker.prefetch),
        ]
    )

    async def start(app):
        task = asyncio.create_task(worker.connect())

        async def shutdown(app):
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await http.close()

        app.on_shutdown.append(shutdown)

    server.on_startup.append(start)
    return server
