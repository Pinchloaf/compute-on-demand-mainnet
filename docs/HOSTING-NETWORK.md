# Hosting sandbox: network isolation and log limits (external audit #2, #8)

Applies to `worker/lib/hosting.cjs` (Docker runtime). Status: **code + unit tests done and verified live on Docker 29.1.3 (Ubuntu 26.04, 2026-12-06)**; Docker < 28 (`inhibit_ipv4` path
is accepted by 29, but not run on a real older engine) and Docker Desktop are still unverified.

## #2 — a renter must not reach services on the host

Before: network-enabled sessions (`allowlist` / `internet`) ran on `docker network create --internal`. An internal bridge
has no route out, but the **host owns the bridge's gateway IP** (and a link-local `fe80::` address). A program that ignores
`HTTP(S)_PROXY` could connect straight to anything on the host bound to `0.0.0.0` / `[::]` (Postgres, LM Studio, admin UIs).
`network: "none"` sessions were not affected.

Now:

| Layer | What the worker does |
|---|---|
| Network | `--internal` **plus** `com.docker.network.bridge.gateway_mode_ipv4=isolated` on Docker Engine ≥ 28 (internal + isolated = the bridge gets no host address), or `com.docker.network.bridge.inhibit_ipv4=true` on older engines. Bridge name is `codsb` + 10 hex chars (stable per session id) so host firewall rules can match it. |
| Sandbox | `--sysctl net.ipv6.conf.all.disable_ipv6=1` (and `default`) on network-enabled sessions: no link-local path to the host. Skipped only on a Linux host whose kernel has no IPv6 (the sysctl would not exist). |
| Fail-closed check | Once the egress sidecar is attached (Docker creates the bridge device lazily, so checking right after `network create` is too early), the worker inspects the network and refuses the session (and removes the network) if Docker gave it a gateway address, or if **this machine** owns the gateway, any address in the session subnet, or an address on the `codsb…` bridge. Owner override `COD_HOSTING_ALLOW_HOST_GATEWAY=1` (not recommended). On Docker Desktop (Windows/macOS) the daemon runs in a VM, so the check sees no local bridge; the VM's services stay out of reach because the internal network has no gateway address there either. |
| Egress | Unchanged: the egress sidecar is the only way out; it refuses private / loopback / link-local / CGNAT destinations after DNS resolution. |

### Recommended host firewall (defence in depth, Linux, needs root — the worker does not install it)

```sh
sudo iptables  -I INPUT -i codsb+ -j DROP
sudo ip6tables -I INPUT -i codsb+ -j DROP
# persist with iptables-persistent / nftables as usual
```

### Live check still to run (owner-approved Docker host only)

`scripts/audit-repro/docker-repro.sh` — expects `blocked:` for the renter → gateway connection in the fixed variant, no
external DNS from the internal network, and shows the log driver of the session containers.

## #8 — container logs must not fill the host disk

| Container | Before | Now |
|---|---|---|
| Sandbox (`cod-sess-*`) | json-file, unlimited (renter can write to `/proc/1/fd/1`) | `--log-driver none` (PID 1 is `sleep`; command output is returned through `docker exec`, never through the log) |
| Egress sidecar (`cod-egress-*`) | json-file, unlimited, one line per denied request | `--log-driver local --log-opt max-size=1m --log-opt max-file=2` (≤ ~2 MiB per session; `docker logs` still works for the egress summary) |
| Egress proxy denials | one line per denial | first 10 denials per minute logged, the rest counted and written as **one aggregate line per minute** (`deniedSuppressed`, counts by reason). Allowed connections are already capped at 60/min. |
