import asyncio
import audioop
import os
import sys
from copy import deepcopy
from dataclasses import dataclass, field
from functools import lru_cache
from time import monotonic
from typing import ClassVar

import numpy as np
from scipy.signal import resample_poly
from services import STATE


def mlx_gpu():
    import mlx.core as mx

    if not mx.metal.is_available():
        raise RuntimeError("Metal unavailable")
    mx.set_default_device(mx.gpu)
    mx.set_cache_limit(256 * 1024**2)
    return f"MLX {mx.default_device()} ({mx.device_info()['device_name']})"


class Whisper:
    capacity = 1
    path = "/transcribe"
    sample = b"\xff" * 8000

    def __init__(self):
        self.device = mlx_gpu()

    def infer(self, audio):
        import mlx_whisper

        pcm = np.frombuffer(audioop.ulaw2lin(audio, 2), np.int16)
        waveform = resample_poly(pcm.astype(np.float32) / 32768, 2, 1)
        result = mlx_whisper.transcribe(
            waveform,
            path_or_hf_repo=str(STATE / "models/stt"),
            language="tr",
            temperature=0.0,
            condition_on_previous_text=False,
            without_timestamps=True,
            sample_len=128,
        )
        return result["text"].strip(), None


class TinyVoca:
    capacity = 1
    path = "/speak"
    sample: ClassVar = {
        "language": "tr-TR",
        "text": "Merhaba, nasıl yardımcı olabilirim?",
    }

    def __init__(self):
        import torch

        root = STATE / "models/tts"
        sys.path.insert(0, str(root / "code"))
        from tiny_voca import model
        from tiny_voca.infer import load_model

        if not torch.backends.mps.is_available():
            raise RuntimeError("MPS unavailable")
        torch.set_num_threads(2)
        self.model = load_model(root / "tiny-voca-turkish.pt", device="mps")
        self.device = f"PyTorch {next(self.model.parameters()).device} (Apple GPU)"

        # The oscillator integrates phase in float64, unsupported on MPS.
        pulse = model.pulse_train

        def oscillator(f0, *args, **kwargs):
            result = pulse(f0.cpu(), *args, **kwargs)
            if isinstance(result, tuple):
                return tuple(value.float().to(f0.device) for value in result)
            return result.to(f0.device)

        model.pulse_train = oscillator

    def infer(self, data):
        from tiny_voca import text
        from tiny_voca.infer import speak_text

        try:
            wave, _ = speak_text(
                self.model, data["text"], data.get("voice", "tr_female")
            )
        finally:
            text._mem.clear()  # Don't retain prior callers' phrases in eSpeak's cache.
        pcm = resample_poly(wave.numpy(), 1, 3)
        pcm = (np.clip(pcm, -1, 1) * 32767).astype(np.int16)
        return audioop.lin2ulaw(pcm.tobytes(), 2), None


@dataclass
class Completion:
    future: asyncio.Future
    start: float
    first: float | None = None
    tokens: list[int] = field(default_factory=list)


class Qwen:
    path = "/chat"
    sample: ClassVar = {"messages": [{"role": "user", "content": "Merhaba"}]}

    def __init__(self):
        self.device = mlx_gpu()
        from mlx_lm import load
        from mlx_lm.generate import BatchGenerator

        self.capacity = int(os.getenv("LLM_BATCH_SIZE", "10"))
        if not 1 <= self.capacity <= 16:
            raise ValueError("LLM_BATCH_SIZE must be between 1 and 16")
        self.model, self.tokenizer = load(str(STATE / "models/llm"))
        self.generator = BatchGenerator(
            self.model,
            max_tokens=96,
            stop_tokens=[[token] for token in self.tokenizer.eos_token_ids],
            completion_batch_size=self.capacity,
            prefill_batch_size=min(self.capacity, 4),
        )
        self.pending = {}
        self.pump = None

    @lru_cache(maxsize=2)  # noqa: B019 - one model instance per process
    def system_cache(self, prefix):
        import mlx.core as mx
        from mlx_lm.models.cache import make_prompt_cache

        cache = make_prompt_cache(self.model)
        self.model(mx.array(prefix)[None], cache=cache)
        mx.eval([layer.state[:2] for layer in cache])
        return cache

    def insert(self, data):
        prompt = self.tokenizer.apply_chat_template(
            data["messages"],
            tools=data.get("tools"),
            add_generation_prompt=True,
            tokenize=True,
        )
        if len(prompt) > 4096:
            raise ValueError("context too long")
        if (
            data["messages"][0]["role"] == "system"
            and os.getenv("LLM_PREFIX_CACHE", "1") == "1"
        ):
            prefix = self.tokenizer.apply_chat_template(
                data["messages"][:1],
                tools=data.get("tools"),
                add_generation_prompt=False,
                tokenize=True,
            )
            if prompt[: len(prefix)] == prefix and len(prefix) < len(prompt):
                # Only the agent instructions and tool definitions are reusable.
                cache = deepcopy(self.system_cache(tuple(prefix)))
                return self.generator.insert([prompt[len(prefix) :]], caches=[cache])[0]
        return self.generator.insert([prompt])[0]

    async def complete(self, data, run):
        start = monotonic()
        uid = await run(self.insert, data)
        future = asyncio.get_running_loop().create_future()
        self.pending[uid] = Completion(future, start)
        if not self.pump or self.pump.done():
            self.pump = asyncio.create_task(self.generate(run))
        return await future

    async def generate(self, run):
        try:
            while self.pending:
                for token in await run(self.generator.next_generated):
                    item = self.pending[token.uid]
                    if item.first is None:
                        item.first = (monotonic() - item.start) * 1000
                    if token.finish_reason != "stop":
                        item.tokens.append(token.token)
                    if token.finish_reason:
                        self.pending.pop(token.uid)
                        if not item.future.done():
                            text = self.tokenizer.decode(item.tokens).strip()
                            item.future.set_result((text, item.first))
        except (KeyError, RuntimeError, ValueError, TypeError) as error:
            for item in self.pending.values():
                if not item.future.done():
                    item.future.set_exception(error)
            self.pending.clear()
