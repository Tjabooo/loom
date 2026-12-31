#!/bin/sh
# Installs loom for this user from this folder: command, icon, launcher entry and service. Run it again after `git pull`.
#   ./install.sh [--target some-session.target]     tie the service to a session target instead of the login
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
target=default.target; bind=
[ "${1:-}" = --target ] && { target=$2; bind="PartOf=$2\\nAfter=$2"; }
node=$(command -v node) || { echo "loom needs Node.js 22 or newer" >&2; exit 1; }
[ "$("$node" -p 'parseInt(process.versions.node)')" -ge 22 ] || { echo "loom needs Node.js 22 or newer" >&2; exit 1; }
command -v claude >/dev/null || [ -x "$HOME/.local/bin/claude" ] || echo "note: Claude Code (claude) was not found; loom needs it to run threads" >&2
data=${XDG_DATA_HOME:-$HOME/.local/share}; units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
mkdir -p "$HOME/.local/bin" "$data/applications" "$data/icons/hicolor/scalable/apps" "$units"
ln -sfn "$dir/bin/loom" "$HOME/.local/bin/loom"
cp "$dir/public/icon.svg" "$data/icons/hicolor/scalable/apps/loom.svg"
cat > "$data/applications/loom.desktop" <<D
[Desktop Entry]
Type=Application
Name=loom
Comment=Workspace for Claude Code
Exec=$node $dir/bin/loom open
Icon=loom
Categories=Development;
StartupWMClass=chrome-127.0.0.1__enter-Default
D
sed -e "s|@NODE@|$node|; s|@DIR@|$dir|; s|@TARGET@|$target|; s|@BIND@|$bind|" "$dir/systemd/loom.service.in" > "$units/loom.service"
systemctl --user daemon-reload
systemctl --user enable loom.service
systemctl --user restart loom.service
echo "loom is running. Open it from your launcher, or with: loom"
