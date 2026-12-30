import asyncio
import audioop
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

from pipecat.frames.frames import InputAudioRawFrame
from pipecat.processors.frame_processor import FrameDirection

from voice.media import Listen, Utterance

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
