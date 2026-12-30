import asyncio
import json

import aiohttp

from .api import Models


async def probe(models):
    if not await models.ready():
        raise RuntimeError("check STT_URL, LLM_URL and TTS_URL")
    info = {}
    for name, url in models.urls.items():
        async with models.http.get(url + "/readyz") as response:
            info[name] = await response.json()
        device = info[name].get("device", "").lower()
        if "gpu" not in device:
            raise RuntimeError(f"{name}: GPU unverified ({device})")
    metrics = {}
    audio = await models.speak("Cumartesi kaça kadar açıksınız?", {}, "tr_male")
    text = await models.transcribe(audio, metrics)
    if "cumartesi" not in text.lower():
        raise RuntimeError(f"STT_URL failed Turkish phone audio check: {text!r}")
    answer = await models.chat(
        [
            {
                "role": "system",
                "content": "Türkçe, tek cümleyle yanıt ver. Cumartesi saat 17:00'de kapanıyoruz.",
            },
            {"role": "user", "content": text},
        ],
        [],
        metrics,
    )
    if not answer:
        raise RuntimeError("LLM_URL produced no response")
    output = await models.speak(answer, metrics)
    if len(output) < 1600 or len(set(output)) < 32:
        raise RuntimeError("TTS_URL produced no usable audio")
    return {
        "models": info,
        "transcript": text,
        "reply": answer,
        "audio_ms": len(output) // 8,
        **metrics,
    }


async def main():
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5)) as http:
        result = await probe(Models(http))
        print(json.dumps(result, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    asyncio.run(main())
