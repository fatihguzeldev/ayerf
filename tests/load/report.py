"""Join the caller measurements to the exact set of calls admitted during this run."""
from collections import Counter, defaultdict
from statistics import median


def resources(history):
    peaks = {}
    for sample in history:
        total = Counter()
        for line in sample.get("usage") or []:
            columns = line.split()
            if len(columns) != 3 or not columns[0].startswith("voice-worker-"):
                continue
            _, cpu, memory = columns
            if cpu.endswith("m") and memory.endswith("Mi"):
                total.update(cpu_millicores=int(cpu[:-1]), memory_mib=int(memory[:-2]), workers=1)
        for key, value in total.items():
            peaks[key] = max(peaks.get(key, 0), value)
    return peaks or None


def summarize(count, mode, sip, calls, history):
    expected = {str(i) for i in range(2001, 2001 + count)}
    clients = {str(c["number"]): c for c in sip["calls"]}
    delays = [value for client in clients.values() for value in client["delays_ms"] if value is not None]
    coverage = Counter()
    overlap = []
    distribution = Counter()
    stages = defaultdict(list)
    errors = []
    if sip["sipp"] or set(clients) != expected or len(clients) != count:
        errors.append("incomplete SIP session set")
    if len(calls) != count or {c["target"] for c in calls} != expected:
        errors.append("unexpected call set")
    for call in calls:
        number = call["target"]
        data = clients.get(number, {})
        distribution[call["worker"]] += 1
        for key in ("answered", "connected", "queued", "callback_requested", "abandoned"):
            coverage[key] += int(bool(call[key]))
        if call["connected"] and call["ended"]:
            overlap.append((call["connected"], 1))
            overlap.append((call["ended"], -1))
        measured = [
            turn for turn in call["metrics"]
            if all(stage + "_ms" in turn for stage in ("stt", "llm", "tts"))
        ]
        for turn in measured:
            for key, value in turn.items():
                if key.endswith("_ms"):
                    stages[key].append(value)
        if len(measured) >= 2 and call["turns"] >= 2:
            coverage["two_turns"] += 1
            if call["turns"] == len(measured) == 2 and not call["interrupted"]:
                coverage["two_clean_turns"] += 1
        else:
            errors.append(f"{number} missing confirmed turns")
        if mode == "real" and not all(
                all(stage + "_inference_ms" in turn for stage in ("stt", "llm", "tts"))
                for turn in measured):
            errors.append(f"{number} missing inference timings")
        if mode == "synthetic" and any(turn.get("stt_ms") != 0 for turn in measured):
            errors.append(f"{number} unexpected real inference")
        if call["tracks"] == 2:
            coverage["recorded"] += 1
        else:
            errors.append(f"{number} recording incomplete")
        if call["status"] != "completed" or call["assigned"] or call["bad_epoch"]:
            errors.append(f"{number} teardown or assignment failure")
        if (not data.get("received") or data.get("turns") != 2
                or any(value is None for value in data.get("delays_ms", []))):
            errors.append(f"{number} missing RTP response")
    peak = live = 0
    for _, delta in sorted(overlap):
        live += delta
        peak = max(peak, live)
    # Recovery spans do not count as uninterrupted service.
    common = 0
    if len(overlap) == count * 2 and not any(c["recovered"] for c in calls):
        common = max(0, min(c["ended"] for c in calls) - max(c["connected"] for c in calls))
    if common < 30:
        errors.append("less than 30 seconds of uninterrupted overlap")
    observed = [entry["active"] for entry in history]
    queued = [c["seconds_to_ai"] for c in calls if c["queued"] and c["seconds_to_ai"] is not None]
    last_reply = None
    if len(calls) == count and all(c["connected"] and c["last_reply"] for c in calls):
        last_reply = max(c["last_reply"] for c in calls) - max(c["connected"] for c in calls)
    full = next((i for i, n in enumerate(observed) if n == count), None)
    floor = min((e["active"] for e in history[full:]
                 if e["seconds"] <= history[full]["seconds"] + 30), default=0) if full is not None else 0
    return {
        "mode": mode, "requested": count, "passed": not errors, "errors": errors,
        "counts": dict(coverage), "peak": peak, "sampled_minimum_30s": floor,
        "uninterrupted_seconds": round(common, 2), "assigned_per_worker": dict(distribution),
        "seconds_to_full": history[full]["seconds"] if full is not None else None,
        "sampled_worker_pool_peaks": resources(history),
        "queued_answer_to_ai_seconds": {"median": median(queued) if queued else None, "max": max(queued, default=None)},
        "user_reports_beyond_two": sum(max(0, c["turns"] - 2) for c in calls),
        "unconfirmed_assistant_reports": sum(c["interrupted"] for c in calls),
        "seconds_from_full_to_last_reply_start": round(last_reply, 3) if last_reply is not None else None,
        "two_clean_turns_in_30s": (not errors and coverage["two_clean_turns"] == count
                                   and last_reply is not None and 0 <= last_reply <= 30),
        "worker_stage_ms": {key: {"n": len(values), "median": median(values), "max": max(values)}
                            for key, values in stages.items()},
        "reply_ms": {"samples": delays, "missing": max(0, 2 * count - len(delays)),
                     "median": median(delays) if delays else None,
                     "max": max(delays, default=None)},
    }
