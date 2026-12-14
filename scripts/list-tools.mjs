/** Start the server at `entry` over stdio and resolve with the names of its tools. */
export function listTools(spawn, entry) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry]);
    let out = "";
    const stop = (fn, value) => {
      clearTimeout(timer);
      child.kill();
      fn(value);
    };
    const timer = setTimeout(() => stop(reject, new Error(`no tool list from ${entry} after 15s`)), 15_000);
    const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
    child.on("error", (err) => stop(reject, err));
    child.on("exit", (code) => code && stop(reject, new Error(`${entry} exited with code ${code}`)));
    child.stdout.on("data", (d) => {
      out += d;
      for (const line of out.split("\n").slice(0, -1)) {
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        }
        if (msg.id === 2) return stop(resolve, msg.result.tools.map((t) => t.name));
      }
      out = out.slice(out.lastIndexOf("\n") + 1);
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
  });
}
