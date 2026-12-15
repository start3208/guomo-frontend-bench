'use strict';
// 渲染时给无头 Chrome 用的本地静态服务（只监听 127.0.0.1）
const http = require('http');
const fs = require('fs');
const path = require('path');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };

function startStatic(mounts) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let u = '/';
      try { u = decodeURIComponent((req.url || '/').split('?')[0]); } catch (e) { /* 非法路径 */ }
      for (const pre of Object.keys(mounts)) {
        if (!u.startsWith(pre)) continue;
        const base = path.resolve(mounts[pre]);
        const f = path.resolve(base, '.' + u.slice(pre.length - 1));
        if (!f.startsWith(base)) break;
        fs.readFile(f, (err, buf) => {
          if (err) { res.writeHead(404); res.end('not found'); return; }
          res.writeHead(200, { 'Content-Type': TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
          res.end(buf);
        });
        return;
      }
      res.writeHead(404); res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

module.exports = { startStatic };
