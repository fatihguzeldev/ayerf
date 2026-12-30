import asyncio
import audioop
import json
from dataclasses import dataclass, field
from time import monotonic

from aiohttp import ClientError, WSMsgType
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams, VADState
from pipecat.frames.frames import DataFrame, InputAudioRawFrame, InterruptionFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineWorker
from pipecat.processors.frame_processor import FrameProcessor
from pipecat.workers.runner import WorkerRunner

from .conversation import REPEAT


@dataclass
class Utterance(DataFrame):
    audio: bytes
    endpoint_ms: int


@dataclass
class Line(DataFrame):
    text: str
    started: float
    metrics: dict = field(default_factory=dict)


class Listen(FrameProcessor):
    def __init__(self, conversation):
        super().__init__()
        self.conversation = conversation
        self.vad = SileroVADAnalyzer(
            params=VADParams(
                confidence=0.55, start_secs=0.13, stop_secs=0.576, min_volume=0.3
            )
        )
        self.vad.set_sample_rate(8000)
        self.buffer = bytearray()
        self.speaking = False
        self.silence = 0

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if not isinstance(frame, InputAudioRawFrame):
            await self.push_frame(frame, direction)
            return
        if self.conversation.executing:
            return
        state = await self.vad.analyze_audio(frame.audio)
        self.buffer.extend(frame.audio)
        if state == VADState.SPEAKING:
            self.silence = 0
            if not self.speaking:
                self.speaking = True
                await self.broadcast_interruption()
        if not self.speaking:
            del self.buffer[:-8000]  # Half a second of speech before VAD confirmation.
            return
        if state in (VADState.STOPPING, VADState.QUIET):
            self.silence += len(frame.audio)
        if state == VADState.QUIET or len(self.buffer) >= 20 * 16000:
            audio = audioop.lin2ulaw(self.buffer, 2)
            await self.push_frame(Utterance(audio, self.silence // 16))
            self.speaking = False
            self.buffer.clear()
            self.silence = 0

    async def cleanup(self):
        await super().cleanup()
        await self.vad.cleanup()


class Respond(FrameProcessor):
    def __init__(self, conversation):
        super().__init__()
        self.conversation = conversation

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if not isinstance(frame, Utterance):
            await self.push_frame(frame, direction)
            return
        started = monotonic()
        metrics = {"endpoint_ms": frame.endpoint_ms}
        try:
            user = await self.conversation.models.transcribe(frame.audio, metrics)
            answer = await self.conversation.answer(user, metrics) if user else REPEAT
            if answer:
                await self.push_frame(Line(answer, started, metrics))
        except (
            RuntimeError,
            ValueError,
            TypeError,
            KeyError,
            ClientError,
            OSError,
        ) as error:
            await self.push_error(f"turn failed: {type(error).__name__}", fatal=True)


class Playback(FrameProcessor):
    def __init__(self, conversation, socket):
        super().__init__()
        self.conversation = conversation
        self.socket = socket
        self.mark = None
        self.played = asyncio.Event()

    def acknowledge(self, event):
        if self.mark and event.get("correlation_id") == self.mark:
            self.played.set()

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, InterruptionFrame):
            await self.socket.send_json({"command": "FLUSH_MEDIA"})
        if not isinstance(frame, Line):
            await self.push_frame(frame, direction)
            return
        try:
            await self.say(frame)
        except (
            RuntimeError,
            ValueError,
            TypeError,
            KeyError,
            ClientError,
            OSError,
        ) as error:
            await self.push_error(
                f"playback failed: {type(error).__name__}", fatal=True
            )
        finally:
            self.mark = None

    async def say(self, line):
        api = self.conversation.api
        audio = await self.conversation.models.speak(line.text, line.metrics)
        if not audio:
            raise ValueError("empty TTS response")
        event = {"role": "assistant", "text": line.text}
        self.mark = await api.webhook("transcript", confirmed=False, **event)
        self.played.clear()
        audio += b"\xff" * (-len(audio) % 160)
        start = monotonic()
        for offset in range(0, len(audio), 800):
            # Asterisk paces G.711 frames. Keep at most half a second queued.
            await asyncio.sleep(max(0, start + offset / 8000 - 0.4 - monotonic()))
            await self.socket.send_bytes(audio[offset : offset + 800])
            if not offset:
                line.metrics["first_audio_ms"] = round(
                    (monotonic() - line.started) * 1000, 1
                )
                print(
                    json.dumps(
                        {
                            "call_id": api.call_id,
                            "epoch": api.epoch,
                            "synthetic": self.conversation.models.synthetic,
                            **line.metrics,
                        }
                    )
                )
        await self.socket.send_json(
            {"command": "MARK_MEDIA", "correlation_id": self.mark}
        )
        await asyncio.wait_for(self.played.wait(), timeout=4)
        self.conversation.heard(line.text)
        await api.webhook(
            "transcript",
            event_id=self.mark,
            confirmed=True,
            metrics=line.metrics,
            **event,
        )


async def run_media(socket, conversation, recovery):
    listener = await asyncio.to_thread(Listen, conversation)
    playback = Playback(conversation, socket)
    pipeline = PipelineWorker(
        Pipeline([listener, Respond(conversation), playback]),
        enable_rtvi=False,
        enable_turn_tracking=False,
        idle_timeout_secs=None,
    )
    runner = WorkerRunner(handle_sigint=False, handle_sigterm=False)
    await runner.add_workers(pipeline)
    intro = conversation.opening(recovery)
    if intro:
        await pipeline.queue_frame(Line(intro, monotonic()))

    async def receive():
        last_audio = monotonic()
        stop = listener.vad.params.stop_secs
        poll = 0.1
        while not socket.closed:
            try:
                message = await socket.receive(timeout=poll)
            except TimeoutError:
                # A delayed packet can still contain speech. Only backfill a gap
                # after a full VAD stop interval without audio (phone DTX).
                if not listener.speaking:
                    continue
                if last_audio is not None and monotonic() - last_audio < stop:
                    continue
                silence = stop if last_audio is not None else poll
                last_audio = None
                for _ in range(round(silence / 0.02)):
                    await pipeline.queue_frame(InputAudioRawFrame(bytes(320), 8000, 1))
                continue
            if message.type == WSMsgType.BINARY:
                last_audio = monotonic()
                await pipeline.queue_frame(
                    InputAudioRawFrame(audioop.ulaw2lin(message.data, 2), 8000, 1)
                )
            elif message.type == WSMsgType.TEXT:
                event = json.loads(message.data)
                if event.get("event") == "MEDIA_MARK_PROCESSED":
                    playback.acknowledge(event)
            else:
                break

    task = asyncio.create_task(runner.run())
    reader = asyncio.create_task(receive())
    try:
        done, _ = await asyncio.wait(
            {task, reader}, return_when=asyncio.FIRST_COMPLETED
        )
        for completed in done:
            completed.result()
    finally:
        reader.cancel()
        if not task.done():
            await pipeline.cancel()
        await asyncio.gather(reader, task, return_exceptions=True)
