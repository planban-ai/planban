// Run only in the launcher subprocess. Keep HTTP real but simulate an empty
// port before startup and after the old listener receives SIGTERM.
import children from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

if (process.argv[1]?.endsWith("launch-planban.mjs") && process.env.TEST_CLOCK_SHIFT) {
  const now = Date.now;
  Date.now = () => now() + Number(process.env.TEST_CLOCK_SHIFT);
}
children.spawnSync = (command) => {
  console.error("lookup", command);
  const delay = Number(process.env.TEST_LOOKUP_DELAY);
  if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  return { status: 0, stdout: "123\n" };
};
process.kill = (pid, signal) => console.error("stop", pid, signal);
const spawn = children.spawn;
children.spawn = (command, args, options) => {
  // Fast open can invoke the actual launcher, which needs these same stubs.
  if (command === process.execPath && args[0].endsWith("launch-planban.mjs")) {
    const capture = process.env.TEST_RESTART === "1";
    const launcher = spawn(command, ["--import", import.meta.url, ...args], capture
      ? { ...options, stdio: [...options.stdio, "ipc"] }
      : options);
    if (capture) launcher.on("message", message => process.send(message));
    // Observe late actions even if fast open releases the child handles.
    launcher.unref = () => {};
    launcher.kill = () => { console.error("stop launcher"); return true; };
    launcher.once("close", () => console.error("launcher closed"));
    launcher.stderr?.pipe(process.stderr, { end: false });
    return launcher;
  }
  if (args[1] === "serve" && process.env.TEST_RESTART === "1") {
    process.send?.({ env: options.env ?? process.env, args });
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
