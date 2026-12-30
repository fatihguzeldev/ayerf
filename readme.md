# ayerf

i built a Turkish call center that runs on one Apple Silicon Mac. call 101 to book a garage visit or 102 to talk to a shop. the agents can call back, use an API and transfer a call to a person.

![ten simultaneous calls with the local models](docs/calls.png)

## start

i used a 24 GB Mac with Xcode command line tools, Homebrew and Docker Desktop running. the Rocky Linux VM takes 6 cores, 7 GiB of RAM and a sparse 45 GiB disk. the first run downloads the VM, images, Linphone and model weights.

```sh
brew install lima kubectl helm uv openssl@3
make up
```

open [the panel](http://127.0.0.1:3001) as `admin@ayerf.test`. get `DEMO_PASSWORD` from `.ayerf/secrets.env`. keep the whole `.ayerf` directory private and with this checkout. its keys belong to this VM.

## make a call

1. run `make phone` in another terminal. open [1001](http://127.0.0.1:3003). this uses the installed Linphone SDK with sample Turkish speech and leaves the microphone alone.
2. dial 101. ask about opening hours, request a slot and confirm. wait for the answer after each button. hang up.
3. in **Görüşmeler**, choose **Yeni arama** and start the call. answer on 1001. the agent speaks first.
4. select either call to read the transcript and play the recording. mute either side to hear the other.
5. for a transfer, run `make operator`, open [1002](http://127.0.0.1:3004) and ask 101 for a person.

for a microphone call, stop the test phone and use Linphone Desktop. `make access` prints the SIP address and CA path. use `SIP_1001`, TLS on 5061, SRTP with SDES and PCMU. trust the local CA in the client. dial 600 to check the echo. only one client can register per extension.

## connect a tool

in **Araçlar**, add a GET tool called `lookup_shipment`. use `http://backend:3000/demo/shipments/{id}` and read `status`. describe it as `takip numarasıyla kargonun durumunu sorgula`. give Deniz access in **Temsilciler** and call 102 with tracking number 12345. to allow another host, set `TOOL_ORIGINS` before `make up`.

## check it

- `make doctor` checks the cluster, keys, a Turkish model round trip and [Grafana](http://127.0.0.1:3002/d/ayerf/capacity). use `admin` and `GRAFANA_PASSWORD`.
- stop both test phones before `make test-e2e` or `make test-resilience`. these place local calls. the latter interrupts ARI, stops a router and a worker, and changes capacity during the test.
- finish calls before `make down` or another `make up`. the database, audio and models stay on disk.

[call flow](docs/architecture.md) · [decisions](docs/decisions.md) · [measurements](docs/benchmarks.md)
