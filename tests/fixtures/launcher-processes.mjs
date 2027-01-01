// Run only in the launcher subprocess. Keep HTTP real but simulate an empty
// port before startup and after the old listener receives SIGTERM.
import children from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

children.spawnSync = (command) => {
  console.error("lookup", command);
  return { status: 0, stdout: "123\n" };
};
process.kill = (pid, signal) => console.error("stop", pid, signal);
const spawn = children.spawn;
children.spawn = (command, args, options) => {
  // Fast open can invoke the actual launcher, which needs these same stubs.
  if (command === process.execPath && args[0].endsWith("launch-planban.mjs")) {
    const launcher = spawn(command, ["--import", import.meta.url, ...args], options);
    launcher.stderr.pipe(process.stderr, { end: false });
    return launcher;
  }
  console.error("spawn");
  return Object.assign(new EventEmitter(), {
    pid: 456, exitCode: null, signalCode: null,
    kill: (signal) => process.kill(456, signal),
    unref() {},
  });
};
net.createConnection = () => {
  const socket = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
  queueMicrotask(() => process.env.TEST_PORT_OPEN
    ? socket.emit("connect")
    : socket.emit("error", new Error("closed")));
  return socket;
};
syncBuiltinESMExports();
