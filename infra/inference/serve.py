import asyncio
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from hmac import compare_digest
from time import monotonic

from aiohttp import web
from models import Qwen, TinyVoca, Whisper
from services import MODELS, PORTS


def valid(name, data):
    if name == "stt":
        return 160 <= len(data) <= 8000 * 25
    if not isinstance(data, dict):
        return False
    if name == "tts":
        return (
            isinstance(data.get("text"), str)
            and 0 < len(data["text"]) <= 800
            and data.get("language") == "tr-TR"
            and data.get("voice", "tr_female") in ("tr_female", "tr_male")
        )
    messages = data.get("messages")
    return (
        isinstance(messages, list)
        and 0 < len(messages) <= 50
        and all(
            isinstance(m, dict)
            and isinstance(m.get("content"), str)
            and m.get("role") in ("system", "user", "assistant", "tool")
            for m in messages
        )
        and isinstance(data.get("tools", []), list)
    )


async def app(name, executor):
    loop = asyncio.get_running_loop()

    def run(callback, *args):
        return loop.run_in_executor(executor, callback, *args)

    model = await run({"stt": Whisper, "llm": Qwen, "tts": TinyVoca}[name])
    slots = asyncio.Semaphore(model.capacity)
    key = f"Bearer {os.environ['SVC_VOICE_AGENT_KEY']}".encode()
    info = {"service": name, "device": model.device, "model": MODELS[name]["repo"]}
    stats = {
        "requests_total": 0,
        "errors_total": 0,
        "queue_seconds_total": 0,
        "inference_seconds_total": 0,
        "active": 0,
    }

    async def infer(data):
        if name == "llm":
            return await model.complete(data, run)
        return await run(model.infer, data)

    await infer(model.sample)

    async def ready(request):
        return web.json_response(info)

    async def metrics(request):
        return web.Response(
            text="".join(
                f'ayerf_model_{k}{{model="{name}"}} {v}\n' for k, v in stats.items()
            )
        )

    async def post(request):
        if not compare_digest(request.headers.get("Authorization", "").encode(), key):
            raise web.HTTPUnauthorized()
        try:
            data = await request.read() if name == "stt" else await request.json()
        except ValueError:
            raise web.HTTPBadRequest()
        if not valid(name, data):
            raise web.HTTPBadRequest()
        if stats["active"] >= 32:
            raise web.HTTPTooManyRequests()
        stats["active"] += 1
        stats["requests_total"] += 1
        queued = monotonic()
        try:
            async with slots:
                started = monotonic()
                result, first = await infer(data)
                done = monotonic()
        except (RuntimeError, ValueError, TypeError, KeyError) as error:
            stats["errors_total"] += 1
            print(name, type(error).__name__, file=sys.stderr)
            raise web.HTTPUnprocessableEntity()
        finally:
            stats["active"] -= 1
        stats["queue_seconds_total"] += started - queued
        stats["inference_seconds_total"] += done - started
        headers = {
            "X-Queue-Ms": f"{1000 * (started - queued):.1f}",
            "X-Inference-Ms": f"{1000 * (done - started):.1f}",
            "X-Device": model.device,
        }
        if first is not None:
            headers["X-First-Token-Ms"] = f"{first:.1f}"
        if name == "tts":
            return web.Response(
                body=result, content_type="audio/basic", headers=headers
            )
        return web.json_response({"text": result}, headers=headers)

    server = web.Application(client_max_size=256 * 1024)
    server.add_routes(
        [
            web.get("/readyz", ready),
            web.get("/healthz", ready),
            web.get("/metrics", metrics),
            web.post(model.path, post),
        ]
    )
    return server


if __name__ == "__main__":
    service = sys.argv[1]
    with ThreadPoolExecutor(max_workers=1) as executor:
        web.run_app(
            app(service, executor),
            host="127.0.0.1",
            port=PORTS[service],
            access_log=None,
            shutdown_timeout=5,
        )
