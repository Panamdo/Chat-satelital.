// Servidor del chat satelital (versión con usuarios, amigos y mensajes privados).
// 1) Entrega la página chat.html.  2) Reparte los mensajes por WebSocket.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PUERTO = process.env.PORT || 3000;
const VALIDO = /^[\p{L}\p{N}_.-]{2,20}$/u;   // nombres de 2 a 20 letras, números, _ . -

// Memoria del servidor (se borra cuando el servidor se reinicia)
const duenos = new Map();      // nombre en minúsculas → { clave secreta del navegador, nombre original }
const conectados = new Map();  // nombre en minúsculas → conexión abierta ahora
const pendientes = new Map();  // nombre en minúsculas → mensajes que esperan a que esa persona entre

const hora = () =>
  new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: false });
const mandar = (socket, objeto) => { if (socket.readyState === 1) socket.send(JSON.stringify(objeto)); };

// ---------- Servidor web: cualquier dirección devuelve chat.html ----------
const servidor = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'chat.html'), (error, contenido) => {
    if (error) { res.writeHead(500); return res.end('No se encontró chat.html'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(contenido);
  });
});

// ---------- Acciones ----------
function entrar(socket, m) {
  const nombre = String(m.nombre || '').trim();
  const clave = String(m.clave || '');
  if (!VALIDO.test(nombre) || clave.length < 8) {
    return mandar(socket, { tipo: 'entrar', ok: false, error: 'Usa de 2 a 20 letras, números, _ . o -, sin espacios.' });
  }
  const k = nombre.toLowerCase();
  const dueno = duenos.get(k);
  // El primer navegador que usa un nombre se queda con él (su "clave" es secreta y la guarda el navegador)
  if (dueno && dueno.clave !== clave) {
    return mandar(socket, { tipo: 'entrar', ok: false, error: 'Ese nombre ya tiene dueño. Elige otro.' });
  }
  const nombreFinal = dueno ? dueno.nombre : nombre;
  duenos.set(k, { clave, nombre: nombreFinal });

  if (socket.usuario && socket.usuario.k !== k && conectados.get(socket.usuario.k) === socket) {
    conectados.delete(socket.usuario.k);
  }
  const anterior = conectados.get(k);
  if (anterior && anterior !== socket) { anterior.usuario = null; anterior.close(); }
  conectados.set(k, socket);
  socket.usuario = { k, nombre: nombreFinal };

  mandar(socket, { tipo: 'entrar', ok: true, nombre: nombreFinal });
  const cola = pendientes.get(k) || [];          // entrega lo que le escribieron mientras no estaba
  pendientes.delete(k);
  cola.forEach((x) => mandar(socket, x));
  console.log('Entró', nombreFinal, '| en línea:', conectados.size);
}

function amigo(socket, m) {
  const k = String(m.nombre || '').trim().toLowerCase();
  if (k === socket.usuario.k) return mandar(socket, { tipo: 'amigo', ok: false, error: 'Ese eres tú.' });
  const dueno = duenos.get(k);
  if (!dueno) {
    return mandar(socket, { tipo: 'amigo', ok: false, error: 'No existe ese usuario. Pídele que entre primero a la app con su nombre.' });
  }
  mandar(socket, { tipo: 'amigo', ok: true, nombre: dueno.nombre });
}

function mensaje(socket, m) {
  const t = typeof m.t === 'string' ? m.t.trim().slice(0, 160) : '';   // el servidor también respeta los 160
  const k = String(m.para || '').trim().toLowerCase();
  const id = String(m.id || '').slice(0, 60);
  if (!t || !VALIDO.test(k)) return;

  const destino = conectados.get(k);
  if (!destino && !duenos.has(k)) return mandar(socket, { tipo: 'ack', id, error: 'desconocido' });

  const salida = { tipo: 'msg', de: socket.usuario.nombre, t, h: hora() };
  if (destino) {
    mandar(destino, salida);
  } else {                                         // no está conectado: se guarda hasta que entre
    const cola = pendientes.get(k) || [];
    if (cola.length < 100) cola.push(salida);
    pendientes.set(k, cola);
  }
  mandar(socket, { tipo: 'ack', id });             // confirma al que envió (✓✓)
}

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server: servidor, maxPayload: 2048 });

wss.on('connection', (socket) => {
  socket.vivo = true; socket.usuario = null; socket.n = 0; socket.ventana = Date.now();
  socket.on('pong', () => { socket.vivo = true; });

  socket.on('message', (datos) => {
    let m;
    try { m = JSON.parse(datos); } catch { return; }
    if (!m || typeof m !== 'object') return;

    const ahora = Date.now();                      // límite simple: 30 acciones cada 10 segundos
    if (ahora - socket.ventana > 10000) { socket.ventana = ahora; socket.n = 0; }
    if (++socket.n > 30) return;

    if (m.tipo === 'entrar') return entrar(socket, m);
    if (!socket.usuario) return;                   // lo demás exige haber entrado
    if (m.tipo === 'amigo') return amigo(socket, m);
    if (m.tipo === 'msg') return mensaje(socket, m);
  });

  socket.on('close', () => {
    const u = socket.usuario;
    if (u && conectados.get(u.k) === socket) conectados.delete(u.k);
  });
});

// Cada 30 s revisa que las conexiones sigan vivas (y las mantiene abiertas)
const latido = setInterval(() => {
  wss.clients.forEach((s) => {
    if (s.vivo === false) return s.terminate();
    s.vivo = false; s.ping();
  });
}, 30000);
wss.on('close', () => clearInterval(latido));

servidor.listen(PUERTO, () => console.log('Servidor listo en http://localhost:' + PUERTO));
