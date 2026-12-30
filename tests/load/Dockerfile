FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends sip-tester python3 \
    && rm -rf /var/lib/apt/lists/*
COPY tests/load/calls.xml tests/load/caller.py /load/
USER 10001:10001
WORKDIR /tmp
ENTRYPOINT ["python3","-u","/load/caller.py"]
