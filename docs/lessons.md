# Lessons

- Give local service checks a deadline through the last body read. A timeout proves neither that a board is missing nor that a listener needs replacing.
- Share board selection across entry points and carry timeout results through launcher recovery. Give both startup checks one deadline so slow responses can finish without extending the wait.
