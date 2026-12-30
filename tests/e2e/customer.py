"""Shared checks for Linphone calls against the local dashboard."""
import json
import wave
from array import array
from io import BytesIO
from pathlib import Path
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from linphone import read_setting


def wait_for(label, check, timeout=30):
    deadline = monotonic() + timeout
    while monotonic() < deadline:
        result = check()
        if result:
            return result
        sleep(.25)
    raise TimeoutError(label)


def request(url, body=None, token=None, binary=False):
    headers = {}
    if token:
        headers["Authorization"] = "Bearer " + token
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    try:
        with urlopen(Request(url, data=body, headers=headers), timeout=45) as response:
            return response.read() if binary else json.load(response)
    except HTTPError as error:
        raise RuntimeError(f"HTTP {error.code} on {url}") from None


class Dashboard:
    def __init__(self):
        base = "http://127.0.0.1:3001"
        auth = base + "/auth"
        self.url = base + "/api"
        self.token = request(auth + "/token?grant_type=password", {
            "email": "admin@ayerf.test", "password": read_setting("secrets.env", "DEMO_PASSWORD"),
        })["access_token"]

    def get(self, path, binary=False):
        return request(self.url + path, token=self.token, binary=binary)

    def post(self, path, payload):
        return request(self.url + path, body=payload, token=self.token)

    def incoming(self, phone, number="101"):
        before = {c["id"] for c in self.get("/calls")}
        phone.dial(number)
        return wait_for("inbound call registration", lambda: next((
            c["id"] for c in self.get("/calls")
            if c["id"] not in before and c["number"] == str(number) and c["target"] == phone.number
            and c["direction"] == "inbound"), None))

    def turns(self, call_id, role="assistant", count=1, timeout=40):
        def check():
            call = self.get("/calls/" + call_id)
            turns = [t for t in call["transcript"] if t["confirmed"] and t["role"] == role]
            if len(turns) >= count:
                return turns
            if call["endedAt"]:
                raise RuntimeError(f"{call_id} ended with {call['status']} before {role} turn {count}")
        return wait_for(f"{call_id}: waiting for {role} turn {count}", check, timeout)


def decode_ulaw(byte):
    value = byte ^ 255
    amplitude = (((value & 15) << 3) + 132) << ((value >> 4) & 7)
    return (132 - amplitude) if value & 128 else (amplitude - 132)


def speech(path, text):
    data = request("http://127.0.0.1:8103/speak", {
        "voice": "tr_male", "language": "tr-TR", "text": text,
    }, token=read_setting("secrets.env", "SVC_VOICE_AGENT_KEY"), binary=True)
    if len(data) < 800:
        raise RuntimeError("TTS returned less than 100 ms of audio")
    with wave.open(str(path), "wb") as output:
        output.setparams((1, 2, 8000, 0, "NONE", "PCM"))
        output.writeframes(array("h", (decode_ulaw(b) for b in data)).tobytes())
    return Path(path)


def speech_windows(wav):
    """Indices of 100 ms windows containing speech in a mono PCM recording."""
    with wave.open(BytesIO(wav), "rb") as audio:
        if audio.getsampwidth() != 2 or audio.getnchannels() != 1:
            raise ValueError("invalid recording format")
        samples = array("h", audio.readframes(audio.getnframes()))
        width = audio.getframerate() // 10
    return {i // width for i in range(0, len(samples), width)
            if sum(abs(v) > 250 for v in samples[i:i + width]) > width // 12}
