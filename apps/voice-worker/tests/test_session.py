import asyncio
import os
import unittest
from unittest.mock import patch
from uuid import uuid4

import grpc
from aiohttp import WSMsgType, web
from aiohttp.test_utils import TestClient, TestServer
from test_conversation import configuration

from voice.media import SileroVADAnalyzer, VADState
from voice.v1 import voice_pb2 as pb
from voice.v1 import voice_pb2_grpc
from voice.worker import app


class Control(voice_pb2_grpc.VoiceServicer):
    def __init__(self):
        self.events = asyncio.Queue()
        self.commands = asyncio.Queue()

    async def Connect(self, requests, context):
        if dict(context.invocation_metadata()).get("authorization") != "Bearer agent":
            await context.abort(grpc.StatusCode.UNAUTHENTICATED, "invalid identity")

        async def read():
            async for event in requests:
                await self.events.put(event)

        reader = asyncio.create_task(read())
        try:
            yield pb.Command(drain=False)
            while True:
                yield await self.commands.get()
        finally:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)

    async def event(self, name):
        async with asyncio.timeout(6):
            while True:
                current = await self.events.get()
                if current.WhichOneof("event") == name:
                    return getattr(current, name)

    def command(self, **command):
        self.commands.put_nowait(pb.Command(**command))


class WorkerTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.call_id = str(uuid4())
        self.assignment = pb.Assignment(call_id=self.call_id, epoch=2)
        self.reserve = pb.Reserve(
            call_id=self.call_id,
            epoch=2,
            channel_id="channel",
            number="101",
            worker_id="voice-worker-0",
            direction="inbound",
        )
        self.headers = {"X-Call-ID": self.call_id, "X-Epoch": "2"}
        self.reports = asyncio.Queue()

        async def config(request):
            self.assertEqual(request.headers["Authorization"], "Bearer agent")
            self.assertEqual(request.query["epoch"], "2")
            return web.json_response(configuration())

        async def webhook(request):
            self.assertEqual(request.headers["Authorization"], "Bearer webhooks")
            await self.reports.put(await request.json())
            return web.json_response({"ok": True})

        backend = web.Application()
        backend.router.add_get(f"/internal/calls/{self.call_id}/config", config)
        backend.router.add_post(f"/internal/calls/{self.call_id}/webhook", webhook)
        server = TestServer(backend)
        await server.start_server()
        self.addAsyncCleanup(server.close)
        self.control = Control()
        rpc = grpc.aio.server()
        voice_pb2_grpc.add_VoiceServicer_to_server(self.control, rpc)
        port = rpc.add_insecure_port("127.0.0.1:0")
        await rpc.start()
        self.addAsyncCleanup(rpc.stop, 0)
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "HOSTNAME": "voice-worker-0",
                    "SYNTHETIC": "true",
                    "WORKER_CAPACITY": "1",
                    "SVC_VOICE_AGENT_KEY": "agent",
                    "WEBHOOK_SECRET": "webhooks",
                    "PIPECAT_TOKEN": "media",
                    "TELEPHONY_ADDR": f"127.0.0.1:{port}",
                    "SERVER_BASE_URL": str(server.make_url("")).rstrip("/"),
                },
            )
        )
        self.client = TestClient(TestServer(await app()))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        hello = await self.control.event("hello")
        self.assertEqual(hello.worker_id, self.reserve.worker_id)
        self.assertTrue((await self.control.event("heartbeat")).ready)

    async def reserve_call(self):
        self.control.command(reserve=self.reserve)
        self.assertEqual(await self.control.event("ready"), self.assignment)
        res = await self.client.post(
            "/prefetch",
            headers={"Authorization": "Bearer media"},
            json={"call_id": self.call_id, "epoch": 2},
        )
        self.assertEqual(res.status, 200)

    async def test_unauthorized_and_stale_reservations(self):
        self.assertEqual((await self.client.get("/telephony/ws?token=bad")).status, 401)
        self.assertEqual((await self.client.post("/prefetch")).status, 401)
        await self.reserve_call()
        headers = {**self.headers, "X-Epoch": "1"}
        self.assertEqual(
            (
                await self.client.get("/telephony/ws?token=media", headers=headers)
            ).status,
            409,
        )
        second = pb.Reserve(
            call_id=str(uuid4()),
            epoch=1,
            worker_id=self.reserve.worker_id,
            channel_id="other",
        )
        self.control.command(reserve=second)
        self.assertEqual((await self.control.event("failed")).call_id, second.call_id)
        socket = await self.client.ws_connect(
            "/telephony/ws?token=media", headers=self.headers
        )
        await socket.send_json(
            {"event": "MEDIA_START", "channel_id": "old", "format": "ulaw"}
        )
        self.assertEqual((await socket.receive()).type, WSMsgType.CLOSE)

    async def test_media_starts_only_after_bridge_and_confirmation_after_mark(self):
        await self.reserve_call()
        socket = await self.client.ws_connect(
            "/telephony/ws?token=media", headers=self.headers
        )
        await socket.send_json(
            {"event": "MEDIA_START", "channel_id": "channel", "format": "ulaw"}
        )
        self.assertEqual(await self.control.event("attached"), self.assignment)
        with self.assertRaises(TimeoutError):
            await socket.receive(timeout=0.1)
        self.control.command(release=pb.Assignment(call_id=self.call_id, epoch=1))
        self.control.command(start=self.assignment)

        async def line():
            first = await asyncio.wait_for(self.reports.get(), timeout=5)
            self.assertFalse(first["confirmed"])
            count = 0
            while True:
                message = await socket.receive(timeout=3)
                if message.type == WSMsgType.BINARY:
                    count += len(message.data)
                    continue
                if message.json()["command"] == "MARK_MEDIA":
                    break
            self.assertGreater(count, 160)
            self.assertEqual(message.json()["correlation_id"], first["event_id"])
            self.assertTrue(self.reports.empty())
            await socket.send_json(
                {"event": "MEDIA_MARK_PROCESSED", "correlation_id": first["event_id"]}
            )
            confirmed = await asyncio.wait_for(self.reports.get(), timeout=2)
            self.assertTrue(confirmed["confirmed"])
            self.assertEqual(first["event_id"], confirmed["event_id"])
            return confirmed

        self.assertEqual((await line())["text"], "Merhaba")

        async def classify(vad, pcm):
            return VADState.SPEAKING if any(pcm) else VADState.QUIET

        with patch.object(SileroVADAnalyzer, "analyze_audio", classify):
            for _ in range(2):
                await socket.send_bytes(bytes(1600))
                await socket.send_bytes(b"\xff" * 1600)
                user = await asyncio.wait_for(self.reports.get(), timeout=4)
                self.assertEqual(user["role"], "user")
                self.assertIn("stt_ms", (await line())["metrics"])
        self.control.command(release=self.assignment)
        self.assertEqual(
            (await asyncio.wait_for(self.reports.get(), timeout=4))["type"], "end"
        )
        self.assertEqual((await socket.receive(timeout=4)).type, WSMsgType.CLOSE)
