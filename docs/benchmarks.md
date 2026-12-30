# what i measured

i ran SIPp and Asterisk on one M4 Pro Mac with 24 GB of memory. the Rocky Linux VM had 6 CPUs and 7 GiB. each caller asked when the garage closes on Saturday and whether it opens on Sunday. i measured from the last audible caller packet to the first audible reply, in 20 ms PCMU frames.

## final checks

**10 calls with local AI.** the default pool grew from two workers to four. six callers got a slot immediately. the other four waited up to 3.1 s. everyone stayed connected together for 56 s. all 20 answers were right. the last one finished 24.8 s after everyone connected. reply time was 4.60 s at the median and 7.18 s at worst. the four workers took 3, 3, 3 and 1 calls. together they peaked at 492 millicores and 432 MiB.

**100 synthetic calls.** SIPp placed real calls with fixed answers in place of the models. 90 callers queued. the longest wait was 38.3 s. all 100 were connected 43.9 s after launch and stayed together for 59.3 s. reply time was 763 ms at the median and 1218 ms at worst.

in both tests i checked two separate audio tracks and two complete turns per caller. nobody hung up in the queue or asked for a callback. i found no duplicate assignments, open reservations or leftover channels.

## local AI with five slots per worker

Whisper, Qwen and Tiny Voca ran on the Mac. i used two workers and the same two questions in each run. all stages held the same callers together for at least 59 s. i measured worker CPU in millicores and memory in MiB. both are sampled peaks across the pool.

| calls | replies | median / worst, ms | CPU / memory |
| ---: | ---: | ---: | ---: |
| 1 | 2 | 1939 / 2009 | 140 / 154 |
| 2 | 4 | 2244 / 2268 | 76 / 187 |
| 5 | 10 | 3686 / 3876 | 143 / 241 |
| 10, cache off | 20 | 12727 / 13033 | 240 / 342 |
| 10, cache on | 20 | 3587 / 6285 | 202 / 412 |

i restarted the models and warmed them with one call before each 10-call run. reusing Qwen’s system prompt and tool definitions cut median model time from 6844 to 1008 ms. each call still had its own history. Whisper’s median queue wait fell from 4100 to 970 ms on the shared GPU.

both runs got all 20 questions and answers right. the last reply finished about 40.6 s after everyone connected without the cache and 24.9 s with it. only the second run met my 30 s goal. i’d use this Mac for a demo. pauses of several seconds are too long for regular service.

<details>
<summary>both turns per caller, in ms</summary>

| caller | cache off | cache on |
| ---: | ---: | ---: |
| 1 | 12791 / 8410 | 2704 / 1304 |
| 2 | 12893 / 11714 | 3510 / 1330 |
| 3 | 12925 / 12565 | 4427 / 1545 |
| 4 | 13002 / 12662 | 5045 / 1503 |
| 5 | 12906 / 12605 | 6106 / 2265 |
| 6 | 12996 / 12536 | 5582 / 1820 |
| 7 | 13033 / 12613 | 6227 / 2785 |
| 8 | 12966 / 12586 | 6266 / 3465 |
| 9 | 12985 / 12605 | 6262 / 3682 |
| 10 | 12974 / 12594 | 6285 / 3664 |

</details>

## earlier synthetic runs

i kept SIP, RTP, recording and the worker pipeline. each row shows peak calls and the minimum over the next 30 s. full is the time from launch until everyone connected.

| calls | workers | queued | full / overlap, s | median / worst, ms | CPU / memory |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 / 1 | 2 | 0 | 1.72 / 41.89 | 530 / 541 | 261 / 167 |
| 10 / 10 | 2 | 0 | 1.73 / 47.56 | 528 / 570 | 265 / 246 |
| 25 / 25 | 2 → 5 | 15 | 11.35 / 47.23 | 542 / 573 | 665 / 773 |
| 25 / 25 | 5 fixed | 0 | 3.31 / 40.98 | 548 / 585 | 505 / 622 |
| 50 / 50 | 5 → 10 | 25 | 13.16 / 59.44 | 534 / 639 | 951 / 1670 |
| 100 / 100 | 10 → 20 | 50 | 29.38 / 73.38 | 746 / 836 | 1942 / 3585 |

i got 200 answers at 100 calls, but also 48 extra speech fragments. i raised the silence threshold from 480 to 576 ms. at 10 calls the extra fragments disappeared. at 100 i still saw 52. i could reproduce a split by delaying one packet for 100 ms. the worker now waits for a full silence interval before filling gaps.

on the final run the pool grew from 2 to 20 workers with five calls each. i got 200 answers and no extra fragments. the last answer finished about 11 s after everyone connected. the pool peaked at 2452 millicores and 2862 MiB.

## live Linphone checks

i installed on a fresh VM with cached downloads. the first attempt hit a K3s startup race. i fixed the wait and ran setup again. the next run kept the same keys, workspace and 11 calls.

i checked inbound, outbound and transfer on TLS and SRTP. an untrusted CA and clear RTP both failed. two backend pods received the same dial request and the phone rang once.

i interrupted ARI and the worker stayed put. when i stopped the media router, the same call moved to another worker in about three seconds. on scale-down the retiring worker kept its caller until hangup. the other phone still received speech.

Qwen once interpreted Thursday as Tuesday. i now resolve a plain weekday locally. on the rerun i stopped the worker just after the booking. another worker took over in 3.71 s, repeated the confirmation and answered the next question. the calendar had one entry.

callback 493 kept its place across a restart. it rang before 494 and got a busy signal. 494 then connected. the caller who left the queue got no callback. callback 496 went through.

## repeat

use an idle installation. these tests temporarily enable a loopback SIP port on the VM. Linphone tests use TLS and SRTP.

```sh
tests/load/run 25 synthetic fixed
tests/load/run 1,10,25,50,100 synthetic auto
tests/load/run 10 real auto
tests/load/run 100 synthetic auto
tests/load/recordings .ayerf/load/*-real-10-auto
```

to repeat the cache comparison, run `LLM_PREFIX_CACHE=0 make up` before the baseline and `make up` before the second run. use `tests/load/run 1,10 real auto --worker-capacity 5` each time. results stay in `.ayerf/load/`.

[100 active calls](load.png) · [Grafana during scale-up](capacity.png)
