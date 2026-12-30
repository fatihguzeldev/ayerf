import fcntl
import hashlib
import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import urlopen

HERE = Path(__file__).resolve().parent
STATE = HERE.parents[1] / ".ayerf"
RUN = STATE / "inference"
MODELS = json.loads((HERE / "models.json").read_text())
PORTS = {"stt": 8101, "llm": 8102, "tts": 8103}


def verified(path, sha):
    if not path.is_file():
        return False
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == sha


def install(name):
    model = MODELS[name]
    for file, sha in model["files"].items():
        # mlx-whisper expects the checkpoint to be named weights.safetensors.
        local = (
            "weights.safetensors"
            if name == "stt" and file == "model.safetensors"
            else file
        )
        path = STATE / "models" / name / local
        if verified(path, sha):
            continue
        print(f"installing {model['repo']} / {file}", flush=True)
        path.parent.mkdir(exist_ok=True, parents=True)
        temp = path.with_suffix(path.suffix + ".part")
        url = (
            f"https://huggingface.co/{model['repo']}/resolve/{model['revision']}/{file}"
        )
        subprocess.run(
            [
                "curl",
                "--proto",
                "=https",
                "--retry",
                "4",
                "--connect-timeout",
                "15",
                "-fsSL",
                "-o",
                str(temp),
                url,
            ],
            check=True,
        )
        if not verified(temp, sha):
            temp.unlink()
            raise SystemExit(f"SHA-256 mismatch for {name}/{file}")
        temp.replace(path)


def owned(name):
    path = RUN / f"{name}.pid"
    if not path.exists():
        return None
    pid, version = path.read_text().strip().split()
    command = subprocess.run(
        ["ps", "-ww", "-p", pid, "-o", "command="],
        text=True,
        capture_output=True,
        check=False,
    ).stdout.strip()
    if command.endswith(f" {HERE}/serve.py {name}"):
        return int(pid), version
    return None


def stop(name):
    process = owned(name)
    if process:
        os.kill(process[0], signal.SIGTERM)
        for _ in range(100):
            if not owned(name):
                break
            time.sleep(0.1)
        else:
            raise SystemExit(f"{name} is still running")
    (RUN / f"{name}.pid").unlink(missing_ok=True)


def start(name, version):
    process = owned(name)
    if process:
        if process[1] == version:
            return
        stop(name)
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", PORTS[name]))
        except OSError:
            raise SystemExit(f"{name} port {PORTS[name]} is already occupied")
    env = {
        k: os.environ[k]
        for k in (
            "HOME",
            "PATH",
            "TMPDIR",
            "SVC_VOICE_AGENT_KEY",
            "LLM_BATCH_SIZE",
            "LLM_PREFIX_CACHE",
        )
        if k in os.environ
    }
    env.update(
        HF_HUB_OFFLINE="1", TOKENIZERS_PARALLELISM="false", PYTHONDONTWRITEBYTECODE="1"
    )
    with (RUN / f"{name}.log").open("ab") as log:
        server = subprocess.Popen(
            [sys.executable, "-u", HERE / "serve.py", name],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            start_new_session=True,
            env=env,
        )
    (RUN / f"{name}.pid").write_text(f"{server.pid} {version}\n")


def wait(name):
    for _ in range(240):
        if not owned(name):
            break
        try:
            with urlopen(f"http://127.0.0.1:{PORTS[name]}/readyz", timeout=2) as res:
                info = json.load(res)
                if info["service"] == name:
                    print(f"{name}: {info['model']} on {info['device']}", flush=True)
                    return
        except OSError:
            pass
        time.sleep(0.5)
    raise SystemExit(f"{name} failed readiness, see {RUN / (name + '.log')}")


def main():
    os.umask(0o077)
    RUN.mkdir(parents=True, exist_ok=True)
    with (RUN / "lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if sys.argv[1] == "down":
            for name in PORTS:
                stop(name)
            return
        version = hashlib.sha256(os.environ["SVC_VOICE_AGENT_KEY"].encode())
        for file in ["models.json", "uv.lock", "services.py", "serve.py", "models.py"]:
            version.update((HERE / file).read_bytes())
        for name in PORTS:
            install(name)
            tag = version.hexdigest()
            if name == "llm":
                tag += os.getenv("LLM_BATCH_SIZE", "10") + os.getenv(
                    "LLM_PREFIX_CACHE", "1"
                )
            start(name, tag)
        for name in PORTS:
            wait(name)


if __name__ == "__main__":
    main()
