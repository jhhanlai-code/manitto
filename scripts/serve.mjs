import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const files = new Map([
  ['index.html', 'text/html; charset=utf-8'],
  ['app.css', 'text/css; charset=utf-8'],
  ['app.js', 'text/javascript; charset=utf-8'],
]);

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  if (!files.has(file)) { res.writeHead(404).end(); return; }
  try {
    const data = await readFile(new URL('../dist/' + file, import.meta.url));
    res.writeHead(200, { 'Content-Type': files.get(file), 'Cache-Control': 'no-store' }).end(data);
  } catch { res.writeHead(503).end('Run npm run build first.'); }
}).listen(Number(process.env.MANITTO_PREVIEW_PORT ?? 4173), '127.0.0.1', function () {
  console.log('Preview http://127.0.0.1:' + this.address().port);
});
