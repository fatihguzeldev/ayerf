# decisions

**the brief.** i couldn’t access the three reference repos. i wrote the installer, dashboard and voice service here. i used React and Vite for the panel, Fastify for the API and Pipecat for speech.

**one deployment.** i replaced Compose with Helm on K3s so i could run multiple backends and test worker scaling. Docker builds the images. Lima runs Rocky Linux 9 and Ansible installs K3s. when the VM stops, the panel goes offline too.

**the phone.** Asterisk runs in a pod on the VM network. this keeps RTP off a second layer of NAT. the private CA covers the VM address. on Asterisk 22.12 i check `ari show apps`. the brief’s `stasis show apps` command is unavailable here.

**ownership.** i moved ARI out of the web app. two backend replicas can receive the same command. one Go process serializes events per call and owns the ARI connection. PostgreSQL keeps assignments and queue order. gRPC carries commands and worker availability. audio stays on WebSocket.

**the GPU.** i run [Whisper](https://huggingface.co/mlx-community/whisper-large-v3-turbo-8bit), [Qwen](https://huggingface.co/mlx-community/Qwen3-4B-Instruct-2507-4bit) and [Tiny Voca](https://huggingface.co/oddadmix/tiny-voca-turkish) on macOS. the pods share one GPU through three private service addresses. more pods don’t add inference capacity.

**retries.** i save each tool request before sending it. if a company API times out after a write, the agent reports an unknown result. retrying could place the order twice.

**limits.** losing Asterisk or the VM drops its calls. the local setup trusts the cluster network. TLS and SRTP cover the phone legs. i keep recordings until the local data is removed. the hold loop uses speech unless you supply `.ayerf/hold.ulaw`, a 1–60 second mono 8 kHz μ-law track you can use.

**company APIs.** i allow a list of origins so the agent can only reach approved services. set `TOOL_ORIGINS` before `make up`. to try the local example, add a GET tool in **Araçlar** called `lookup_shipment`. use `http://backend:3000/demo/shipments/{id}`, read `status` and grant access to Deniz. call 102 with tracking number 12345.
