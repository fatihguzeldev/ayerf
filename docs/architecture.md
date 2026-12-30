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

## run locally

start Docker Desktop. the Mac needs Xcode command line tools and Homebrew. the Rocky Linux VM uses 6 cores, 7 GiB of RAM and a sparse 45 GiB disk. the first run downloads Linphone, the VM, images and model weights.

```sh
brew install lima kubectl helm uv openssl@3
make up
make phone
```

open [the panel](http://127.0.0.1:3001) as `admin@ayerf.test` with `DEMO_PASSWORD` from `.ayerf/secrets.env`. keep `.ayerf` private and with this checkout.

[1001](http://127.0.0.1:3003) uses the Linphone SDK with sample speech. dial 600 for echo, 101 for the garage or 102 for the shop. wait for each reply. for transfers run `make operator` and open [1002](http://127.0.0.1:3004). use **Yeni arama** to call back and **Görüşmeler** to replay either side.

to speak on [1001](http://127.0.0.1:3003), run `make mic` in place of `make phone`. if the test phone is already running, stop it first and reload the tab after switching. Linphone uses the Mac’s default input and output. allow microphone access if macOS asks. Asterisk records both sides. end the call with **Bitir** before closing the tab.

to use Linphone Desktop, stop 1001 and run `make access` for the address and CA path. use `SIP_1001`, TLS on 5061, SRTP with SDES and PCMU. trust the local CA.

`make doctor` checks the services. open [Grafana](http://127.0.0.1:3002/d/ayerf/capacity) with `admin` and `GRAFANA_PASSWORD`. stop both phones before `make test-e2e` or `make test-resilience`. the latter interrupts live test calls. finish calls before `make down`. it keeps the data and models.
