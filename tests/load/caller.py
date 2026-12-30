"""SIPp owns SIP. Each advertised PCMU port gets a separate paced sender and receiver."""
import json
from pathlib import Path
import selectors
import socket
import struct
import subprocess
import sys
import time

LOOPBACK = "127.0.0.1"
SILENCE = b"\xff" * 160


def linear(code):
    code = ~code & 127
    return ((132 + (code & 15) * 8) << (code >> 4)) - 132


# A frame with at least eight samples over -39 dBFS is considered audible.
LOUD = bytes(int(linear(i) > 368) for i in range(256))


def audible(payload):
    return payload.translate(LOUD).count(1) >= 8


def samples(path):
    raw = Path(path).read_bytes()
    frames = [raw[i:i + 160].ljust(160, b"\xff") for i in range(0, len(raw), 160)]
    last = max(i for i, frame in enumerate(frames) if audible(frame))
    return frames[:last + 1]


class Leg:
    def __init__(self, number, selector):
        self.number = number
        self.port = 24000 + 2 * (number - 2000)
        self.udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.udp.bind((LOOPBACK, self.port))
        self.udp.setblocking(False)
        selector.register(self.udp, selectors.EVENT_READ, self)
        self.peer = None
        self.seq = self.sent = self.received = 0
        self.last_audio = 0
        self.offset = 0
        self.ends = []
        self.delays = []

    def receive(self, now):
        data, addr = self.udp.recvfrom(4096)
        if addr != self.peer or len(data) < 172 or data[1] & 127:
            return
        self.received += 1
        if not audible(data[-160:]):
            return
        self.last_audio = now
        if len(self.delays) < len(self.ends) and now - self.ends[-1] > 0.15:
            self.delays.append(round(1000 * (now - self.ends[-1])))

    def send(self, now, start, prompts):
        if self.peer is None:
            return
        audio = SILENCE
        turn = len(self.ends)
        if turn < 2 and start and now >= start:
            if turn and len(self.delays) < turn and now - self.ends[-1] > 14:
                self.delays.append(None)
            if self.offset or (len(self.delays) == turn and now - self.last_audio > 0.9):
                audio = prompts[turn][self.offset]
                self.offset += 1
                self.sent += 1
                if self.offset == len(prompts[turn]):
                    self.ends.append(now + 0.02)
                    self.offset = 0
        header = struct.pack("!BBHII", 128, 0, self.seq, self.seq * 160, self.number)
        self.udp.sendto(header + audio, self.peer)
        self.seq += 1

    def report(self):
        return dict(number=self.number, received=self.received, speech_packets=self.sent,
                    turns=len(self.ends), delays_ms=(self.delays + [None, None])[:2])


def main(count, hold):
    prompts = [samples("/samples/first.ulaw"), samples("/samples/second.ulaw")]
    selector = selectors.DefaultSelector()
    legs = {n: Leg(n, selector) for n in range(2001, 2001 + count)}
    Path("phones.csv").write_text("SEQUENTIAL\n" + "".join(
        f"{n};{leg.port}\n" for n, leg in legs.items()))
    peers = Path("/tmp/peers")
    peers.touch()
    process = subprocess.Popen([
        "sipp", LOOPBACK + ":5068", "-i", LOOPBACK, "-p", "5069", "-ci", LOOPBACK, "-t", "u1",
        "-sf", "/load/calls.xml", "-inf", "phones.csv", "-nostdin", "-m", str(count),
        "-l", str(count), "-r", "25", "-d", str(hold * 1000), "-timeout", f"{hold + 40}s", "-timeout_error",
    ], stdout=sys.stderr)
    start = None
    last = tick = time.monotonic()
    while process.poll() is None:
        now = time.monotonic()
        if now - last > 0.1:
            last = now
            for row in peers.read_text().splitlines():
                number, remote = map(int, row.split())
                if number in legs and 10000 <= remote <= 11000:
                    legs[number].peer = (LOOPBACK, remote)
            if not start and Path("connected").exists():
                start = now + 2
        for key, _ in selector.select(max(0, tick - now)):
            key.data.receive(time.monotonic())
        now = time.monotonic()
        if now >= tick:
            for leg in legs.values():
                leg.send(now, start, prompts)
            tick = max(tick + 0.02, now + 0.001)
    print(json.dumps({"sipp": process.returncode, "calls": [leg.report() for leg in legs.values()]}))
    return process.returncode


if __name__ == "__main__":
    sys.exit(main(int(sys.argv[1]), int(sys.argv[2])))
