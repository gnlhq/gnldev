// Diagnostics only (preloaded into the CLI child by d25-u9-runs-exits.test.ts): 2 s after the process first prints, it
// writes what still holds the event loop open — the handles' and requests' types and, for sockets, the remote port — to
// stderr, one line starting `[handles]`. The timer is unref'd: it never keeps the process alive itself.
let armed = false;
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => {
  if (!armed) {
    armed = true;
    setTimeout(() => {
      const describe = (h) => {
        const name = h?.constructor?.name ?? typeof h;
        if (typeof h?.remotePort === 'number') return `${name}(remote ${h.remoteAddress ?? '?'}:${h.remotePort})`;
        if (h === process.stdout || h === process.stderr || h === process.stdin) return `${name}(std fd ${h.fd})`;
        return name;
      };
      const handles = process._getActiveHandles().map(describe);
      const requests = process._getActiveRequests().map((r) => r?.constructor?.name ?? typeof r);
      process.stderr.write(`[handles] 2 s after printing: handles=${JSON.stringify(handles)} requests=${JSON.stringify(requests)}\n`);
    }, 2000).unref();
  }
  return write(...args);
};
