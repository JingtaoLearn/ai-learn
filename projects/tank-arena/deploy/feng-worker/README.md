# Feng-Learn Remote Compute Worker

Stateless pull-based worker for offloading heavy Tank Arena tournaments (`> 8` matches by default) whenever `feng-learn` is powered on.

## Behavior

- **Light tournaments (`<= 8` matches)**: Always run locally on `ailearn` (never touch `feng-learn`).
- **Heavy tournaments (`> 8` matches)**:
  - If `feng-learn` has sent a heartbeat within the last 35 seconds, `ailearn` routes the tournament to `feng-learn` (`computeTarget: "feng-learn"`).
  - If `feng-learn` is powered off or goes offline mid-tournament, `ailearn` automatically runs or resumes the remaining unplayed matches locally without losing already-saved matches.

## Setup on `feng-learn` (once online)

```bash
# 1. Sync built project to ~/tank-arena-worker (or clone repo and npm ci && npm run build:server)
mkdir -p ~/.config/systemd/user
cp deploy/feng-worker/tank-arena-worker.service ~/.config/systemd/user/

# 2. Optional shared token (must match COMPUTE_WORKER_TOKEN on ailearn if configured)
# echo "COMPUTE_WORKER_TOKEN=..." > ~/tank-arena-worker/.env

# 3. Enable and start user service
systemctl --user daemon-reload
systemctl --user enable --now tank-arena-worker.service
systemctl --user status tank-arena-worker.service
```
