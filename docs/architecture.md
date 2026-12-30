# what happens when you dial 101?

```text
Linphone ── SIP/TLS + SRTP ── Asterisk ── WebSocket ── media-router ── voice-worker
                                 │                                        │
                                ARI                              Whisper → Qwen → TTS
                                 └──────────┐                         on the Mac
panel ── HTTP + SSE ── backend ── gRPC ── telephony
                          │                 │
               GoTrue · S3 · PostgreSQL ────┘
```

Asterisk hands the incoming channel to `Stasis(ayerf,trunk,101,1001)`. telephony asks the backend which agent owns 101. it reserves a slot on the least busy eligible worker in PostgreSQL. the worker fetches the agent’s settings before it accepts audio.

Asterisk opens `/telephony/ws`. the router looks up the channel on the first message and forwards the stream to the reserved pod. Asterisk bridges the two legs. Pipecat processes the 8 kHz μ-law audio. an outbound call waits for the person to answer before opening the media leg.

when slots run out, callers hear a Turkish announcement. after 60 seconds, pressing 1 requests a callback. i keep the original queue ticket.

i start two workers with three slots each. the seventh caller triggers a third worker. the tenth needs a fourth. i cap the shared Mac at ten AI sessions. the scaler counts calls, reservations, waiting callers and callbacks. to remove a worker, it blocks new reservations on the highest numbered pod. it waits for that worker to confirm it has no calls or reservations left.

if a worker dies, telephony keeps the caller on the line, detaches the old media channel and tries another worker. a new assignment number invalidates old updates. the replacement reads the transcript and tool results. unconfirmed speech can repeat.

Asterisk records both directions on the caller’s channel. telephony retrieves the WAV files over ARI and sends them to the backend for storage. the panel loads them with the signed-in user’s permissions.
