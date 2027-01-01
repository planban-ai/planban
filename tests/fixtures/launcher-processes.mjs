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
children.spawn = () => {
  console.error("spawn");
  return Object.assign(new EventEmitter(), {
    pid: 456, exitCode: null, signalCode: null,
    kill: (signal) => process.kill(456, signal),
    unref() {},
  });
};
net.createConnection = () => {
  const socket = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
  queueMicrotask(() => socket.emit("error", new Error("closed")));
  return socket;
};
syncBuiltinESMExports();
