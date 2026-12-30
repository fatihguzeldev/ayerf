"""Use file-backed Linphone endpoints unless the caller explicitly selects the microphone."""
import argparse
import ipaddress
import re
import select
import subprocess
import tempfile
import wave
from pathlib import Path
from time import monotonic, sleep

SOURCE = Path(__file__).resolve()
STATE = SOURCE.parents[2] / ".ayerf"
APP = Path("/Applications/Linphone.app/Contents")


def read_setting(filename, key):
    for line in (STATE / filename).read_text().splitlines():
        if line.startswith(key + "="):
            return line.split("=", 1)[1].strip().strip("'").strip('"')
    raise ValueError(f"missing {key} in {filename}")


def compile_helper():
    source = SOURCE.with_suffix(".c")
    frameworks = APP / "Frameworks"
    binary = STATE / "linphone-test"
    if not frameworks.is_dir():
        raise FileNotFoundError("install Linphone in /Applications")
    if not binary.exists() or binary.stat().st_mtime < max(source.stat().st_mtime, frameworks.stat().st_mtime):
        with tempfile.TemporaryDirectory(dir=STATE) as work:
            target = Path(work) / "client"
            subprocess.run(["clang", "-Wall", "-F", frameworks, "-framework", "linphone", "-framework",
                            "bctoolbox", f"-Wl,-rpath,{frameworks}", source, "-o", target], check=True)
            target.replace(binary)
    return binary


class Phone:
    def __init__(self, number="1001", record=None, on_event=None, ca=None, verify_rtp_refusal=False, microphone=False):
        self.number = str(number)
        if self.number not in ("1001", "1002"):
            raise ValueError("use 1001 or 1002")
        if microphone and (record or verify_rtp_refusal):
            raise ValueError("microphone mode requires a standard secure phone")
        self.microphone = microphone
        self.record = Path(record).resolve() if record else None
        self.ca = Path(ca or STATE / "tls/ca.pem").resolve()
        self.verify_rtp_refusal = verify_rtp_refusal
        self.on_event = on_event
        self.events = []
        self.proc = None
        self.remote = None

    def __enter__(self):
        return self.register()

    def __exit__(self, *_):
        self.close()

    def register(self, timeout=15):
        if self.proc:
            return self
        host = str(ipaddress.IPv4Address(read_setting("network.env", "VM_IP")))
        password = read_setting("secrets.env", "SIP_" + self.number)
        if not self.ca.is_file():
            raise FileNotFoundError(self.ca)
        if self.record:
            self.record.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if self.record.exists():
                raise FileExistsError(self.record)
        binary = compile_helper()
        self.home = tempfile.TemporaryDirectory(dir=STATE)
        self.proc = subprocess.Popen(
            [binary, self.number, host, self.ca, self.record or "", self.home.name + "/", APP / "Resources",
             *(["verify-rtp-refusal"] if self.verify_rtp_refusal else []),
             *(["microphone"] if self.microphone else [])],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0, umask=0o077)
        try:
            self.proc.stdin.write((password + "\n").encode())
            self._wait("registered", timeout)
            return self
        except BaseException:
            self.close()
            raise

    def _request(self, command):
        if not self.proc or self.proc.poll() is not None:
            raise RuntimeError("Linphone is not running")
        if "\n" in command or "\r" in command or len(command.encode()) >= 4095:
            raise ValueError("invalid command")
        self.proc.stdin.write((command + "\n").encode())
        while select.select([self.proc.stdout], [], [], 6)[0]:
            line = self.proc.stdout.readline().decode().strip()
            if not line:
                raise RuntimeError(f"Linphone exited ({self.proc.poll()})")
            if line.startswith("reply "):
                rc, registered, state, secure = map(int, line.split()[1:])
                if rc:
                    raise RuntimeError(f"{command.split()[0]} rejected (call state {state})")
                return {"registered": bool(registered), "state": state, "incoming": state == 1,
                            "connected": state == 8 and bool(secure), "idle": state == 0, "srtp": bool(secure)}
            if line.startswith("remote "):
                self.remote = line.split()[1]
            if line.startswith(("call ", "registration ", "media ", "error ")):
                self.events.append((monotonic(), line))
                if self.on_event:
                    self.on_event(line)
            if line.startswith(("error ", "registration LinphoneRegistrationFailed")):
                raise RuntimeError(line)
        raise TimeoutError("no response from Linphone")

    def status(self):
        return self._request("status")

    @property
    def connected(self):
        return self.status()["connected"]

    def _wait(self, field, timeout):
        deadline = monotonic() + timeout
        while monotonic() < deadline:
            current = self.status()
            if current[field]:
                return
            if field == "connected" and current["idle"]:
                raise RuntimeError(f"call ended before media started: {self.events[-3:]}")
            sleep(.04)
        raise TimeoutError(f"waiting for {field}: {self.events[-3:]}")

    def dial(self, target, timeout=35):
        if not re.fullmatch(r"[0-9]{1,15}", str(target)):
            raise ValueError("numeric extension required")
        self._request(f"dial {target}")
        if timeout:
            self.wait_connected(timeout)

    def wait_connected(self, timeout=35):
        self._wait("connected", timeout)

    def wait_incoming(self, timeout=35):
        self._wait("incoming", timeout)

    def accept(self, timeout=10):
        self._request("accept")
        self.wait_connected(timeout)

    def reject(self, busy=False):
        self._request("busy" if busy else "reject")

    def wait_idle(self, timeout=5):
        self._wait("idle", timeout)

    def hangup(self):
        self._request("hangup")
        self._wait("idle", 5)

    def dtmf(self, digit="1"):
        if str(digit) not in list("0123456789*#"):
            raise ValueError("one DTMF digit required")
        self._request(f"dtmf {digit}")

    def play(self, path, wait=True):
        path = Path(path).resolve()
        with wave.open(str(path), "rb") as source:
            if (source.getnchannels(), source.getframerate(), source.getsampwidth()) != (1, 8000, 2):
                raise ValueError("use 8 kHz 16-bit mono PCM WAV")
            duration = source.getnframes() / 8000
        self._request(f"play {path}")
        if wait:
            sleep(duration + .08)
        return duration

    def close(self):
        if self.proc:
            try:
                self.proc.communicate(b"quit\n", timeout=6)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.communicate()
            finally:
                self.proc = None
                self.home.cleanup()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--number", default="1001")
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--dial")
    action.add_argument("--answer", action="store_true")
    action.add_argument("--reject", action="store_true")
    parser.add_argument("--record", type=Path)
    parser.add_argument("--play", type=Path, action="append", default=[])
    parser.add_argument("--seconds", type=float, default=3)
    args = parser.parse_args()
    with Phone(args.number, args.record, on_event=lambda event: print(event, flush=True)) as phone:
        if args.dial:
            phone.dial(args.dial)
        if args.answer or args.reject:
            phone.wait_incoming()
            if args.reject:
                phone.reject()
            else:
                phone.accept()
        for wav in args.play:
            phone.play(wav)
        sleep(args.seconds)
        phone.hangup()
