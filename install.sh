#!/bin/sh
# aio — one-line installer for `am` (the aio manager). Source-based: clones the
# framework from GitHub and installs `am` from it. No JSR, no publish, no login.
#
#   curl -fsSL https://raw.githubusercontent.com/riagentic/aio/main/install.sh | sh
#
# Re-running updates aio + am in place (same as `am update`). Uninstall with
# `am uninstall`. Override the location with AIO_HOME, or a fork/branch with
# AIO_REPO / AIO_BRANCH.
#
# TRUNCATION GUARD. This script is piped straight into `sh`, which executes it
# as it arrives: a connection that dies mid-transfer runs the PREFIX that made
# it through and exits 0. Truncated just past `git checkout --force <tag>` that
# is a wiped working tree and a cheerful zero exit. Everything below therefore
# lives inside `main()`, which is only ever CALLED on the last line — an
# incomplete download reaches sh as an unterminated function and is a syntax
# error, which is what a half-delivered installer should be.
#
# `set -u` for the same class of failure one level down: with $HOME unset,
# `$HOME/.local/lib/aio` is `/.local/lib/aio` and the installer starts cloning
# into the filesystem root.
set -eu

main() {

[ -n "${HOME:-}" ] || {
  printf "\033[31m✗\033[0m %s\n" "\$HOME is not set, so there is nowhere to install to. Set it (export HOME=/home/you) and re-run, or set AIO_HOME to an explicit directory." >&2
  exit 1
}

AIO_HOME="${AIO_HOME:-$HOME/.local/lib/aio}"
AIO_REPO="${AIO_REPO:-https://github.com/riagentic/aio}"
AIO_BRANCH="${AIO_BRANCH:-main}"

# ── How this script talks ────────────────────────────────────────────────
# The SAME vocabulary the framework uses everywhere else (src/diagnostics/
# fmt.ts): `·` a step, `✓` something that now exists, `!` an advisory, `✗` a
# refusal — warnings and refusals on stderr, so `installer 2>/dev/null` keeps
# working and a wrapper can tell output from trouble.
#
# And the SAME colour rule, which this script did not have: it painted escapes
# into every pipe, log file and CI transcript unconditionally. FORCE_COLOR
# wins, NO_COLOR (https://no-color.org) turns it off, otherwise colour only
# when stdout is a terminal.
if [ -n "${FORCE_COLOR:-}" ]; then _color=1
elif [ -n "${NO_COLOR:-}" ]; then _color=0
elif [ -t 1 ]; then _color=1
else _color=0
fi
if [ "$_color" = 1 ]; then
  bold="\033[1m"; dim="\033[2m"; cyan="\033[36m"; green="\033[32m"
  red="\033[31m"; yellow="\033[33m"; reset="\033[0m"
else
  bold=""; dim=""; cyan=""; green=""; red=""; yellow=""; reset=""
fi
info() { printf "${dim}·${reset} %s\n" "$1"; }
ok()   { printf "${green}✓${reset} %s\n" "$1"; }
warn() { printf "${yellow}!${reset} %s\n" "$1" >&2; }
fail() { printf "${red}✗${reset} %s\n" "$1" >&2; exit 1; }

# ── Tools this script itself needs ───────────────────────────────────────
# Checked TOGETHER and UP FRONT: finding out about a missing `git` after the
# deno download is a worse experience than being told both at once, and
# discovering it inside someone else's script is worse still.
missing=""
for t in git curl; do
  command -v "$t" >/dev/null 2>&1 || missing="$missing $t"
done
[ -z "$missing" ] || fail "missing required tool(s):$missing — install them and re-run (Debian/Ubuntu: sudo apt install -y$missing)"

# ── Clone / update aio FIRST ─────────────────────────────────────────────
# Before deno, on purpose: the clone needs only git, and it carries the ONE
# authoritative statement of which deno version this framework requires
# (src/server/deno-version.ts). Checking deno first meant hardcoding that
# number here — a second decider that would go stale the first time it moved.
# A checkout that someone WORKS in is never moved. The canonical install is
# always detached at a tag and clean; a clone on a branch, or with local
# changes, is a developer's repo (AIO_HOME pointed at it, or run.sh ran inside
# one) — and `git checkout --force <tag>` there deletes uncommitted work. That
# happened to the framework's own working tree the first time run.sh started
# updating unconditionally. Same rule as `am update`: leave it alone, say so,
# and still (re)install am from whatever is checked out there.
AIO_DEV_CHECKOUT=0
if [ -d "$AIO_HOME/.git" ]; then
  # Local changes are always protected. A branch counts as "worked in" unless
  # AIO_REF says otherwise — `AIO_REF=main` is explicit, and it checks out
  # detached below so the install never ends up ON a branch by itself.
  # deno.lock is excluded: `deno install` from this checkout rewrites it, so
  # counting it would make every canonical install look "worked in" after its
  # first run and freeze it forever (measured: that is exactly what happened).
  if [ -n "$(git -C "$AIO_HOME" status --porcelain --untracked-files=no -- . ':!deno.lock' 2>/dev/null)" ]; then
    AIO_DEV_CHECKOUT=1
  elif [ -z "${AIO_REF:-}" ] && git -C "$AIO_HOME" symbolic-ref -q HEAD >/dev/null 2>&1; then
    AIO_DEV_CHECKOUT=1
  fi
fi
if [ "$AIO_DEV_CHECKOUT" = 1 ]; then
  info "$AIO_HOME is a working checkout (on a branch or with local changes) — not moving it"
elif [ -d "$AIO_HOME/.git" ]; then
  info "updating aio in $AIO_HOME"
  git -C "$AIO_HOME" fetch --tags --force -q origin "$AIO_BRANCH" >/dev/null 2>&1 || \
    warn "could not fetch updates — continuing with the checkout that is there"
else
  info "cloning aio → $AIO_HOME"
  # git's OWN reason, not our guess at it. This used to swallow stderr and say
  # "check network", which is one of a dozen causes — a proxy, a missing CA
  # bundle, no disk, an ownership guard, a private repo. Reporting the wrong
  # cause confidently is worse than reporting none.
  # A LOCAL source is cloned by reading its loose objects, and git writes those
  # with the process umask applied — so a repo whose commits were made under
  # `umask 077` holds 400 (owner-read) objects. Another user then cannot read
  # them at all, and git reports "failed to copy file to
  # '…/.git/objects/…': Permission denied", which names git internals rather
  # than the cause. Nothing on this side can fix it (a clone must READ what it
  # cannot read), so the job here is to say what actually happened.
  if ! _clone_err=$(git clone -q "$AIO_REPO" "$AIO_HOME" 2>&1); then
    _hint=""
    case "$_clone_err" in
      *"Permission denied"*.git/objects/*|*.git/objects/*"Permission denied"*)
        _unreadable=$(find "$AIO_REPO/.git/objects" -type f ! -perm -o+r 2>/dev/null | wc -l)
        [ "${_unreadable:-0}" -gt 0 ] && _hint="

$AIO_REPO has $_unreadable git object(s) that only their owner can read.
git applies the process umask when it writes objects, so commits made in a
shell with \`umask 077\` land as 400 instead of 444 — a perfectly good repo
that another user cannot clone. Fix it at the source:
  chmod -R o+rX $AIO_REPO/.git
(and \`umask 022\` before committing, so it does not come back)."
        ;;
    esac
    fail "git clone failed for $AIO_REPO:
${_clone_err:-(git said nothing)}${_hint}"
  fi
fi
# newest_version: tag names on stdin → the newest by semver on stdout (nothing
# when none is orderable). A port of compareVersions/isComparableVersion in
# src/server/updates-core.ts; tests/install-picks-newest-release.test.ts holds
# the two to the same answers. POSIX awk (no {m,n} intervals: mawk lacks them),
# LC_ALL=C so letters compare as ASCII like JS does.
newest_version() {
  LC_ALL=C awk '
    function pieces(pre, out,   n, i, c, cur, kind, k) {
      n = 0; cur = ""; kind = ""
      for (i = 1; i <= length(pre); i++) {
        c = substr(pre, i, 1)
        if (c == ".") { if (cur != "") out[++n] = cur; cur = ""; kind = ""; continue }
        k = (c ~ /[0-9]/) ? "d" : "s"
        if (cur != "" && k != kind) { out[++n] = cur; cur = "" }
        cur = cur c; kind = k
      }
      if (cur != "") out[++n] = cur
      return n
    }
    function cmp(a, b,   ca, cb, pa, pb, na, nb, i, da, db, xa, xb, an, bn, m) {
      sub(/^v/, "", a); sub(/\+.*/, "", a); sub(/^v/, "", b); sub(/\+.*/, "", b)
      ca = a; pa = ""; if (index(a, "-")) { ca = substr(a, 1, index(a, "-") - 1); pa = substr(a, index(a, "-") + 1) }
      cb = b; pb = ""; if (index(b, "-")) { cb = substr(b, 1, index(b, "-") - 1); pb = substr(b, index(b, "-") + 1) }
      split(ca, da, "."); split(cb, db, ".")
      for (i = 1; i <= 3; i++) if (da[i] + 0 != db[i] + 0) return da[i] + 0 < db[i] + 0 ? -1 : 1
      if (pa == "" && pb == "") return 0
      if (pa == "") return 1
      if (pb == "") return -1
      na = pieces(pa, xa); nb = pieces(pb, xb); m = na > nb ? na : nb
      for (i = 1; i <= m; i++) {
        if (i > na) return -1
        if (i > nb) return 1
        an = xa[i] ~ /^[0-9]+$/; bn = xb[i] ~ /^[0-9]+$/
        if (an && bn) { if (xa[i] + 0 != xb[i] + 0) return xa[i] + 0 < xb[i] + 0 ? -1 : 1 }
        else if (an != bn) return an ? -1 : 1
        else if (xa[i] != xb[i]) return xa[i] < xb[i] ? -1 : 1
      }
      return 0
    }
    { sub(/^[ \t]+/, ""); sub(/[ \t\r]+$/, "") }
    /^v?[0-9]+(\.[0-9]+)?(\.[0-9]+)?(-[0-9A-Za-z][0-9A-Za-z.-]*)?(\+[0-9A-Za-z][0-9A-Za-z.-]*)?$/ {
      if (best == "" || cmp($0, best) > 0) best = $0
    }
    END { if (best != "") print best }
  '
}
# An explicit ref wins over everything: `AIO_REF=v1.0.0-alpha57` pins a release,
# `AIO_REF=main` follows the tip, `AIO_REF=<sha>` reproduces a report exactly.
# The onboarding lab needs it too — without it the lab could only ever test the
# last TAG, so a fix could not be verified until after it shipped.
if [ "$AIO_DEV_CHECKOUT" = 1 ]; then
  ok "aio $(git -C "$AIO_HOME" describe --tags --always 2>/dev/null || echo '?') (working checkout, left as is)"
  AIO_TAG=""
elif [ -n "${AIO_REF:-}" ]; then
  git -C "$AIO_HOME" fetch -q --tags --force origin "$AIO_REF" 2>/dev/null || :
  git -C "$AIO_HOME" checkout -q --force --detach "$AIO_REF" 2>/dev/null \
    || git -C "$AIO_HOME" checkout -q --force --detach "origin/$AIO_REF" 2>/dev/null \
    || fail "AIO_REF=$AIO_REF is not a ref in $AIO_REPO"
  ok "aio $AIO_REF (pinned via AIO_REF)"
  AIO_TAG=""
else
# The newest RELEASE: the highest `v*` tag by semver among those merged into
# the branch — the same rule `am upgrade` / `am create` use (latestTag in
# src/am/am-versions.ts, ordering from compareVersions in
# src/server/updates-core.ts: final > prerelease, prerelease compared piecewise
# so alpha9 < alpha62, build metadata ignored, unorderable tags skipped). It was
# `git describe --tags` — the NEAREST tag by ancestry, any name: a maintenance
# v1.2.1 merged after v2.0.0 installed 1.2.1 (a silent downgrade), and a
# non-release tag (`proof-ci`) was checked out as a release.
AIO_TAG=$({ git -C "$AIO_HOME" tag -l 'v*' --merged "origin/$AIO_BRANCH" 2>/dev/null \
  || git -C "$AIO_HOME" tag -l 'v*'; } | newest_version)
if [ -n "$AIO_TAG" ]; then
  git -C "$AIO_HOME" checkout -q --force "$AIO_TAG" 2>/dev/null
  ok "aio $AIO_TAG"
else
  git -C "$AIO_HOME" checkout -q --force "$AIO_BRANCH" 2>/dev/null
  ok "aio $AIO_BRANCH (no tags yet)"
fi
fi

# ── Deno, at a version this framework can actually run on ────────────────
# The old version of this block asked ONE question — "is there a deno?" — and a
# machine with deno 2.1 sailed through with a green "✓ deno 2.1.4". Everything
# afterwards then failed somewhere else, describing something else, and the
# person had no way to connect it to the version. That was the single worst bug
# in the onboarding path, and it is why this compares.
MIN_DENO=$(sed -n 's/.*MIN_DENO = "\([^"]*\)".*/\1/p' \
  "$AIO_HOME/src/server/deno-version.ts" 2>/dev/null | head -1)
[ -n "$MIN_DENO" ] || MIN_DENO="2.9.0"   # clone unreadable: still refuse to guess low

# Two directories, and they are NOT the same thing:
#   DENO_INSTALL       where a private deno binary may be fetched;
#   DENO_INSTALL_ROOT  where `deno install -g` writes the `am` shim. Deno reads
#                      it itself and defaults to $HOME/.deno — the one bin dir
#                      persist_path puts on PATH.
# So the second is only READ here (AM_ROOT), never exported: deriving it from
# DENO_INSTALL moved the shim into wherever the deno binary lives — a
# read-only system dir (`DENO_INSTALL=/opt/deno`) failed the install outright,
# and anywhere else `am` landed in a bin dir no new shell has on PATH. A
# DENO_INSTALL_ROOT the user did set is honoured, by deno and by the check.
export DENO_INSTALL="${DENO_INSTALL:-$HOME/.deno}"
AM_ROOT="${DENO_INSTALL_ROOT:-$HOME/.deno}"
export PATH="$DENO_INSTALL/bin:$AM_ROOT/bin:$HOME/.deno/bin:$PATH"

deno_version() { deno --version 2>/dev/null | head -1 | awk '{print $2}'; }

# Numeric, field by field. A string compare says "2.10.0" < "2.9.0", which is
# the classic way a version gate lets exactly the wrong build through; `sort -V`
# is GNU-only and not on every minimal image.
version_ge() { # version_ge HAVE WANT
  h="${1%%[-+]*}"; w="${2%%[-+]*}"
  h_maj="${h%%.*}"; h_r="${h#*.}"; h_min="${h_r%%.*}"; h_pat="${h_r#*.}"
  w_maj="${w%%.*}"; w_r="${w#*.}"; w_min="${w_r%%.*}"; w_pat="${w_r#*.}"
  case "$h_maj$h_min$h_pat$w_maj$w_min$w_pat" in *[!0-9]*) return 1 ;; esac
  [ "$h_maj" -ne "$w_maj" ] && { [ "$h_maj" -gt "$w_maj" ]; return; }
  [ "$h_min" -ne "$w_min" ] && { [ "$h_min" -gt "$w_min" ]; return; }
  [ "$h_pat" -ge "$w_pat" ]
}

# Which deno build this machine needs. `uname` is on every POSIX box; getting
# this wrong downloads a working binary for the wrong CPU, so an unknown pair
# is refused rather than guessed.
deno_target() {
  case "$(uname -s)" in
    Linux)  _os=unknown-linux-gnu ;;
    Darwin) _os=apple-darwin ;;
    *)      return 1 ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64)  _arch=x86_64 ;;
    aarch64|arm64) _arch=aarch64 ;;
    *)             return 1 ;;
  esac
  echo "${_arch}-${_os}"
}

# Install deno WITHOUT unzip.
#
# Deno is published only as a .zip, its installer needs `unzip` or `7z`, and a
# fresh Ubuntu has NEITHER — so the one-line installer died inside someone
# else's script on the most common Linux there is. Telling the user to
# `apt install unzip` is honest but it is still a broken first minute, and
# "install this other thing first" is exactly the friction a one-liner exists
# to remove.
#
# Did an install actually produce a working deno? THE answer, for every branch
# of install_deno.
#
# The official installer is run as a PIPELINE, and a POSIX pipeline's status is
# the LAST command's — `sh`'s — with no `pipefail` in /bin/sh. A 404, a dropped
# connection or an empty body means `sh` reads nothing and exits 0, so the
# `|| return 1` beside it never fires and the caller is told deno was installed.
# The only trustworthy answer is whether deno RUNS afterwards, which is what the
# no-unzip branch already did and the official-installer branch did not.
deno_ok() { command -v deno >/dev/null 2>&1 && deno --version >/dev/null 2>&1; }

# A bare ubuntu:24.04 does have perl, and perl can inflate a zip member. So
# when there is no unzip we do the whole thing ourselves: download the release
# asset, VERIFY ITS SHA256 (which the official installer does not do), extract
# the single `deno` member, and install it. `sha256sum` is coreutils, always
# there; if perl is missing too, we say precisely what to install.
#
# Returns 1 ONLY when the tools are missing — that is what the caller's message
# says. A download or extract that fails is said here, with its own cause: a
# GitHub 503 reported as "no unzip and no perl" sent the reader to install a
# tool the machine already had.
install_deno_no_unzip() {
  _target=$(deno_target) || return 1
  command -v perl >/dev/null 2>&1 || return 1
  perl -MIO::Uncompress::Unzip -e 1 >/dev/null 2>&1 || return 1

  _base="https://github.com/denoland/deno/releases/latest/download"
  _tmp="${TMPDIR:-/tmp}/aio-deno.$$"
  mkdir -p "$_tmp" || return 1
  info "downloading deno ($_target) — no unzip on this machine, using perl"
  curl -fsSL --retry 3 --retry-delay 2 -o "$_tmp/deno.zip" "$_base/deno-$_target.zip" \
    || { rm -rf "$_tmp"; fail "could not download deno from $_base/deno-$_target.zip (network, or GitHub is down) — re-run this installer"; }

  # The checksum is published beside the asset. Verifying it costs one request
  # and turns "we downloaded something" into "we downloaded the right thing".
  if curl -fsSL --retry 3 --retry-delay 2 -o "$_tmp/deno.sha256" "$_base/deno-$_target.zip.sha256sum" 2>/dev/null \
     && command -v sha256sum >/dev/null 2>&1; then
    _want=$(awk '{print $1}' "$_tmp/deno.sha256" | head -1)
    _have=$(sha256sum "$_tmp/deno.zip" | awk '{print $1}')
    if [ -n "$_want" ] && [ "$_want" != "$_have" ]; then
      rm -rf "$_tmp"
      fail "the deno download did not match its published checksum — refusing to install it (expected $_want, got $_have)"
    fi
  fi

  mkdir -p "$DENO_INSTALL/bin" || { rm -rf "$_tmp"; fail "could not create $DENO_INSTALL/bin"; }
  perl -MIO::Uncompress::Unzip=unzip -e '
    unzip $ARGV[0] => $ARGV[1], Name => "deno"
      or die "could not extract deno from the archive: $IO::Uncompress::Unzip::UnzipError\n";
  ' "$_tmp/deno.zip" "$DENO_INSTALL/bin/deno" || { rm -rf "$_tmp"; fail "could not extract deno from the download (perl's message is above)"; }
  chmod +x "$DENO_INSTALL/bin/deno" || { rm -rf "$_tmp"; fail "could not make $DENO_INSTALL/bin/deno executable"; }
  rm -rf "$_tmp"
  export PATH="$DENO_INSTALL/bin:$PATH"
  hash -r 2>/dev/null || :
  deno_ok || fail "the deno this installer unpacked does not run: $DENO_INSTALL/bin/deno"
}

install_deno() {
  # The official installer first — it is the canonical path and handles its own
  # future changes. It needs unzip/7z, which is exactly what we may not have.
  if command -v unzip >/dev/null 2>&1 || command -v 7z >/dev/null 2>&1 \
     || command -v 7zz >/dev/null 2>&1; then
    curl -fsSL --retry 3 --retry-delay 2 https://deno.land/install.sh | sh -s -- -y >/dev/null 2>&1 || \
      curl -fsSL --retry 3 --retry-delay 2 https://deno.land/install.sh | sh -s -- -y || return 1
    export PATH="$DENO_INSTALL/bin:$PATH"
    hash -r 2>/dev/null || :
    deno_ok && return 0
    return 1
  fi
  install_deno_no_unzip && return 0
  fail "cannot install deno on this machine: it has no unzip/7z (deno ships as a .zip) and no perl to stand in for one.
  Debian/Ubuntu:  sudo apt install -y unzip
  Fedora/RHEL:    sudo dnf install -y unzip
  Alpine:         sudo apk add unzip
Then re-run this installer."
}

if ! command -v deno >/dev/null 2>&1; then
  info "deno not found — installing (aio needs $MIN_DENO+)"
  install_deno || fail "deno install failed — see https://docs.deno.com/runtime/getting_started/installation/"
  ok "deno $(deno_version) installed"
elif version_ge "$(deno_version)" "$MIN_DENO"; then
  ok "deno $(deno_version)"
else
  HAVE=$(deno_version)
  DENO_BIN=$(command -v deno)
  info "deno $HAVE is older than the $MIN_DENO aio requires — upgrading"
  # `deno upgrade` only works on a deno that OWNS its binary. A version from
  # apt/snap/brew cannot rewrite itself, and its failure message talks about
  # permissions rather than about what to do — so on any failure we install a
  # private deno under $DENO_INSTALL and put it first on PATH. Two attempts,
  # then a refusal that names the exact command; never a silent "close enough".
  if deno upgrade >/dev/null 2>&1 && version_ge "$(deno_version)" "$MIN_DENO"; then
    ok "deno upgraded to $(deno_version)"
  else
    info "that deno cannot upgrade itself ($DENO_BIN) — installing a private one in $DENO_INSTALL"
    install_deno || :
    hash -r 2>/dev/null || :
    if version_ge "$(deno_version)" "$MIN_DENO"; then
      ok "deno $(deno_version) (from $DENO_INSTALL/bin, ahead of $DENO_BIN on PATH)"
      warn "the system deno at $DENO_BIN is still $HAVE — remove it, or keep $DENO_INSTALL/bin first on PATH"
    else
      fail "aio needs deno $MIN_DENO+ and this box has $HAVE, which could not be upgraded.
  Fix it with ONE of:
    deno upgrade                                   (if you installed deno yourself)
    curl -fsSL https://deno.land/install.sh | sh   (installs into ~/.deno)
    sudo snap refresh deno / brew upgrade deno     (if a package manager owns it)
  Then re-run this installer."
    fi
  fi
fi

# ── Install am from the clone (its deno.json supplies the import map) ────
info "installing am..."
deno install -gAf --config "$AIO_HOME/deno.json" -n am "$AIO_HOME/src/am.ts" \
  || fail "installing am failed — the output above says why"

export PATH="$DENO_INSTALL/bin:$AM_ROOT/bin:$PATH"
hash -r 2>/dev/null || :

# Where the shim really landed: deno's install root, not the deno binary's dir.
AM_BIN="$AM_ROOT/bin/am"
[ -x "$AM_BIN" ] || AM_BIN=$(command -v am 2>/dev/null || echo "$AM_ROOT/bin/am")

# `deno install` writes a shim whose body is `exec deno run …` — deno BY NAME.
# So `am` works only where `deno` is already on PATH, and when it isn't the
# failure is `am: 3: exec: deno: not found`: a message about deno, printed by a
# script the user did not write, when they typed `am`. Pinning the interpreter
# to the absolute path we just verified makes `am` independent of PATH — which
# matters most in exactly the situation this installer creates, where deno was
# installed seconds ago into a directory the current shell has never heard of.
DENO_BIN_ABS=$(command -v deno 2>/dev/null || true)
if [ -n "$DENO_BIN_ABS" ] && [ -f "$AM_BIN" ] && grep -q '^exec deno ' "$AM_BIN" 2>/dev/null; then
  _tmp="$AM_BIN.aio-tmp.$$"
  if sed "s|^exec deno |exec \"$DENO_BIN_ABS\" |" "$AM_BIN" > "$_tmp" 2>/dev/null; then
    chmod +x "$_tmp" 2>/dev/null || :
    mv -f "$_tmp" "$AM_BIN" 2>/dev/null || rm -f "$_tmp"
  else
    rm -f "$_tmp"
  fi
fi

# ── PATH, made true rather than suggested ────────────────────────────────
# The old script printed "add it to PATH: …" and exited 0. That is a one-line
# instruction attached to a one-line installer, and it is the difference
# between "aio is installed" and "aio is installed IF you also do this". The
# next terminal has to work, so this writes the line itself — idempotently,
# in a marked block, in every profile the shell might read.
persist_path() {
  # The bin dirs a new shell needs: where `deno install -g` put `am` (AM_ROOT,
  # i.e. DENO_INSTALL_ROOT) and, when it is elsewhere, the deno this installer
  # used (DENO_INSTALL). The line was a constant `$HOME/.deno/bin`, so with
  # DENO_INSTALL_ROOT set `am` landed in a dir no profile ever named — and the
  # check below (then run with THIS process's PATH) still said it worked.
  # Spelled `$HOME/…` when under HOME (the line every earlier install wrote),
  # else the absolute path, escaped for the double quotes it sits in.
  _home_bin="$HOME/.deno/bin"
  _dirs="${AM_ROOT:-$HOME/.deno}/bin"
  if [ "${DENO_INSTALL:-$HOME/.deno}/bin" != "$_dirs" ]; then
    _dirs="$_dirs
${DENO_INSTALL:-$HOME/.deno}/bin"
  fi
  _spell() { # _spell <dir> — the dir as a profile line writes it
    case "$1" in
      "$HOME"/*) printf '$HOME/%s' "$(printf '%s' "${1#"$HOME"/}" | sed 's/[\\"$`]/\\&/g')" ;;
      *) printf '%s' "$1" | sed 's/[\\"$`]/\\&/g' ;;
    esac
  }
  _mentions() { # _mentions <rc> <dir> — the rc already puts <dir> on PATH
    [ -f "$1" ] || return 1
    # `.deno/bin` anywhere, as before, for the default dir (a hand-written
    # `~/.deno/bin` line counts); the exact spelling or path for any other.
    if [ "$2" = "$_home_bin" ]; then grep -qF '.deno/bin' "$1" 2>/dev/null; return; fi
    grep -qF "$(_spell "$2")" "$1" 2>/dev/null || grep -qF "$2" "$1" 2>/dev/null
  }
  _lineof() { # _lineof <dirs…newline-separated> — the PATH line for them
    _l=""
    _ifs=$IFS; IFS='
'
    for _d in $1; do _l="$_l$(_spell "$_d"):"; done
    IFS=$_ifs
    printf 'export PATH="%s$PATH"  # aio' "$_l"
  }

  # Which files get CREATED depends on the shell that will actually be opened
  # next, not on what happens to exist. This is where macOS was broken:
  #
  #   • macOS has defaulted to ZSH since Catalina, and ships NO ~/.zshrc — so
  #     the "only touch it if it exists" rule skipped every zsh file;
  #   • ~/.profile was created, and zsh NEVER reads it (a login zsh reads
  #     /etc/zprofile → ~/.zprofile → ~/.zshrc; .profile is sh/bash only);
  #   • the verification below runs `sh -lc`, which DOES read ~/.profile — so
  #     the installer said "am works in a new shell too" and the user's next
  #     Terminal had no `am` at all. A check that passes in a shell the user
  #     does not use is worse than no check.
  #
  # So: `.profile` always (sh/bash login), and when the login shell is zsh —
  # or we are on Darwin, where it is the default even if $SHELL is unset in
  # this process — `~/.zprofile` is created too. Files that already exist are
  # always updated, whatever the shell.
  # NEWLINE-separated, read back with IFS set to a newline. The list used to be
  # space-separated and iterated unquoted, so a `$HOME` containing a space was
  # split into several paths: `/home/John Doe/.profile` became `/home/John` and
  # `Doe/.profile`, the real profile was never written, and the PATH line landed
  # in stray files in the current directory. Space is the one separator a path
  # may contain.
  _nl='
'
  _targets="$HOME/.profile"
  case "${SHELL:-}" in *zsh) _zsh=1 ;; *) _zsh=0 ;; esac
  # if/else, not `[ … ] && x=1`: under `set -e` an AND-list whose test fails IS
  # a failing command, and this one sits one edit away from being last.
  if [ "$(uname -s 2>/dev/null || echo other)" = "Darwin" ]; then _zsh=1; fi
  if [ "$_zsh" = 1 ]; then _targets="$_targets$_nl$HOME/.zprofile"; fi
  for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.zprofile"; do
    [ -f "$rc" ] || continue
    case "$_nl$_targets$_nl" in *"$_nl$rc$_nl"*) continue ;; esac
    _targets="$_targets$_nl$rc"
  done

  _oldifs=$IFS
  IFS=$_nl
  # noglob, so a `$HOME` containing `*`/`?`/`[` stays one literal path.
  case $- in *f*) _noglob=0 ;; *) _noglob=1; set -f ;; esac
  # The WHOLE line, for the message a failed check prints.
  PERSIST_LINE=$(_lineof "$_dirs")
  for rc in $_targets; do
    _missing=""
    for _d in $_dirs; do
      if ! _mentions "$rc" "$_d"; then _missing="$_missing$_d$_nl"; fi
    done
    [ -n "$_missing" ] || continue
    IFS=$_oldifs
    # Recorded as persisted only when the append WORKED: a read-only or
    # root-owned profile used to be listed as "added PATH to" all the same.
    if printf '\n%s\n' "$(_lineof "$_missing")" >> "$rc" 2>/dev/null; then
      _persisted="${_persisted:-}$rc "
    else
      _persist_failed="${_persist_failed:-}$rc "
    fi
    IFS=$_nl
  done
  IFS=$_oldifs
  if [ "$_noglob" = 1 ]; then set +f; fi
}
persist_path

# An installed file is not an installed TOOL. This used to accept `am version`
# failing (`|| echo am`), so a broken install printed a cheerful line and the
# next command was the one that told the truth.
# `am version`, not `am --version`: this installer is fetched from the BRANCH
# while the framework it installs is the last TAG, so the two are never
# guaranteed to be the same age. Verifying with a spelling that only exists on
# the newer side makes the published one-liner fail against the release it just
# installed — which is the exact drift this check is supposed to catch, aimed
# at the wrong target. `am version` has existed the whole time.
am_says_version() { # am_says_version <cmd…>
  "$@" version 2>/dev/null | head -1 || return 1
}
AM_VERSION=""
if command -v am >/dev/null 2>&1; then
  AM_VERSION=$(am_says_version am) || AM_VERSION=""
fi
if [ -z "$AM_VERSION" ] && [ -x "$AM_BIN" ]; then
  AM_VERSION=$(am_says_version "$AM_BIN") || AM_VERSION=""
fi
if [ -n "$AM_VERSION" ]; then
  ok "am installed: $AM_VERSION"
else
  [ -x "$AM_BIN" ] || fail "am did not install — expected $AM_BIN"
  fail "am is installed at $AM_BIN but does not run:
$("$AM_BIN" version 2>&1 | head -3)"
fi

# …and it has to work in the shell the user opens NEXT, not just in this one.
# `sh -lc` is the login shell that reads ~/.profile — the check that would have
# caught "works in the installer, missing in the terminal".
# …and in the user's OWN login shell, which on macOS is zsh and does not read
# the file `sh -lc` just proved. Both are checked when both exist.
# A CLEAN environment, as a new terminal starts: `env -i` with HOME and the
# system PATH only. The login shell used to inherit THIS process's PATH — which
# this script had just extended with $AM_ROOT/bin — so on any system whose
# /etc/profile does not reset PATH the check passed whatever the profiles said
# (measured: DENO_INSTALL_ROOT set, ~/.profile naming only ~/.deno/bin, "am
# works in a new shell too", and no am in the next terminal). DENO_DIR is the
# one variable carried: it is where am's modules are cached, not how it is found.
# The shell by absolute path: zsh may live outside /usr/bin:/bin (Homebrew).
in_new_shell() { # in_new_shell <path-to-sh|zsh> — the am check, as a new login shell
  if [ -n "${DENO_DIR:-}" ]; then
    env -i HOME="$HOME" PATH=/usr/bin:/bin DENO_DIR="$DENO_DIR" "$1" -lc \
      'command -v am >/dev/null 2>&1 && am version >/dev/null 2>&1' 2>/dev/null
  else
    env -i HOME="$HOME" PATH=/usr/bin:/bin "$1" -lc \
      'command -v am >/dev/null 2>&1 && am version >/dev/null 2>&1' 2>/dev/null
  fi
}
_newshell_ok=1
in_new_shell "$(command -v sh)" || _newshell_ok=0
case "${SHELL:-}" in
  *zsh)
    if command -v zsh >/dev/null 2>&1; then
      in_new_shell "$(command -v zsh)" || _newshell_ok=0
    fi
    ;;
esac
if [ "$_newshell_ok" = 1 ]; then
  ok "am works in a new shell too"
else
  # Said, with the exact line: the next terminal is where this would surface,
  # as "am: command not found", far from the install that caused it.
  warn "am works in THIS shell, but a NEW terminal does not find it${_persisted:+ (PATH line added to: ${_persisted})}${_persist_failed:+ (could NOT write: ${_persist_failed})}"
  printf "${bold}  Add this line to your shell profile${reset} (~/.profile, ~/.zprofile or ~/.bashrc — whichever your terminal reads):\n"
  printf "    %s\n" "$PERSIST_LINE"
fi

printf "\n${bold}Next:${reset}\n"
printf "  am create my-app   ${dim}# scaffold a new aio app (points at %s)${reset}\n" "$AIO_HOME"
printf "  cd my-app && deno task dev\n"

}

main "$@"
