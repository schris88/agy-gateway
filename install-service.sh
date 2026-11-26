#!/usr/bin/env bash
set -e

echo "========================================================"
echo " 🍓 AGY WhatsApp Gateway - Raspberry Pi & Linux Installer"
echo "========================================================"

# 1. Check Node.js installation
if ! command -v node &> /dev/null; then
    echo "❌ Node.js is not installed! Installing Node.js..."
    curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
    sudo apt-get install -y nodejs
fi

echo "✅ Node.js version: $(node -v)"
echo "✅ npm version: $(npm -v)"

# 2. Check & Install System Audio Dependencies (flac, ffmpeg, python3-pip)
echo "🎙️ Checking system audio dependencies (flac, ffmpeg)..."
if command -v apt-get &> /dev/null; then
    sudo apt-get update -qq && sudo apt-get install -y ffmpeg flac python3-pip
fi

# 3. Check agy CLI
if ! command -v agy &> /dev/null && [ ! -f "$HOME/.local/bin/agy" ]; then
    echo "⚠️ WARNING: 'agy' binary was not found in PATH or ~/.local/bin/agy."
    echo "   Ensure Antigravity AGY CLI is installed and configured."
fi

# 4. Configure .env Security Whitelist
if [ ! -f ".env" ]; then
    echo ""
    echo "🔒 Security Configuration:"
    read -p "Enter allowed external phone numbers (comma-separated, e.g. 4917643318140, or press Enter for Self-Chat only — avoid '*' unless intentionally public): " USER_NUM
    ALLOWED="${USER_NUM:-}"
    cat <<EOF > .env
AGY_BIN_PATH=$HOME/.local/bin/agy
WHATSAPP_ALLOW_SELF=true
WHATSAPP_ALLOW_GROUPS=false
WHATSAPP_ALLOWED_NUMBERS=${ALLOWED}
PORT=3000
AUTH_DIR=./auth_info_baileys
LOG_LEVEL=info
EOF
    echo "✅ Created .env with WHATSAPP_ALLOWED_NUMBERS=${ALLOWED:-<self-chat only>}"
fi

# 5. Link CLI binary globally
echo "🔗 Linking agy-gateway CLI command..."
sudo npm link || npm link

# 6. Systemd Service setup (Linux only)
if [ -d "/etc/systemd/system" ]; then
    echo "⚙️ Configuring systemd service for 24/7 background operation..."
    SERVICE_PATH="/etc/systemd/system/agy-gateway.service"
    CURRENT_DIR="$(pwd)"
    CURRENT_USER="$(whoami)"
    NODE_BIN="$(which node)"

    cat <<EOF | sudo tee $SERVICE_PATH > /dev/null
[Unit]
Description=AGY Antigravity WhatsApp Gateway Daemon
After=network.target network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${CURRENT_USER}
WorkingDirectory=${CURRENT_DIR}
ExecStart=${NODE_BIN} ${CURRENT_DIR}/index.js
Restart=always
RestartSec=10s
Environment=NODE_ENV=production
EnvironmentFile=${CURRENT_DIR}/.env

LimitNOFILE=65536
StandardOutput=journal
StandardError=journal
SyslogIdentifier=agy-gateway

[Install]
WantedBy=multi-user.target
EOF

    sudo systemctl daemon-reload
    sudo systemctl enable agy-gateway.service
    echo "✅ Systemd service installed & enabled!"
    echo ""
    echo "Start the 24/7 background service with:"
    echo "  sudo systemctl start agy-gateway"
    echo "Check logs with:"
    echo "  sudo journalctl -u agy-gateway -f"
else
    echo "ℹ️ Non-systemd system detected (macOS / Docker)."
    echo "You can run the gateway using:"
    echo "  npm start"
    echo "Or run via PM2:"
    echo "  npx pm2 start index.js --name agy-gateway"
fi

echo ""
echo "========================================================"
echo "🎉 Installation complete!"
echo "Run 'npm start' or 'sudo systemctl start agy-gateway' to launch."
echo "========================================================"
