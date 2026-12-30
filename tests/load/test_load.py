import unittest

from caller import audible, SILENCE
from report import summarize


class TestLoad(unittest.TestCase):
    def test_energy(self):
        self.assertFalse(audible(SILENCE))
        self.assertTrue(audible(bytes.fromhex("ffafa29b999ba2afff2f221b191b222f") * 10))

    def test_coverage(self):
        sip = {"sipp": 0, "calls": [dict(number=2001, received=500, turns=2, delays_ms=[900, 800])]}
        turn = {"stt_ms": 0, "llm_ms": 0, "tts_ms": 0}
        c = dict(target="2001", worker="0", answered=1, connected=2, ended=35,
                 metrics=[turn, turn], turns=2, tracks=2, status="completed",
                 queued=False, callback_requested=False, abandoned=False, last_reply=16, interrupted=0,
                 recovered=False, assigned=False, bad_epoch=False)
        samples = [dict(active=1, seconds=2, usage=["voice-worker-0 100m 102Mi", "voice-worker-1 25m 110Mi"]),
                   dict(active=1, seconds=32)]
        report = summarize(1, "synthetic", sip, [c], samples)
        self.assertTrue(report["passed"])
        self.assertTrue(report["two_clean_turns_in_30s"])
        for t in (None, 32.001):
            late = summarize(1, "synthetic", sip, [{**c, "last_reply": t}], samples)
            self.assertTrue(late["passed"])
            self.assertFalse(late["two_clean_turns_in_30s"])
        self.assertEqual(report["sampled_worker_pool_peaks"]["cpu_millicores"], 125)
        self.assertEqual(report["worker_stage_ms"]["llm_ms"]["n"], 2)
        self.assertEqual(report["reply_ms"]["median"], 850)
        self.assertEqual(report["seconds_from_full_to_last_reply_start"], 14)
        noisy = summarize(1, "synthetic", sip,
                          [{**c, "queued": True, "turns": 3, "seconds_to_ai": 2, "interrupted": 1}], samples)
        self.assertEqual(noisy["queued_answer_to_ai_seconds"]["median"], 2)
        self.assertFalse(noisy["two_clean_turns_in_30s"])
        self.assertEqual(noisy["user_reports_beyond_two"], 1)
        self.assertEqual(noisy["unconfirmed_assistant_reports"], 1)
        self.assertFalse(summarize(1, "real", sip, [c], samples)["passed"])
        for change in (dict(recovered=True), dict(ended=28), dict(tracks=1),
                       dict(bad_epoch=True), dict(metrics=[turn]), dict(assigned=True)):
            self.assertFalse(summarize(1, "synthetic", sip, [{**c, **change}], samples)["passed"])
        sip["calls"][0]["delays_ms"] = [None, 1000]
        self.assertFalse(summarize(1, "synthetic", sip, [c], samples)["passed"])


if __name__ == "__main__":
    unittest.main()
