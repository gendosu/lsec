#!/bin/sh
# Run with an absolute path to the compiled lsec binary in an Ubuntu container.
set -eu
lsec=${1:?expected absolute path to lsec}
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export HOME="$root" LOCAL_SECRET_CONFIG_DIR="$root/config" XDG_DATA_HOME="$root/data"
mkdir "$root/bin"
cat > "$root/bin/gh" <<'SCRIPT'
#!/bin/sh
[ "$GH_TOKEN" = dummy ] || exit 2
case "$*" in
  'auth git-credential get') printf 'username=test\npassword=ok\n\n' ;;
  *) printf 'ok\n' ;;
esac
SCRIPT
chmod +x "$root/bin/gh"
printf dummy | "$lsec" set token --stdin
"$lsec" shim add gh --env GH_TOKEN=lsec://global/token
shims="$XDG_DATA_HOME/lsec/shims"
export PATH="$shims:$shims:$root/bin:/usr/bin:/bin"
for shell in zsh bash sh; do
  test "$(timeout 5 "$shell" -c gh)" = ok
done
test "$(python3 -c 'import subprocess; subprocess.run(["gh"], check=True, timeout=5)')" = ok
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1
result=$(printf 'protocol=https\nhost=example.invalid\n\n' |
  timeout 5 git -c credential.helper='!gh auth git-credential' credential fill)
echo "$result" | grep -qx password=ok
python3 - "$root/bin/gh" <<'PY'
import os, statistics, subprocess, sys, time
def measure(cmd):
    samples = []
    for _ in range(31):
        start = time.perf_counter_ns()
        subprocess.run([cmd], env=dict(os.environ, GH_TOKEN="dummy" if cmd != "gh" else ""),
                       capture_output=True, check=True, timeout=5)
        samples.append((time.perf_counter_ns() - start) / 1e6)
    return statistics.median(samples)
direct, shim = measure(sys.argv[1]), measure("gh")
print(f"median (31 runs): direct {direct:.2f} ms, shim {shim:.2f} ms, delta {shim-direct:.2f} ms")
PY
mv "$root/bin/gh" "$root/bin/disabled"
status=0
timeout 5 gh || status=$?
test "$status" = 127
