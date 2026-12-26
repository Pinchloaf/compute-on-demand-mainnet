# Release integrity and code signing

## What is in place (sec-2 #8)

- `scripts/build-release.mjs` writes `MANIFEST.sha256` at the top of the Windows zip: one `<sha256>  <path>` line for every
  other file in the zip (node_modules included). The zip's `.sha256` file holds the zip hash and, on a second line, the
  manifest hash.
- `installer/windows/install.ps1` (with `verify-release.ps1`) copies the app to a staging folder, checks every staged file
  against the manifest and stops, installing nothing, if any file is changed, added or missing. It then removes the
  "downloaded from the internet" mark (Unblock-File) **only from the files that matched**. Before, it unblocked every
  file in the install folder.
- A downloaded copy with no manifest is refused. A git checkout, which has no internet mark, installs without a check
  and nothing in it is unblocked.
- The installer prints the manifest hash so it can be compared with the published `.sha256` file.

## What this does not do

The manifest is inside the zip. It catches a damaged download or a file someone changed or added afterwards, but someone
who rebuilds the whole zip can write a matching manifest. `Install-ComputeOnDemand.cmd`, `install.ps1` and
`verify-release.ps1` run before any check, and Windows SmartScreen still shows "Windows protected your PC".

## Pending decision (Darren): code signing

Real authenticity needs a signature from a key the attacker does not have. The options:

1. **Authenticode-sign** the `.ps1`/`.cmd`/`.vbs` files (and later an `.msi`/`.exe` installer). This needs an OV or EV code-signing
   certificate (about $200–600 a year; EV gets SmartScreen reputation sooner) or Azure Trusted Signing (about $10 a month, with
   identity validation). After signing, the installer could require valid signatures (`Get-AuthenticodeSignature`).
2. **Sign the manifest** (for example with minisign or ssh-keygen -Y sign) and pin the public key in the installer and the README.
   This is cheap, but the first download still has to be trusted.
3. Keep the current setup: a manifest plus a published SHA-256 over HTTPS, acceptable for the test network only.

Nothing has been bought or set up. This is still open.

## Ed25519 manifest signatures (2026-12-26)

Darren chose a free Ed25519 manifest signing key that he holds.

- Create it outside the repo: `node scripts/security/release-signing.mjs keygen --ed25519 --private-out <path outside the repo>`. It prints the public key `ed25519:<base64url>`.
- Build and sign: `COD_RELEASE_SIGNING_KEY=<key path> node scripts/build-release.mjs` (add `--mainnet` for the mainnet release). `MANIFEST.sha256.sig` holds `ed25519:<base64 signature>`.
- Pin the public key in `installer/windows/install.ps1` (`$CodReleasePubKey = "ed25519:..."`). Once pinned, the installer refuses a missing or invalid signature. It checks Ed25519 with Node.js through `installer/windows/verify-manifest.mjs`, because Windows PowerShell 5.1 has no Ed25519.
- The earlier ECDSA P-256 keys still work.
- Pinned 2026-12-26: `$CodReleasePubKey = "ed25519:a5w2JROBs4lX-r9boLaYtiB4BhCa9ClKY7SXa1_iYDo"`. The installer now refuses a missing or invalid signature. Builds must be signed with the matching private key (`COD_RELEASE_SIGNING_KEY`), which Darren holds outside the repo.
