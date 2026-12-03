# Security

XINHU 数字中枢 is a local-first DSH tool backend. It binds only to `127.0.0.1` and is not designed to be exposed to the public internet.

- Do not commit `data/`, `config.json`, credentials, tokens, chat keys, manuscripts, papers, or personal memories.
- The plugin captures DSH user/assistant text into a local workspace-scoped archive when `captureChat` is true; it never uploads it.
- The chat API key is encrypted at rest with a local random key and never returned to the browser.
- Use GitHub Issues for non-sensitive reports. Do not paste live credentials or private text into reports.
- The DSH plugin auto-update accepts only GitHub Release assets matching `XINHU-Hub-*.zip` with a GitHub SHA256 digest; failed starts roll back.
