# Mining Mode

Mining Mode lets a GPU that mines all day also earn from Compute on Demand jobs. It is automatic: when a job is won, the provider pauses the miner, waits for GPU memory to free up, runs the job, unloads the model, and resumes the miner. You do not have to watch it.

Mining often pays more per hour than a compute job. Mining Mode is extra income on top of mining, not a replacement for it. The miner is paused only while a job needs the GPU, plus a short grace period so back-to-back jobs do not restart the miner between them.

## Turn it on

In the setup app, open **Customize / Advanced** and enable **Mining Mode**, next to Gaming PC mode. Choose a preset or enter custom pause and resume commands, then confirm.

You can also set it in the seller `config.json`:

```json
"mining": {
  "enabled": true,
  "preset": "trex",
  "pauseCmd": ["GET", "http://127.0.0.1:4067/control?pause=true"],
  "resumeCmd": ["GET", "http://127.0.0.1:4067/control?pause=false"],
  "resumeDelaySec": 20,
  "maxLoadSec": 60
}
```

Mining Mode is off unless `enabled` is true.

## Presets

Only miners whose own documentation describes a local HTTP control are included.

- **T-Rex.** The API listens on `127.0.0.1:4067` by default. Pause: `GET http://127.0.0.1:4067/control?pause=true`. Resume: `GET http://127.0.0.1:4067/control?pause=false`. If the API is protected with a password, use custom commands that include the session id.
- **BzMiner.** The dashboard API listens on port `4014` by default. Its documented pause keeps GPU memory allocated, so the preset uses stop and start, which release and rebuild the mining GPU contexts. Pause command: `POST http://127.0.0.1:4014/api/mining` with body `{"action":"stop"}`. Resume command: the same URL with `{"action":"start"}`.

lolMiner, Rigel and NBMiner are not presets. lolMiner's API is documented for statistics, and a pause/resume API was an open feature request. Rigel documents an HTTP API bind option, but not a pause command. NBMiner documents a status endpoint, not a pause command. Use custom commands only if your miner has a local pause or stop that you control.

## Custom commands

A command is an executable plus arguments, or a local HTTP request:

- `GET http://127.0.0.1:PORT/...`
- `POST http://127.0.0.1:PORT/... {json}`
- an argv array, for example `["/path/to/pause-miner"]`

Commands are run without a shell. Shells and shell operators are refused. HTTP commands may only target this computer (`127.0.0.1`, `localhost` or `::1`). Command text is not written to logs.

On Windows and Linux the same settings apply. Use the miner program or a small script you already trust as the executable. Do not put the command in `cmd.exe` or `bash -c`.

## What happens during a job

1. Before bidding or accepting, Mining Mode checks that the estimated miner pause and model load time, plus the estimated run time, fit the job deadline. Load time is measured and kept as a rolling estimate.
2. When a job starts, the pause command runs.
3. If `nvidia-smi` is present, free GPU memory is polled until it rises or `maxLoadSec` passes.
4. The job runs through the existing LM Studio or llama.cpp path, which loads the model.
5. After the job, the model stays loaded for `resumeDelaySec` so another job can reuse it.
6. Then the offered model is unloaded and the resume command runs.

The miner is resumed after a failed job, a timeout, provider shutdown, and the next start if the previous provider stopped while the miner was paused. A watchdog resumes the miner if it stays paused longer than `watchdogMin` minutes (15 by default) and no job is running. A job that is still running is given twice that time before the watchdog resumes the miner.

## Status

The node dashboard shows Mining Mode as mining, paused for a job, or resuming, plus jobs done today. On Windows, the tray icon shows the same state.

## Reliability and command safety
- The free-VRAM baseline is sampled **before** running the pause command, so miners that release GPU memory immediately pass the VRAM check without waiting for a timeout.
- Shells and shell operators are refused both when saving Mining Mode settings and on every execution path, including synchronous resume on process exit.
- If Mining Mode is disabled while a job is already running, the paused miner is still resumed when the job finishes (or by the watchdog).
