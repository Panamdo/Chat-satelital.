// Servidor del chat satelital.
// Hace dos cosas: entrega la página (chat.html) y reparte los mensajes entre todos los conectados.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PUERTO = process.env.PORT || 3000;

// 1) Servidor web: cualquier dirección devuelve chat.html
const servidor = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'chat.html'), (error, contenido) => {
    if (error) {
      res.writeHead(500);
      return res.end('No se encontró chat.html');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(contenido);
  });
});

// 2) WebSocket: una conexión abierta entre cada navegador y el servidor
const wss = new WebSocketServer({ server: servidor, maxPayload: 2048 });

const hora = () =>
  new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: false });

wss.on('connection', (socket) => {
  console.log('Conectado. Personas en línea:', wss.clients.size);

  socket.on('message', (datos) => {
    let m;
    try { m = JSON.parse(datos); } catch { return; }        // ignora lo que no sea JSON
    if (typeof m.t !== 'string' || !m.t.trim()) return;      // ignora mensajes vacíos

    const mensaje = JSON.stringify({
      de: String(m.de || 'Anónimo').slice(0, 30),
      t: m.t.slice(0, 160),                                  // el servidor también respeta el límite
      h: hora(),
    });

    // Reparte el mensaje a todos los demás
    wss.clients.forEach((otro) => {
      if (otro !== socket && otro.readyState === 1) otro.send(mensaje);
    });

    // Confirma al que lo envió (así le salen las palomitas ✓✓)
    socket.send(JSON.stringify({ ack: m.id }));
  });

  socket.on('close', () => console.log('Desconectado. Personas en línea:', wss.clients.size));
});

servidor.listen(PUERTO, () => console.log('Servidor listo en http://localhost:' + PUERTO));
