#!/bin/sh
# Installs or updates yt-dlp, which video imports use to download videos. It stops working
# when the platforms change, so install.sh runs this weekly from a systemd timer, and the
# "-video" Docker image runs it at startup and then weekly.
#
#   update-yt-dlp.sh [folder]     (default: /opt/nammet-tools)
#
# Downloads the official release from GitHub and only puts it in place if it matches the
# release's published SHA-256 checksum and runs. Otherwise the copy already there stays.
# Set CHECK_USER to try the new copy as that user instead of as root.
set -eu

DIR=${1:-/opt/nammet-tools}
RELEASES=https://github.com/yt-dlp/yt-dlp/releases

die() { echo "update-yt-dlp: $*" >&2; exit 1; }

libc=linux
if ls /lib/ld-musl-* >/dev/null 2>&1; then libc=musllinux; fi
case "$(uname -m)" in
  x86_64|amd64) ASSET=yt-dlp_$libc ;;
  aarch64|arm64) ASSET=yt-dlp_${libc}_aarch64 ;;
  *) die "yt-dlp has no build for $(uname -m)" ;;
esac

# curl on a normal server, busybox wget in the Docker image
fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 --proto '=https' -o "$2" "$1"
  else wget -q -O "$2" "$1"; fi
}

[ -d "$DIR" ] || die "$DIR doesn't exist"
TMP=$(mktemp -d "$DIR/.update.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
chmod 0755 "$TMP"

fetch "$RELEASES/latest/download/SHA2-256SUMS" "$TMP/sums" || die "couldn't download the checksums"
want=$(awk -v f="$ASSET" '$2 == f { print $1 }' "$TMP/sums")
[ "${#want}" -eq 64 ] || die "the release has no checksum for $ASSET"

checksum() { sha256sum "$1" | cut -d ' ' -f 1; }
if [ -f "$DIR/yt-dlp" ] && [ "$(checksum "$DIR/yt-dlp")" = "$want" ]; then
  echo "update-yt-dlp: already up to date"
  exit 0
fi

fetch "$RELEASES/latest/download/$ASSET" "$TMP/yt-dlp" || die "couldn't download $ASSET"
[ "$(checksum "$TMP/yt-dlp")" = "$want" ] || die "$ASSET doesn't match its published checksum; keeping the current copy"
chmod 0755 "$TMP/yt-dlp"

if [ -n "${CHECK_USER:-}" ] && command -v runuser >/dev/null 2>&1; then
  version=$(runuser -u "$CHECK_USER" -- "$TMP/yt-dlp" --ignore-config --version) || die "the new copy doesn't run; keeping the current one"
elif [ -n "${CHECK_USER:-}" ] && command -v su-exec >/dev/null 2>&1; then
  version=$(su-exec "$CHECK_USER" "$TMP/yt-dlp" --ignore-config --version) || die "the new copy doesn't run; keeping the current one"
else
  version=$("$TMP/yt-dlp" --ignore-config --version) || die "the new copy doesn't run; keeping the current one"
fi
mv -f "$TMP/yt-dlp" "$DIR/yt-dlp"
echo "update-yt-dlp: installed $version"
