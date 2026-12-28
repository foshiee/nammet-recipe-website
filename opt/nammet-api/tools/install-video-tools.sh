#!/usr/bin/env bash
# Installs or updates the optional video tools: ffmpeg, whisper.cpp with its speech model,
# and yt-dlp with a weekly update. install.sh --video-tools runs this; so can you, as root:
#
#   install-video-tools.sh            install or update
#   install-video-tools.sh --remove   take them out again (distro packages stay)
#
# The service finds the tools by itself, so it doesn't need a restart.
set -euo pipefail

TOOLS=/opt/nammet-tools
UNITS=/etc/systemd/system
HERE=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)

# Pinned. A tag could be moved, so the commit is checked as well.
WHISPER_TAG=v1.9.6
WHISPER_COMMIT=96ec4d9823e9d0211944172da35f9f29134af990
# whisper.cpp's "small" multilingual model, compressed. The Dockerfile has the same checksum.
MODEL_URL=https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin
MODEL_SHA256=ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb

die() { echo "install-video-tools: $*" >&2; exit 1; }
note() { echo "    $*"; }

[ "$(id -u)" -eq 0 ] || die "run this as root"

if [ "${1:-}" = --remove ]; then
  systemctl disable --now --quiet nammet-yt-dlp.timer 2>/dev/null || true
  rm -f "$UNITS/nammet-yt-dlp.timer" "$UNITS/nammet-yt-dlp.service"
  systemctl daemon-reload
  rm -rf "$TOOLS"
  note "Removed the video tools. Packages such as ffmpeg were left installed."
  exit 0
fi

# shellcheck disable=SC1091
OS=$(. /etc/os-release && echo "${ID:-} ${ID_LIKE:-}")
# shellcheck disable=SC1091
MAJOR=$(. /etc/os-release && echo "${VERSION_ID%%.*}")
case " $OS " in
  *" rhel "*|*" centos "*) FAMILY=rhel ;;
  *" fedora "*) FAMILY=fedora ;;
  *" debian "*|*" ubuntu "*) FAMILY=debian ;;
  *) die "unsupported distro ($OS)" ;;
esac

# Only what's needed: the recommended extras for ffmpeg include much of a desktop
dnf_install() { dnf -y -q --setopt=install_weak_deps=False install "$@" >/dev/null; }
apt_install() { apt-get -y -qq --no-install-recommends install "$@" >/dev/null; }

### ffmpeg

# The RHEL family's own ffmpeg-free can't read the pictures in H.264 or HEVC, which is what
# phones and most platforms use, so there the full one comes from RPM Fusion.
ffmpeg_ok() {
  local decoders
  decoders=$(ffmpeg -hide_banner -decoders 2>/dev/null) || return 1
  grep -q ' h264 ' <<< "$decoders" && grep -q ' hevc ' <<< "$decoders" && command -v ffprobe >/dev/null
}

if ffmpeg_ok; then
  note "ffmpeg: already installed"
else
  note "Installing ffmpeg"
  case "$FAMILY" in
    debian)
      export DEBIAN_FRONTEND=noninteractive
      apt-get -qq update
      apt_install ffmpeg ;;
    rhel)
      note "(from RPM Fusion, which also needs the EPEL and CRB repositories)"
      rpm -q epel-release >/dev/null 2>&1 || dnf_install epel-release 2>/dev/null \
        || dnf_install "https://dl.fedoraproject.org/pub/epel/epel-release-latest-$MAJOR.noarch.rpm"
      dnf_install dnf-plugins-core # crb needs it
      /usr/bin/crb enable >/dev/null
      dnf_install "https://mirrors.rpmfusion.org/free/el/rpmfusion-free-release-$MAJOR.noarch.rpm"
      dnf_install ffmpeg --allowerasing ;;
    fedora)
      note "(from RPM Fusion)"
      dnf_install "https://mirrors.rpmfusion.org/free/fedora/rpmfusion-free-release-$MAJOR.noarch.rpm"
      dnf_install ffmpeg --allowerasing ;;
  esac
  ffmpeg_ok || die "the ffmpeg that was installed can't read H.264 and HEVC video"
fi

install -d -m 0755 -o root -g root "$TOOLS"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

### whisper.cpp

if [ -x "$TOOLS/whisper-cli" ] && [ "$(cat "$TOOLS/whisper-version" 2>/dev/null)" = "$WHISPER_COMMIT" ]; then
  note "whisper.cpp: already $WHISPER_TAG"
else
  note "Building whisper.cpp $WHISPER_TAG (a few minutes)"
  if [ "$FAMILY" = debian ]; then
    apt_install cmake g++ make git ca-certificates
  else
    dnf_install cmake gcc-c++ make git-core
  fi
  git -c advice.detachedHead=false clone -q --depth 1 --branch "$WHISPER_TAG" https://github.com/ggml-org/whisper.cpp.git "$WORK/whisper"
  [ "$(git -C "$WORK/whisper" rev-parse HEAD)" = "$WHISPER_COMMIT" ] || die "whisper.cpp $WHISPER_TAG isn't the expected commit"
  if ! { cmake -S "$WORK/whisper" -B "$WORK/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
           -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
         && cmake --build "$WORK/build" --target whisper-cli -j "$(nproc)"; } > "$WORK/build.log" 2>&1; then
    tail -n 20 "$WORK/build.log" >&2
    die "whisper.cpp didn't build"
  fi
  install -m 0755 "$WORK/build/bin/whisper-cli" "$TOOLS/whisper-cli"
  echo "$WHISPER_COMMIT" > "$TOOLS/whisper-version"
fi

### Speech model

matches() { [ -f "$1" ] && [ "$(sha256sum "$1" | cut -d ' ' -f 1)" = "$MODEL_SHA256" ]; }
if matches "$TOOLS/whisper-model.bin"; then
  note "Speech model: already there"
else
  note "Downloading the speech model (190 MB)"
  # -C - carries on where a dropped connection stopped
  for try in 1 2 3 4 5; do
    curl -fsSL --http1.1 -C - -o "$WORK/model.bin" "$MODEL_URL" && break
    [ "$try" -lt 5 ] || die "couldn't download the speech model"
    sleep 2
  done
  matches "$WORK/model.bin" || die "the speech model doesn't match its checksum"
  install -m 0644 "$WORK/model.bin" "$TOOLS/whisper-model.bin"
fi

### yt-dlp and its weekly update

CHECK_USER=nammet sh "$HERE/update-yt-dlp.sh" "$TOOLS" | sed 's/^/    /'
if command -v restorecon >/dev/null; then restorecon -R "$TOOLS"; fi

cat > "$UNITS/nammet-yt-dlp.service" <<'EOF'
# Written by install-video-tools.sh
[Unit]
Description=Update yt-dlp for nammet's video imports
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Environment=CHECK_USER=nammet
ExecStart=/bin/sh /opt/nammet-api/tools/update-yt-dlp.sh /opt/nammet-tools
ProtectSystem=strict
ReadWritePaths=/opt/nammet-tools
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true
EOF
cat > "$UNITS/nammet-yt-dlp.timer" <<'EOF'
# Written by install-video-tools.sh
[Unit]
Description=Weekly yt-dlp update for nammet

[Timer]
OnCalendar=weekly
RandomizedDelaySec=12h
Persistent=true

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now --quiet nammet-yt-dlp.timer
note "yt-dlp updates itself weekly (nammet-yt-dlp.timer)"
