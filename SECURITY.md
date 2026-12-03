# Security

XINHU 数字中枢 is a local-first application. It binds only to `127.0.0.1` and is not designed to be exposed to the public internet or placed behind a reverse proxy.

- Do not commit `data/`, `config.json`, credentials, tokens, chat keys, manuscripts, paper PDFs, or personal memories.
- Chat and manuscript citations are opt-in: no model call happens without a saved key.
- The chat API key is encrypted at rest with a local random key and never returned to the browser.
- Use GitHub Issues for non-sensitive reports. Do not paste live credentials or private manuscript text into reports.
- The DSH plugin auto-update accepts only GitHub Release assets matching `XINHU-Hub-*.zip` with a GitHub SHA256 digest; failed starts roll back.
