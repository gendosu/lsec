# Changelog

> 日本語版: [CHANGELOG.ja.md](./CHANGELOG.ja.md)

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.10.1] - 2026-12-28

### Security

- The hidden `lsec set` prompt now rejects multiline pastes and drains the remaining pasted input before returning to the shell. Previously the first line could be saved and the rest could reach the shell.

## [0.10.0] - 2026-12-27

### Security

- Fixed a problem in the standalone binary where environment variables that control the Bun runtime could make files in the working directory run as code. A `.lsec.json` in an untrusted repository could set these variables. Wrappers, the shell initialization block, and the child processes of `lsec run` and shims no longer pass on `BUN_BE_BUN` and `BUN_OPTIONS`. The Node.js library and Node.js CLI are unaffected.

  **Updating the binary does not update files that were already generated.** After updating, do both of the following:

  1. Run `lsec shim rehash` to regenerate the wrappers.
  2. If the installer configured your shell, delete the block from `# >>> lsec initialize >>>` to `# <<< lsec initialize <<<` in `${ZDOTDIR:-$HOME}/.zshrc` or `~/.bashrc`, run the installer again, and open a new shell. If you set `LSEC_INSTALL_DIR` before, set it to the same value. The installer leaves an existing block unchanged, so running it without deleting the block is not enough.

### Changed

- **Breaking:** `.lsec.json` and `lsec shim add` now reject variable names that change how programs run, not only `PATH`: `HOME`, `ENV`, `BASH_ENV`, `ZDOTDIR`, `SHELLOPTS`, `NODE_OPTIONS`, `NODE_PATH`, `ELECTRON_RUN_AS_NODE`, `LOCAL_SECRET_CONFIG_DIR`, and names starting with `BUN_`, `LD_`, `DYLD_`, `XDG_` or `GIT_`. If a `.lsec.json` contains one of them, `lsec run` and shims exit with 1 without starting the command, so remove or rename it. This includes token names such as `GIT_TOKEN`; `GITHUB_TOKEN` and `NODE_AUTH_TOKEN` are still allowed. Shims that are already registered with these names keep working.
- `lsec run` and shims no longer pass `BUN_BE_BUN` and `BUN_OPTIONS` to the command, even if you set them yourself.

## [0.9.0] - 2026-12-27

### Added

- Put a `.lsec.json` in a project to choose the secrets that `lsec run` and `lsec shim` use there. The nearest file in the current directory or its parents applies automatically. For `run` it overrides the parent environment, and for shims it replaces the references of registered variables. **The file is used without confirmation, so check it before running commands in an untrusted repository.** See the README for the format, precedence, and risks.
- In a terminal, `lsec list` shows the path and references of the `.lsec.json` in use. Piped and `--refs` output is unchanged.

### Changed

- `lsec run` and shims now exit with 1 if they cannot check for a `.lsec.json`, for example when the current directory has been removed.

## [0.8.2] - 2026-12-24

### Security

- The `.env` parser no longer includes invalid key names in error messages, preventing disclosure of fragments of multiline secrets.

### Fixed

- The CLI now releases the store lock before exiting on `SIGINT` or `SIGTERM` during synchronous store access, so subsequent commands can use the store.

## [0.8.1] - 2026-12-24

### Security

- Standalone binaries no longer load `bunfig.toml` from the working directory. Previously, running `lsec` or a command registered with `lsec shim` in a directory containing a `bunfig.toml` with a `preload` entry executed that code inside the `lsec` process. Upgrade before running either in untrusted directories. The Node.js library and Node.js CLI are unaffected.

## [0.8.0] - 2026-12-18

### Added

- `install.sh` now configures Bash and Zsh to add `lsec` and its shims to `PATH` when a new shell starts. Set `LSEC_NO_MODIFY_PATH=1` on the `sh` side of the pipe to leave shell profiles untouched.

## [0.7.0] - 2026-12-18

### Added

- Use `lsec shim` to inject secrets when a shell, script, or other program invokes a command by name. Register references with repeated `--env` options, configure `PATH` with `shim init`, and check the executable with `shim which`. Wrappers preserve the child's `PATH` so it can invoke other shims.

### Changed

- Standalone binaries no longer load `.env` files automatically from the working directory. To load a file explicitly, use `lsec run --dotenv <path> -- <command>`.

## [0.6.0] - 2026-11-04

### Added

- Export `validateRunEnv` to validate resolved environment values before starting a child process, without including values in error messages.

### Changed

- **Breaking**: Limit the Node.js library and Node.js CLI to `^22.12.0 || ^24.0.0 || ^26.0.0` (minimum versions: 22.12.0, 24.0.0, and 26.0.0). Drop support for EOL Node.js 20, 23, and 25 and exclude unverified future majors so the supported range matches the LTS lines we maintain and test. CI covers the minimum and latest release of each supported major. Prebuilt binaries are unaffected.
- Align development Node.js type definitions with the minimum supported major (22), and use mise-managed tools consistently in non-interactive commands and Dev Container setup.

### Fixed

- Serialize reads, updates, initial key creation, and rotation across processes sharing a store. Bound synchronous lock waits to 5 seconds and preserve stale locks for explicit recovery after abrupt exits. Exclusively create unique private temporary files so one operation cannot overwrite or remove another operation’s work. Preserve the synchronous API and existing store format.
- Existing `SecretStore` instances and default-instance functions now reload the current master key for each operation that needs it. After another instance or the CLI successfully rotates the key, subsequent reads, writes, and rotations follow the new key instead of failing to decrypt or saving values with an obsolete key. Invalid or unreadable keys fail before saving instead of falling back to an old key. Operations are now serialized with the store lock.
- Preserve the recovery key after failed or interrupted master key rotation. Backups are created exclusively, and all updates are blocked while a backup remains. Rotation errors identify the failed persistence stage, including cleanup after successful key/data saves. Document full-store verification before manual recovery and backup removal.
- Prevent `lsec run` startup errors from exposing decrypted secrets. Validate the final environment before spawning and replace synchronous and asynchronous startup errors with fixed diagnostics.
- Apply all dotenv overrides before resolving secret references in `lsec run` / `resolveEnv`. Only each variable's final value is resolved, so overwritten invalid or missing references no longer cause failures; duplicate dotenv keys use the last value, including empty strings.
- Forward SIGTERM and SIGINT received by `lsec run` to its direct child, wait for the child to exit, and propagate its exit status.
- Make interrupted interactive prompts fail explicitly: Ctrl-C exits with 130, and EOF or input/output failures exit with 1. Partial input is never saved or accepted as confirmation, and terminal state is restored. Explicit negative or empty confirmations still cancel with exit 0.
- Preserve the installed executable when an installer download, checksum, startup check, or replacement fails. Stage and validate on the destination filesystem before replacing the binary with a single rename, and clean up temporary files on failure or INT/TERM interruption.

## [0.5.1] - 2026-11-03

### Fixed

- Prebuilt x64 binaries ( `lsec-linux-x64` , `lsec-darwin-x64` ) are now built against bun's baseline target. Previously they crashed with `Illegal instruction` on x64 CPUs without AVX2

## [0.5.0] - 2026-11-03

### Changed

- **Breaking**: Raise the supported Node.js range ( `engines.node` ) from `>=20` to `^20.18.3 || ^22.12.0 || >=23.1.0`. The npm CLI now imports `package.json` as a JSON module; older releases fail to load it (20.9) or print an `ExperimentalWarning` on every run. The prebuilt binary is unaffected
- Development: Node / pnpm / bun versions are managed with mise ( `.node-version` , `packageManager` in `package.json` , `.bun-version` )
- Development: rename the `build:bin` script to `build:bun`

### Fixed

- `lsec --version` reported a hard-coded `0.1.0` ; it now reports the package version

## [0.4.1] - 2026-08-24

### Fixed

- Install script: default install destination changed from `~/bin` to `~/.local/bin`, matching common XDG conventions

## [0.4.0] - 2026-08-24

### Added

- Cross-platform one-liner install script ( `install.sh` ): detects OS/CPU (darwin/linux x arm64/x64), downloads the matching binary from GitHub Releases (latest by default, pinnable via `LSEC_VERSION` ), verifies it against `SHA256SUMS` , and installs to `~/bin/lsec` (overridable via `LSEC_INSTALL_DIR` )

### Changed

- README: lead the installation section with the `install.sh` one-liner

## [0.3.0] - 2026-08-20

### Changed

- **Breaking**: CLI `set` now asks for the secret value once instead of twice — the confirmation re-entry (and its mismatch error) was removed. The prompt wording gains an "(input is hidden)" hint so it is clear the CLI is waiting for input even though nothing is echoed

### Fixed

- Fixed CLI `set` waiting for hidden input on a completely blank line: readline's first line refresh erased the question written by `promptHiddenPassword`. The question is now routed through `rl.question()` and re-emitted from the `_writeToOutput` hook, so every refresh redraws it while typed characters stay hidden

## [0.2.1] - 2026-08-20

### Added

- README: GitHub CLI and curl download instructions for the prebuilt binary

### Changed

- README: moved the CLI usage section before the library API section for improved reading flow

## [0.2.0] - 2026-08-19

### Added

- Single-binary build via bun, `pnpm build:bin` (produces `bin/lsec`)
- A GitHub Actions release workflow: pushing a `v*` tag builds the four binaries (darwin-arm64 / darwin-x64 / linux-x64 / linux-arm64) plus `SHA256SUMS` and attaches them to GitHub Releases
- Added a binary-verification job to CI (runs the full e2e suite against `bin/lsec` built with bun; the release workflow also runs it against the linux-x64 binary). The e2e tests let you swap the target binary via the `LSEC_E2E_CLI` environment variable
- A bulk namespace-deletion command via `deleteNamespace` / the CLI's `delete-namespace`
- Sugar functions `tryGetSecret` / `hasSecret` / `listNamespaces`
- CLI `list --refs`: an option that prints each key as an `lsec://<namespace>/<key>` reference, one per line (can be pasted directly as an environment variable value for `lsec run`; combinable with `--ns` / `--all`). Keys that can't be represented as a reference (names containing `/` or whitespace, or a namespace literally named `global`) are excluded from stdout and warned about on stderr. Also exposes the inverse conversion function `formatSecretRef` as a library API
- CLI `run`: a secret-injection command equivalent to the 1Password CLI's `op run`. Resolves `lsec://<namespace>/<key>` references (supporting both parent-process environment variables and a `.env` file specified via `--dotenv`) and passes them to the child process as environment variables only for the duration of the specified command (also exposes `SecretRef` / `isSecretRef` / `parseSecretRef` / `EnvFileEntry` / `parseEnvFile` / `ResolveEnvOptions` / `resolveEnv` as library APIs). The option was named `--dotenv` rather than following `op run --env-file`'s naming, because `--env-file` collides with a runtime flag reserved by Node.js itself since v20.6 and gets intercepted by Node before lsec's own code runs

### Changed

- Renamed the package from `local-secret` to `lsec` (the repository also moved to `github.com/gendosu/lsec`; the storage location `~/.config/local-secret` and the `LOCAL_SECRET_CONFIG_DIR` environment variable are unchanged for compatibility)
- Changed the CLI `get` command to append a trailing newline to its output when run in a TTY
- Changed the CLI's bin name (command name) from `local-secret` to `lsec` and removed the old command name (the npm package name, storage directory, and `LOCAL_SECRET_CONFIG_DIR` environment variable are unchanged)

### Fixed

- Fixed a class of bugs where passing `Object.prototype`-derived names such as `constructor` / `__proto__` / `toString` as a `SecretStore` namespace or key would cause: `has` to incorrectly report an unregistered key as registered; `get` / `tryGet` to throw an unintended `TypeError` (also reachable via `lsec run`'s reference resolution); and `set` with `namespace: "__proto__"` to pollute the actual process's `Object.prototype` itself. The `global` / `namespaces` objects and each namespace container returned by `readStoreFile` / `emptyStoreData` are now null-prototype objects, as are the new containers created by `set` / `rotateMasterKey`. The same class of defect also existed in `resolveEnv` (the environment-variable merge used by `lsec run`), where an environment variable named `__proto__` was silently dropped; this was fixed as well

## [0.1.0] - 2026-07-12

### Added

- Secret encryption/decryption via AES-256-GCM (a machine-specific master key is generated automatically on first access)
- Storing, retrieving, listing, and deleting secrets via the `SecretStore` class (two-tier management: `global` / `namespace`)
- A public API of functions that delegate to a default instance (`getSecret` / `setSecret` / `deleteSecret`, etc.)
- Error classes `SecretNotFoundError` / `CryptoError` / `StoreError`
- A Commander-based CLI (bin: `local-secret`)
- Unit test and E2E test suites

### Fixed

- Fixed `dist` not being built on git-based installs, by adding a `prepare` script

[Unreleased]: https://github.com/gendosu/lsec/compare/v0.10.1...HEAD
[0.10.1]: https://github.com/gendosu/lsec/releases/tag/v0.10.1
[0.10.0]: https://github.com/gendosu/lsec/releases/tag/v0.10.0
[0.9.0]: https://github.com/gendosu/lsec/releases/tag/v0.9.0
[0.8.2]: https://github.com/gendosu/lsec/releases/tag/v0.8.2
[0.8.1]: https://github.com/gendosu/lsec/releases/tag/v0.8.1
[0.8.0]: https://github.com/gendosu/lsec/releases/tag/v0.8.0
[0.7.0]: https://github.com/gendosu/lsec/releases/tag/v0.7.0
[0.6.0]: https://github.com/gendosu/lsec/releases/tag/v0.6.0
[0.5.1]: https://github.com/gendosu/lsec/releases/tag/v0.5.1
[0.5.0]: https://github.com/gendosu/lsec/releases/tag/v0.5.0
[0.4.1]: https://github.com/gendosu/lsec/releases/tag/v0.4.1
[0.4.0]: https://github.com/gendosu/lsec/releases/tag/v0.4.0
[0.3.0]: https://github.com/gendosu/lsec/releases/tag/v0.3.0
[0.2.1]: https://github.com/gendosu/lsec/releases/tag/v0.2.1
[0.2.0]: https://github.com/gendosu/lsec/releases/tag/v0.2.0
[0.1.0]: https://github.com/gendosu/lsec/releases/tag/v0.1.0
