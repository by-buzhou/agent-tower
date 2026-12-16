import fs from "node:fs";
import path from "node:path";

export const resolveNodeBinary = (file, ...args) => () => ({
  command: process.execPath, prefixArgs: [file, ...args], resolvedPath: file, env: {},
});

// handlerBody runs once per frame. Return to suppress the default handshake or
// reply directly. Replies to reverse requests and notifications never auto-ack.
export function writeFakeRpcScript(dir, name, handlerBody, setup = "") {
  const file = path.join(dir, name + ".cjs");
  fs.writeFileSync(file, String.raw`
const fs = require("node:fs");
const args = process.argv.slice(2);
const send = frame => console.log(JSON.stringify(state.jsonrpc ? { jsonrpc: "2.0", ...frame } : frame));
const notify = (method, params) => send({ method, params });
const update = (sessionId, update) => notify("session/update", { sessionId, update });
const state = {};
${setup}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const frame = JSON.parse(line);
  state.jsonrpc = frame.jsonrpc === "2.0";
  const { id, method, params = {} } = frame;
  const reply = (result = {}) => send({ id, result });
  const fail = (message, code = -32603, data) => send({ id, error: { code, message, data } });
  ${handlerBody}
  if (id == null || !method) return;
  switch (method) {
    case "initialize": return reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
    case "thread/start": case "thread/resume": return reply({ thread: { id: params.threadId || "t" } });
    case "turn/start": return reply({ turn: { id: "u" } });
    case "session/create": case "session/new": case "session/resume": case "session/load":
      return reply({ sessionId: params.sessionId || "s" });
    case "session/set_config_option": return reply({ configOptions: [{ id: params.configId, currentValue: params.value }] });
    case "session/setMode": return reply({ session: { mode: params.mode } });
    default: reply();
  }
});
`);
  return file;
}
