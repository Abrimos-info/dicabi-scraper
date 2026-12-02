/**
 * Minimal HTTP proxy that opens every outgoing connection from a given local IP.
 * Chrome cannot choose its source address, so batch.js points --proxy-server here.
 * Handles CONNECT (HTTPS) and plain HTTP requests. Listens on 127.0.0.1 only.
 */

const http = require('http');
const net = require('net');

function startSourceProxy(sourceIp) {
  // A socket bound to an IPv4 source cannot reach an IPv6 target (EINVAL), and
  // Cloudflare hosts resolve to both, so resolve in the source IP's family.
  const family = net.isIP(sourceIp);
  if (!family) throw new Error(`Invalid --source-ip "${sourceIp}"`);
  const server = http.createServer((req, res) => {
    // plain HTTP: req.url is absolute when the client talks to a proxy
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const upstream = http.request({
      host: target.hostname,
      port: target.port || 80,
      method: req.method,
      path: target.pathname + target.search,
      headers: req.headers,
      localAddress: sourceIp,
      family,
    }, up => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });

  server.on('connect', (req, clientSocket, head) => {
    const [host, port] = req.url.split(':');
    const upstream = net.connect({ host, port: Number(port) || 443, localAddress: sourceIp, family }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    const close = () => { upstream.destroy(); clientSocket.destroy(); };
    upstream.on('error', () => {
      if (clientSocket.writable) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      close();
    });
    clientSocket.on('error', close);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

module.exports = { startSourceProxy };
