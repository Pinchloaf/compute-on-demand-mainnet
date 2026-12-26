# Judge bench (V-03 / V-06, fix-ops-w1 lane R)

Question: does `judge()` in `node/src/verify.js` catch a provider that is paid for one LLM but serves a smaller or
lower-quant one, without failing honest providers that run the right model on other hardware?

## How it works

- `prompts.mjs`: 200 fixed prompts (60 short QA, 50 code, 50 summaries, 40 JSON extraction).
- `run-one.sh <llama-server> <model.gguf> <label> [n] [extra args]`: starts llama-server on 127.0.0.1:$BENCH_PORT
  (default 18431, loopback only), runs `gen.mjs`, stops the server.
- `gen.mjs`: one OpenAI-style call per prompt, `temperature 0, seed 42, top_k 1, max_tokens 128`, one JSON line per answer
  in `out/<label>.jsonl` (resumable).
- `score.mjs [--sweep] [--thresholds thresholds.json]`: judges every candidate run against the reference run of the
  claimed model exactly the way a verifier does (`judge("llm_chat", {model, messages, temperature: 0, max_tokens}, provided, mine)`),
  prints pass rates per pair and category, a threshold sweep, the 80-char identical-prefix rate, and windowed verdicts.
- `fixtures/`: 40 prompts x 4 runs, used by `node/test/judge-bench.test.js` (CPU only, no model needed).

Models used were the ones already on the machines (nothing downloaded): Qwen3-4B-Instruct-2507 Q4_K_S (from the Z640's
LM Studio folder, read only), qwen2.5-1.5b-instruct Q4_K_M and qwen2.5-0.5b-instruct Q4_K_M; the Q2_K variants were requantised
locally from those files with llama-quantize. Labels: `_cuda` = Z640 GTX 1070, `_z640cpu` = Z640 CPU, `_boxcpu` = bot box CPU.

## Results

See `thresholds.json` (machine readable, for lane N1) and `docs/ops/ops-w1-results.md`. Summary: per job, judge() cannot meet
"honest >= 99 %, substitute <= 5 %" (honest CPU re-runs diverge from the CUDA reference after a few tokens, and many short
answers of a smaller model share the reference's content words). Judged over a window of checked jobs per provider, it can.
