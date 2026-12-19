#!/usr/bin/env bash
set -euo pipefail
umask 077
source "$(dirname "$0")/lib/common.sh"

src="$WORKING_FOLDER/../host-services/model-gateway"
config="$HOME/.config/model-gateway"
lib="$HOME/.local/lib/model-gateway"
units="$HOME/.config/systemd/user"
install -d -m 700 "$config" "$lib"
mkdir -p "$units"
if [[ ! -e "$config/.env" && ! -L "$config/.env" ]]; then
  install -m 600 "$src/.env.example" "$config/.env"
fi
if check_flag installed && cmp -s "$src/gateway.mjs" "$lib/gateway.mjs" &&
   cmp -s "$src/messages.mjs" "$lib/messages.mjs" &&
   cmp -s "$src/model-gateway.service" "$units/model-gateway.service"; then
  echo "Model gateway files are current."
  exit 0
fi
install -m 600 "$src/gateway.mjs" "$src/messages.mjs" "$lib/"
install -m 600 "$src/model-gateway.service" "$units/"
set_flag installed
echo "Files installed. Configure the private environment before enabling the user unit."
