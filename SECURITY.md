# Security

XINHU 数字中枢 is a local-first application. It binds only to `127.0.0.1` and is not designed to be exposed to the public internet or placed behind a reverse proxy.

- Do not commit `data/`, `config.json`, credentials, tokens, or personal memories.
- Use GitHub Issues for non-sensitive security reports. Do not include live credentials or private file contents.
- The DSH plugin auto-update accepts only GitHub Release assets that match `XINHU-Hub-*.zip`, include a GitHub SHA256 digest, and pass verification. Failed starts roll back.
- If you expose the port publicly, you are outside the supported security model.
