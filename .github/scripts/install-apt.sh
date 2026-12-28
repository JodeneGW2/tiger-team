#!/bin/sh
# Install Ubuntu packages from a cached directory. Ask the Ubuntu servers only
# when the directory is empty or its packages do not install.
# Usage: install-apt.sh <directory> <package>...
set -eu
dir=$1
shift

if ls "$dir"/*.deb >/dev/null 2>&1; then
  if sudo dpkg --install --refuse-downgrade "$dir"/*.deb && dpkg --status "$@" >/dev/null; then exit 0; fi
  echo "::warning::The cached packages did not install. Download them again."
  rm -f "$dir"/*.deb
fi

mkdir -p "$dir/partial"
sudo apt-get update -q
sudo apt-get install -y -q --fix-broken --no-install-recommends -o Dir::Cache::archives="$dir" -o APT::Keep-Downloaded-Packages=true "$@"
sudo rm -rf "$dir/partial" "$dir/lock"
sudo chown -R "$(id -u)" "$dir"
