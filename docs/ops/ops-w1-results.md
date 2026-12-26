# fix-ops-w1 results (lane O + lane R, wave 1), 2026-12-12

Branch `fix-ops-w1` (from main 5399349). Every fix has a test that failed before and passes after (red baselines in the
worker's notes: red-gate 0/9, red-resources 0/7, red-supplychain 0/5, red-signing 0/2, red-digests 0/2, red-judgebench 0/2).

## Container runtime version gate (D-01/D-02, worker/lib/runtime-gate.cjs + min-versions.json)

Rule: refuse hosting when runc / NVIDIA Container Toolkit / ROCm is below the fixed release of its line (unknown runc fails
closed). Owner overrides: COD_RUNC_VERIFIED, COD_NVIDIA_CTK_VERIFIED, COD_ROCM_VERIFIED.

| Component | Refuse below | Source |
| --- | --- | --- |
| runc | 1.1.12 | GHSA-xr7r-f8xq-vfvv (CVE-2024-21626, "Leaky Vessels") |
| runc | 1.2.8 / 1.3.3 / 1.4.0-rc.3 | GHSA-9493-h29p-rfm2, GHSA-qw9x-cqr3-wc7r, GHSA-cgrx-mc8f-2prm (CVE-2025-31133 / 52565 / 52881) |
| runc (warn only) | 1.3.6 / 1.4.3 / 1.5.0-rc.3 | GHSA-xjvp-4fhw-gc47 (low; not exploitable under Docker defaults) |
| runc (warn only) | 1.3.7 / 1.4.4 / 1.5.3 / 1.6.0-rc.2 | GHSA-g2c3-j8g3-7gpw (checkpoint/restore only) |
| NVIDIA Container Toolkit | 1.16.2 | NVIDIA bulletin 5582 (CVE-2024-0132) |
| NVIDIA Container Toolkit | 1.17.4 | bulletin 5616 (CVE-2025-23359) |
| NVIDIA Container Toolkit | 1.17.8 | bulletin 5659 (CVE-2025-23266/23267) |
| NVIDIA Container Toolkit | 1.19.1 | bulletin 5850 (CVE-2026-24260): current floor |
| ROCm | 7.1.0 | AMD-SB-6028 (CVE-2026-0459) |
| amdgpu kernel driver (warn only) | Radeon Software for Linux 26.13 | CVE-2026-40680; not readable from user space |

Z640 found (nothing installed or upgraded): Docker 29.1.3 (29.1.3-0ubuntu4.1), containerd 2.2.2-0ubuntu1.2, runc 1.4.0-0ubuntu1
(apt candidate is the same), NVIDIA driver 580.196.07, GTX 1070, Ubuntu 26.04, **nvidia-ctk not installed, no nvidia Docker runtime**.
Live `DockerRuntime.detect()` on the Z640: ok, runc 1.4.0 passes the hard floor with the two warn-only advisories; GPU hosting off with
"NVIDIA GPU found but the container runtime is missing: install the NVIDIA Container Toolkit (1.19.1 or newer), run
'sudo nvidia-ctk runtime configure --runtime=docker'…"; CPU sessions still offered.

## Vendor-neutral GPU (worker/lib/gpu.cjs)

NVIDIA: nvidia-smi + nvidia-ctk + Docker nvidia runtime / CDI, `--gpus count=N`. AMD: sysfs (vendor 0x1002, mem_info_vram_*) or
rocm-smi JSON, /dev/kfd + /dev/dri/renderD*, `--device` + `--group-add` (never --privileged), image rocm/dev-ubuntu-24.04:7.2.4.
Clear missing-runtime messages and CPU fallback. AMD covered by fixture tests only (no AMD card available).

## Resource-aware admission (worker/lib/resources.cjs, admission.cjs, hosting.cjs, daemon.cjs)

Live MemAvailable + free VRAM per GPU, margins (COD_RAM_MARGIN_GB 0.5, COD_VRAM_MARGIN_GB 0.3), per-tool needs, re-check
right before start, pending reservations for 30 s, clean "busy (...)" decline, advertised job types filtered by what fits now.
Tested with mocked 1 GB RAM / 1.5 GB VRAM free. Z640 live snapshot: 9.7 GB RAM, 6.5 GB VRAM free.

## Docker network isolation (D-03, scripts/security/docker-net-escape.mjs)

Live on the Z640 with the real DockerRuntime, "internet" session: **44/44 escape probes blocked**, control CONNECT example.com:443
→ 200. Full log: `docs/ops/ops-w1-netescape-z640.json`. Run before the D-06 digest pin (same isolation code).

## Supply chain / CI

- `.github/workflows/ci.yml`: root + node tests, lockfile gate (S-01), npm audit, npm audit signatures, osv-scanner, forge test,
  lane C's `contracts/scripts/check-storage-layout.mjs` (warns until lane C merges), weekly image drift + trivy. All actions by SHA.
  trivy-action pinned to v0.36.0 (post GHSA-69fq-xp46-6x23 tag hijack).
- `.github/dependabot.yml` with a 7-day cooldown.
- D-06: approved images run as tag@sha256 digest (Docker Hub index digests as of 2026-12-12).
- S-02 prep: ECDSA P-256 signature over MANIFEST.sha256 (scripts/security/release-signing.mjs); build-release signs when
  COD_RELEASE_SIGNING_KEY is set; install.ps1 refuses an unsigned/forged manifest once `$CodReleasePubKey` is set (empty today
  → old behaviour plus a yellow note). Verified in Node (signed build OK; tampered + regenerated manifest → INVALID). The
  PowerShell path has not been run (no Windows host here; S-03).

## Judge bench (V-03, node/scripts/judge-bench)

200 prompts, temperature 0. Reference = claimed model on the Z640 GTX 1070. "Judged correct" = judge() accepts the candidate.

| Claimed (reference) | Candidate | Kind | n | judge() pass | first 80 chars identical |
| --- | --- | --- | --- | --- | --- |
| qwen3-4b Q4_K_S | same model, Z640 CPU | honest | 80 (qa+code) | 97.5 % | 87.5 % |
| qwen3-4b Q4_K_S | same model Q2_K | substitute | 200 | 43.5 % | 5.5 % |
| qwen3-4b Q4_K_S | qwen2.5-1.5b | substitute | 200 | 38.5 % | 3.0 % |
| qwen3-4b Q4_K_S | qwen2.5-0.5b | substitute | 200 | 24.0 % | 2.0 % |
| qwen2.5-1.5b Q4_K_M | same model, Z640 CPU | honest | 200 | 91.5 % | 76.0 % |
| qwen2.5-1.5b Q4_K_M | same model, box CPU | honest | 8 (cut short) | 87.5 % | 87.5 % |
| qwen2.5-1.5b Q4_K_M | same model Q2_K | substitute | 200 | 16.0 % | 2.0 % |
| qwen2.5-1.5b Q4_K_M | qwen2.5-0.5b | substitute | 200 | 37.0 % | 7.0 % |

Catch rate per single checked job = 100 % − pass: 56–84 % for substitutes, while 2.5–8.5 % of honest cross-hardware
answers are wrongly failed (worst on summaries). **The pass criteria (honest ≥ 99 %, substitutes ≤ 5 %) are not met per job
by judge() at any F1 threshold (sweep 0.4–0.8).** They are met per provider over a window of checked jobs:

- judge(), 20 checked jobs, flag if < 15 pass: honest falsely flagged 0.5 %, substitute missed 0.4 %.
- 80-char identical prefix, 10 checked jobs, flag if < 4 hits: 0.3 % / 0.4 %; 20 jobs: ~0 % / ~0 %.

Hand-off to lane N1 (verify.js / provider scoring): `node/scripts/judge-bench/thresholds.json`. Suggestion: don't slash on one
failed text check; keep a rolling window per provider and add the prefix signal. Caveat: binomial model assumes independent jobs;
same-family substitutes (Qwen); temperature 0 only. V-06 (image / audio / embeddings) not benchmarked: no such models on the
Z640 or box, and Darren's PC is read-only.
