# Lessons

- Give local service checks a deadline through the last body read. A timeout proves neither that a board is missing nor that a listener needs replacing.
- Share board selection across entry points and carry timeout results through launcher recovery. Give both startup checks one deadline so slow responses can finish without extending the wait.
- Pass the caller deadline through process boundaries and check it before each side effect. Only a broken web app warrants replacement. A board refusal or a slow read does not.
- Keep per-launch limits in launcher arguments. A server can forward inherited settings to the next launch after an update.
