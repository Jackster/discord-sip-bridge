# SIP UA — RFC review & hardening

Scope reviewed: `src/sip/sip-ua.ts`, `src/sip/parser.ts`, `src/sip/sdp.ts`,
`src/sip/digest.ts` against RFC 3261 (transactions §17, dialogs §12,
§8/§9 UAS behaviour), RFC 7616 (Digest, successor of RFC 2617 §22/§25),
RFC 3264 SDP offer/answer, RFC 3550 RTP, RFC 5626 CRLF keepalives, and
RFC 4733 DTMF. Public API unchanged (one additive option,
`keepAliveIntervalSeconds`).

Evidence: `test/sip-review.test.ts` (23 tests, fake UDP/TCP/TLS providers)
plus the pre-existing `test/sip.test.ts` + `test/sip-loopback.test.ts`
(18 tests, still green; 41/41 total).

## Findings by area

| Area | Finding (before) | Disposition |
|---|---|---|
| RFC 5626 stream framing | No bound on `streamBuffer`; a peer sending >64 KiB with no header terminator grew memory without limit. Leading CRLFs at a frame boundary corrupted the next frame's first line; empty frames could reach `handleRawMessage`. | **Fixed + tested.** Buffer capped at 64 KiB in `processStreamBuffer`: on overflow while waiting for a complete frame, warn-log (`stream buffer overflow … destroying stream socket`) and destroy the socket (existing reconnect/backoff then applies). Leading CRLF/LF stripped at boundaries, partial CRLFs (`\r`, `\r\n\r`) wait for more bytes, double-CRLF (keepalive response) is consumed and answered with a single `\r\n` once; empty frames never reach `handleRawMessage`. Tests: oversized TCP garbage, double-CRLF reply (+ OPTIONS afterwards proves survival), parser leading-CRLF. |
| RFC 5626 CRLF ping | No periodic keepalive on TCP/TLS; OPTIONS keepalive hardcoded at 60 s. | **Fixed + tested.** New `keepAliveIntervalSeconds` option (default 30 when undefined; ≤0 disables the ping). Timer starts on (secure)connect, cleared on close/stop, `unref`ed. OPTIONS interval is now `max(5000, keepAliveIntervalSeconds*1000)` (60 s fallback when disabled). Tests: ping observed with option = 1 within ~2 s. |
| Stream close / re-registration | On TCP close, `registered` stayed `true`, so the reconnect path (`if desired && !registered`) never re-REGISTERed; refresh/OPTIONS timers also survived a dead transport. | **Fixed + tested.** Close handler clears keepalive timer, sets `registered=false`, clears refresh/OPTIONS timers. Oversized-stream test asserts close → reconnect → second `registered`. |
| RFC 3261 §17/§9 INVITE retransmission | `ringing` duplicate INVITE → 180 retransmit and `active` → 200 retransmit already worked, but during `accepting` (RTP bind in flight) a duplicate INVITE got **no response at all**. | **Fixed + tested (ringing/active).** `accepting` now retransmits the cached 180 like `ringing`. Tests assert exactly-one `incoming-call` and second-180 while ringing; 200 retransmit, no 486, no new event while active. |
| RFC 3261 §9.2/§12 CANCEL | CANCEL while `ringing` was correct (200 to CANCEL, 487 to INVITE, `call-ended('cancelled')`). But CANCEL during `accepting` returned 200 to CANCEL with **no 487** and no teardown, and CANCEL after ACK returned **200** while silently not tearing down (wrong code, §9.2: no pending INVITE transaction ⇒ 481). | **Fixed + tested.** `ringing`/`accepting` ⇒ 200 + 487 + cleanup (`acceptCall` already re-checks state after binding and aborts). Confirmed dialogs (`accepted`/`active`) ⇒ 481 to CANCEL, call untouched. Test asserts 481 and that the session remains active with no `call-ended`. |
| RFC 3261 §12 BYE / unknown dialog | BYE handling was already sound: 200 + cached response for duplicate BYE (`lastBye`), 481 with no dialog. ACK for unknown dialog silently ignored (correct: ACK is never responded to). | **Verified + tested.** Duplicate BYE after end gets a resent response, no second `call-ended`; BYE with no dialog → 481; unknown ACK → no crash/events. |
| RFC 3261 §17 client transactions | No UDP retransmission of REGISTER/BYE/OPTIONS (single send, 8 s/5 s timeout). Provisional responses (<200) ignored, final responses matched by `Call-ID:CSeq#:method`, unmatched finals logged and dropped. 200 OK to INVITE retransmitted 5×/500 ms until ACK, then stopped. | **Acceptable deviation / known limitation.** Retransmit-on-duplicate-INVITE covers the peer-driven cases that matter for a UAS; REGISTER loss is covered by timeout → backoff retry. Not adding full Timer-A/E client retransmission (would change timing semantics the loopback tests rely on). |
| RFC 3261 §12 dialog gaps | (a) Same Call-ID, higher CSeq ⇒ 486 even for a re-INVITE. (b) ACK matching does not check To-tag/CSeq/Route. (c) INVITE retransmitted **after** the dialog ended (BYE/487/603) is treated as a brand-new call (no transaction-layer response cache; only `lastBye` is cached). (d) Busy (486) responses mint a fresh random To-tag per retransmission. | **Known limitations** (documented, not fixed): this UA supports exactly one inbound dialog and no re-INVITE/early-dialog forking (out of scope by design). (c)/(d) are cosmetic-to-mild interop warts: a strict peer could see an unexpected new 180 or a differently-tagged 486 for the same transaction. Fixing (c) properly needs a small terminal-transaction cache; left as residual risk. |
| RFC 7616 Digest (`nc`, stale) | `nc` was hardcoded `00000001` for every authority request, and `authCache` was stored but never used for counting. `stale` was not parsed at all, so a 401 `stale=true` failed registration. | **Fixed + tested.** Per-nonce counter map: increments on every authorization reusing the same nonce (e.g. REGISTER refresh), fresh nonce starts at `00000001`. `parseDigestChallenge` now surfaces `stale`. `performRegister` retries **exactly once** on a stale challenge with the new nonce. Renewal test asserts `nc=00000001 → 00000002` across refresh cycles; stale test asserts nonces `nonce-old → nonce-new` and nc reset. Note: `cnonce` is regenerated per request (permitted), and the counter map keeps one entry per distinct nonce (negligible growth). Preemptive auth is still not used — every REGISTER begins unauthenticated and answers the 401/407 challenge (accepted deviation; `authCache` retained). |
| RFC 7616 failure classification | Register-failure error carried the numeric status but no reason phrase (`REGISTER failed with status 403`). | **Fixed + tested.** Now `SIP registration failed: 403 Forbidden` (status + wire reason, falling back to the local reason table). Timeout errors (`SIP REGISTER timed out after 8000ms`) and transport/DNS errors propagate unchanged and remain distinct. Wrong-password test asserts `403`+`Forbidden` in the `register-failed` message and ≤4 wire REGISTERs in 3 s (unauth+auth = 2, then 5 s-doubling backoff — no hammer loop). |
| RFC 3261 parser / Content-Length | `parseSipMessage` ignored Content-Length for body truncation, so `CL: 5` with body `helloEXTRA` yielded the full body. | **Fixed + tested.** Body truncated to CL **octets** (byte-accurate for UTF-8). Parser also strips leading CRLFs. Stream framing already used CL; the TCP fragmentation test (401 split mid-header/mid-body, 30 ms gaps) was already passing and still does. |
| RFC 3264 SDP answer port | SDP `m=` always advertised the bound RTP port; no way to advertise a NAT-mapped port. | **Fixed + tested.** If `publicAddress` is `host:port`, that port is advertised in the SDP answer; binding and `session().localRtpPort`/`rtpBoundPort()` still report the bound port (test asserts 54321 advertised vs bound ≠ 54321). Contact host/port precedence (`learnedPublic` → `publicAddress` → bound) unchanged — note the consequence that Contact port may be the learned port while SDP uses the configured port (see residual risks). |
| RFC 3264 private SDP address | Private/loopback SDP `c=` addresses were used silently; with NAT they are unreachable until symmetric learning kicks in. | **Fixed + tested.** `acceptCall` warn-logs when the SDP connection address is in 10/8, 172.16/12, 192.168/16, 127/8 (plus `::1`, ULA, link-local) stating symmetric RTP learning will be used to reach the peer. Dynamic-PT test asserts the warning. Log-only; first valid RTP packet then pins `learnedRemote`. |
| RFC 3264 codec negotiation | Dynamic payload types already honoured (`selectCodec` uses offered PTs). SDP validation happens only inside `accept()` — `incoming-call` fires first, and a 488-at-accept emits **no** `call-ended` (same for local `reject()`), whereas remote BYE/CANCEL do emit `call-ended`. | **Acceptable deviation (API semantics), + tested.** Tests assert the actual semantics: G729-only offer ⇒ `incoming-call` once, `accept()` ⇒ 488, no session, no `call-ended`. Direction (`sendonly` offers answered `sendrecv`), non-8000 G.711 clocks, multi-m-line beyond audio, `RTP/SAVP` (SRTP) offers, and IPv6 `c=` (answer always emits `IN IP4`) are known limitations. |
| RFC 3550 RTP | Sequence/timestamp handling already masked to 16/32 bits. | **Verified + tested.** Rollover test drives internals to `seq=65534`, `timestamp=0xFFFFFFF0`, asserts wire seq `65534,65535,0` and timestamp wrap modulo 2³². First-packet symmetric learning, unexpected-source drops, garbage-to-RTP-port resilience all tested. RTCP is counted only (no SR/RR parsing) — known limitation. |
| RFC 4733 DTMF | Outbound/inbound telephone-event already worked with static PT 101 in loopback. | **Verified + tested with dynamic PT.** PCMA pt=111 / telephone-event pt=96 ⇒ audio PT 111, DTMF PT 96 (codes asserted). Sender: 3 packets (start/duration/end, E-bit) 20 ms apart; receiver emits on end packet with 1 s dedupe. `fmtp` clock-rate is not parsed (assumes 8000) — known limitation for wideband telephone-event. |
| TLS | `tls.connect` with default `rejectUnauthorized` already refused self-signed certs, but was untested; `secureConnect` was not awaited (only `connect`). | **Fixed (secureConnect) + tested.** Both `connect` and (for TLS) `secureConnect` now drive readiness/keepalive. Test embeds a self-signed PEM pair (generated once with openssl during development; zero tool deps at test time, Linux-CI friendly): positive control (`rejectUnauthorized:false`) connects, UA `transport:'tls'` with default validation fails `start()`, never registers. No CA-bundle/client-cert options exist in the public API — limitation if a provider uses a private CA. |

## Other verified behaviour (no change needed)

- Unknown method (`FOO`) with full headers → 501; without respondable headers → silent drop.
- INVITE missing Call-ID/From/Via/etc. → silent drop when a response cannot be built (`canRespond`), otherwise 400. No `incoming-call`.
- Garbage binary datagrams (SIP or RTP ports) → ignored, no events, UA keeps working.
- Second distinct INVITE while busy/active → 486 Busy Here (loopback + duplicate tests).
- Repeated sequential calls on one instance: session null between calls, RTP port freed and deterministically rebound (lowest free port asserted equal across 3 calls), `sendEncodedFrame` after BYE is a no-op.
- Registration refresh at 75% of `min(granted Expires, registerInterval)`; renewal test uses granted `Expires: 2`.
- Logging never includes password/Authorization (pre-existing loopback assertion still green).

## Residual risk (honest list)

Untested against real providers; the fake providers only mirror the
conventional behaviours above. Likely interop surprises, roughly in order:

1. **NAT/signalling reachability.** Inbound INVITEs over UDP to a NAT'd UA
   depend entirely on `publicAddress` correctness or Via `rport/received`
   learning from REGISTER responses. TCP/TLS inbound requests only arrive
   on the UA-initiated connection. The SDP advertised-port override helps
   media addressing but can disagree with the learned Contact port.
2. **IPv6.** All sockets are `udp4` (SIP, RTP, RTCP). IPv6-only providers or
   IPv6 SDP offers will fail or be answered with an `IN IP4` line.
3. **Provider expectations not implemented:** preemptive Digest auth,
   `qop=auth-int`-only challenges (treated as `auth` without body hash),
   auth-challenged OPTIONS keepalives (401 is ignored), `423 Interval Too
   Brief` renegotiation, PRACK/UPDATE/session-timers, re-INVITE, REFER,
   SUBSCRIBE/NOTIFY, dialog-target strict routing beyond copying
   Record-Route into `Route` for BYE.
4. **TLS specifics:** no custom CA/client-cert/SNI options; `servername` is
   the configured host (an IP-literal host may not match provider certs);
   providers presenting intermediate-only chains or requiring client certs
   will fail validation and surface as a `start()` rejection (by design).
5. **Message size:** the new 64 KiB stream cap protects memory but will
   tear down a legitimate TCP/TLS message larger than 64 KiB. UDP has no
   size handling beyond the datagram itself (IP fragmentation fragility
   for large INVITEs).
6. **Transaction/dialog corners** listed above: post-terminal INVITE
   retransmissions restart a dialog; busy 486 tags vary per retransmission;
   no client-transaction retransmission over UDP (slow/lossy links rely on
   timeout+retry); ACK/To-tag validation is lax.
7. **Media:** no SRTP, no RTCP feedback parsing, no jitter/playout here
   (by design — frames are handed to the caller), symmetric learning trusts
   the first plausible RTP source (matches SDP address/port thereafter),
   telephone-event assumes 8 kHz clock.
8. **DNS:** no SRV/NAPTR; the configured host/port (or outbound proxy) is
   used literally, per the existing API design.

## Test evidence

- Before changes: `test/sip.test.ts` + `test/sip-loopback.test.ts` — **18 pass**.
- After changes: those 18 still pass, plus `test/sip-review.test.ts` — **23 pass** (41 total, ~17 s wall, under the ~30 s budget).
- `npx tsc --noEmit`: no errors in any owned file (`src/sip/*`, `test/sip-review.test.ts`); 4 pre-existing errors remain in untouched `src/diag/*`.
