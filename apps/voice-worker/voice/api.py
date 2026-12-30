import asyncio
import json
import os
from dataclasses import dataclass
from time import monotonic
from uuid import uuid4

import aiohttp


def bearer(key):
    return {"Authorization": f"Bearer {os.environ[key]}"}


@dataclass
class CallAPI:
    http: aiohttp.ClientSession
    call_id: str
    worker_id: str
    epoch: int

    async def request(self, path, *, body=None, timeout=5):
        key = "WEBHOOK_SECRET" if path == "webhook" else "SVC_VOICE_AGENT_KEY"
        url = os.getenv("SERVER_BASE_URL", "http://backend:3000")
        url += f"/internal/calls/{self.call_id}/{path}"
        identity = {"worker_id": self.worker_id, "epoch": self.epoch}
        args = {"params": identity} if body is None else {"json": {**identity, **body}}
        async with self.http.request(
            "GET" if body is None else "POST",
            url,
            headers=bearer(key),
            allow_redirects=False,
            timeout=aiohttp.ClientTimeout(total=timeout),
            **args,
        ) as response:
            if response.status != 200:
                raise RuntimeError(f"backend {path}: {response.status} (check {key})")
            return await response.json()

    async def webhook(self, event, *, event_id=None, **fields):
        event_id = event_id or str(uuid4())
        body = {"type": event, "event_id": event_id, **fields}
        for attempt in range(2):
            try:
                await self.request("webhook", body=body, timeout=2)
                return event_id
            except (aiohttp.ClientError, TimeoutError):
                if attempt:
                    raise

    async def tool(self, name, arguments, confirmed):
        operation_id = str(uuid4())
        try:
            reply = await self.request(
                "tools",
                timeout=32,
                body={
                    "operation_id": operation_id,
                    "name": name,
                    "arguments": arguments,
                    "confirmed": confirmed,
                },
            )
            return reply["result"]
        except (TimeoutError, aiohttp.ClientError, RuntimeError):
            # A lost response does not imply the action failed.
            config = await self.request("config")
            for operation in config["operations"]:
                if operation["operation_id"] == operation_id:
                    return operation["result"]
            return {"status": "unknown"}


class Models:
    def __init__(self, http, synthetic=False):
        self.http = http
        self.synthetic = synthetic
        self.urls = {
            name: os.getenv(name.upper() + "_URL", f"http://{name}:8000")
            for name in ("stt", "llm", "tts")
        }

    async def ready(self):
        async def check(url):
            async with self.http.get(
                url + "/readyz", timeout=aiohttp.ClientTimeout(total=1.5)
            ) as response:
                return response.status == 200

        if self.synthetic:
            return True
        try:
            return all(
                await asyncio.gather(*(check(url) for url in self.urls.values()))
            )
        except (aiohttp.ClientError, TimeoutError):
            return False

    async def infer(self, stage, data, metrics):
        if self.synthetic:
            metrics[f"{stage}_ms"] = 0
            if stage == "stt":
                return "Cumartesi kaça kadar açıksınız?"
            if stage == "llm":
                return "Saat beşe kadar açığız."
            # 350 ms reference tone for SIP load tests.
            return bytes.fromhex("ffafa29b999ba2afff2f221b191b222f") * 175

        endpoint = {"stt": "/transcribe", "llm": "/chat", "tts": "/speak"}[stage]
        started = monotonic()
        async with self.http.post(
            self.urls[stage] + endpoint,
            headers=bearer("SVC_VOICE_AGENT_KEY"),
            allow_redirects=False,
            timeout=aiohttp.ClientTimeout(total=45),
            **({"data": data} if stage == "stt" else {"json": data}),
        ) as response:
            if response.status != 200:
                raise RuntimeError(
                    f"{stage}: {response.status} (check SVC_VOICE_AGENT_KEY)"
                )
            result = await response.read()
            for name in ("Queue", "Inference", "First-Token"):
                header = f"X-{name}-Ms"
                if header in response.headers:
                    key = f"{stage}_{name.lower().replace('-', '_')}_ms"
                    if name == "First-Token" and key in metrics:
                        key = f"{stage}_retry_first_token_ms"
                    metrics[key] = metrics.get(key, 0) + float(response.headers[header])
            key = f"{stage}_ms"
            metrics[key] = metrics.get(key, 0) + round(
                (monotonic() - started) * 1000, 1
            )
            return result if stage == "tts" else json.loads(result)["text"]

    async def transcribe(self, audio, metrics):
        return await self.infer("stt", audio, metrics)

    async def chat(self, messages, tools, metrics):
        return await self.infer("llm", {"messages": messages, "tools": tools}, metrics)

    async def speak(self, text, metrics, voice="tr_female"):
        return await self.infer(
            "tts", {"language": "tr-TR", "voice": voice, "text": text}, metrics
        )
