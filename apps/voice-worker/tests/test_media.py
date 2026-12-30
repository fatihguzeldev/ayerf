import asyncio
import audioop
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

from aiohttp import WSMsgType
from pipecat.frames.frames import InputAudioRawFrame
from pipecat.processors.frame_processor import FrameDirection

from voice.media import Listen, Utterance, run_media

# Tiny Voca Turkish tr_male, “Merhaba, pazar günü açık mısınız?”
# Same PCMU payload as tests/load/caller.py after trimming trailing silence.
PROMPT = Path(__file__).with_name("merhaba.ulaw").read_bytes()
SILENCE = b"\xff" * 160


class ListenTest(unittest.TestCase):
    def test_mid_sentence_pause_is_not_a_turn(self):
        asyncio.run(self.replay())

    async def replay(self):
        listener = Listen(SimpleNamespace(executing=False))
        listener.broadcast_interruption = AsyncMock()
        listener.push_frame = AsyncMock()
        try:
            for extra in (0, 3):
                # Stretch the pause after "Merhaba" by up to 60 ms.
                audio = PROMPT[:6400] + SILENCE * extra + PROMPT[6400:]
                # 161 packets per turn cycle all eight 20 ms offsets in 32 ms windows.
                for offset in range(8):
                    await feed(listener, audio)
                    early = listener.push_frame.await_count
                    await feed(listener, SILENCE * 34)  # 680 ms to detect the end.
                    with self.subTest(extra=extra, offset=offset):
                        self.assertEqual(early, 0)
                        listener.broadcast_interruption.assert_awaited_once()
                        listener.push_frame.assert_awaited_once()
                        self.assertIsInstance(
                            listener.push_frame.await_args.args[0], Utterance
                        )
                    await feed(listener, SILENCE * (14 - extra))
                    listener.broadcast_interruption.reset_mock()
                    listener.push_frame.reset_mock()
        finally:
            await listener.vad.cleanup()


async def feed(listener, audio):
    for index in range(0, len(audio), 160):
        packet = audio[index : index + 160]
        frame = InputAudioRawFrame(audioop.ulaw2lin(packet, 2), 8000, 1)
        await listener.process_frame(frame, FrameDirection.DOWNSTREAM)


class MediaTimeoutTest(unittest.IsolatedAsyncioTestCase):
    async def test_late_media_is_not_silence_but_dtx_ends_the_turn(self):
        packets = asyncio.Queue()
        transcribed = asyncio.Queue()
        speaking = asyncio.Event()
        missed = asyncio.Event()

        async def receive(timeout):
            try:
                return await asyncio.wait_for(packets.get(), timeout)
            except TimeoutError:
                if speaking.is_set():
                    missed.set()
                raise

        async def transcribe(audio, metrics):
            transcribed.put_nowait(audio)
            return "Merhaba"

        def send(data):
            for index in range(0, len(data), 160):
                packets.put_nowait(
                    SimpleNamespace(
                        type=WSMsgType.BINARY, data=data[index : index + 160]
                    )
                )

        socket = SimpleNamespace(
            closed=False,
            receive=receive,
            send_json=AsyncMock(side_effect=lambda event: speaking.set()),
        )
        call = SimpleNamespace(
            executing=False,
            opening=lambda _: None,
            models=SimpleNamespace(transcribe=transcribe),
            answer=AsyncMock(return_value=None),
        )
        task = asyncio.create_task(run_media(socket, call, False))
        try:
            send(SILENCE * 12 + PROMPT[:6400])
            await asyncio.wait_for(missed.wait(), 3)
            resumed = asyncio.get_running_loop().time()
            send(PROMPT[6400:])
            # No further packets. A phone using discontinuous transmission
            # must still finish this utterance exactly once.
            audio = await asyncio.wait_for(transcribed.get(), 2)
            self.assertGreaterEqual(asyncio.get_running_loop().time() - resumed, 0.576)
            self.assertTrue(audioop.ulaw2lin(PROMPT, 2) in audioop.ulaw2lin(audio, 2))
        finally:
            packets.put_nowait(SimpleNamespace(type=WSMsgType.CLOSE))
            await asyncio.wait_for(task, 3)
        self.assertTrue(transcribed.empty())
