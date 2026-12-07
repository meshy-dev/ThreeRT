// ThreeRT shell: the dev client, evaluated before the app on a dev server's page.
// - console output and uncaught errors go to the terminal running `threert dev`;
// - the server says "reload" when a file changed: the page reloads (the bundle is fetched again);
// - an error that stops the app shows on the phone (error.js) until the next reload.
(() => {
  const g = globalThis;
  g.__threertDev = true;
  const url = new g.URL("__threert/ws", g.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  let ws = null, queue = [], backoff = 500;
  const send = (m) => {
    const s = JSON.stringify(m);
    if (ws && ws.readyState === 1) ws.send(s);
    else if (queue.length < 500) queue.push(s);
  };
  const fmt = (v) => {
    if (typeof v === "string") return v;
    if (v instanceof Error) return v.stack ? `${v.message}\n${v.stack}` : String(v);
    try { return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x)); } catch { return String(v); }
  };
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = g.console[level].bind(g.console);
    g.console[level] = (...args) => { orig(...args); send({ t: "log", level, text: args.map(fmt).join(" ") }); };
  }
  g.addEventListener("error", (e) => send({ t: "error", text: String(e.message ?? e.error ?? "error"), stack: e.error && e.error.stack }));
  g.addEventListener("unhandledrejection", (e) => send({ t: "error", text: "Unhandled rejection: " + fmt(e.reason) }));
  const connect = () => {
    ws = new g.WebSocket(url.href);
    ws.onopen = () => {
      backoff = 500;
      ws.send(JSON.stringify({ t: "hello", ua: g.navigator.userAgent, width: g.innerWidth, height: g.innerHeight, dpr: g.devicePixelRatio }));
      for (const s of queue) ws.send(s);
      queue = [];
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === "reload") g.location.reload();
    };
    ws.onclose = () => { ws = null; g.setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 5000); };
    ws.onerror = () => {};
  };
  connect();
  const show = g.__threertShowError;
  if (show) g.__threertShowError = (msg) => { send({ t: "error", text: String(msg) }); return show(msg); };
})();
