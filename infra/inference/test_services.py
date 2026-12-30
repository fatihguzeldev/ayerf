import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from models import TinyVoca
from serve import valid
from services import verified


class ModelsTest(unittest.TestCase):
    def test_digest(self):
        with TemporaryDirectory() as folder:
            target = Path(folder) / "a"
            sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
            self.assertFalse(verified(target, sha))
            target.write_bytes(b"abc")
            self.assertTrue(verified(target, sha))
            target.write_bytes(b"abd")
            self.assertFalse(verified(target, sha))

    def test_audio_and_chat_limits(self):
        self.assertTrue(valid("tts", TinyVoca.sample))
        self.assertFalse(valid("tts", dict(TinyVoca.sample, language="en")))
        self.assertFalse(valid("stt", b""))
        self.assertFalse(valid("stt", bytes(25 * 8000 + 1)))
        self.assertFalse(valid("llm", {"messages": []}))
        self.assertFalse(valid("llm", {"messages": [{"role": "anon", "content": "x"}]}))
