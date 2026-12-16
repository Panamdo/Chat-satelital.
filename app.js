// Servidor del chat satelital (versión con usuarios, amigos y mensajes privados).
// 1) Entrega la página index.html.  2) Reparte los mensajes por WebSocket.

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
const fotos = new Map();       // nombre en minúsculas → foto de perfil (JPEG pequeño en base64)

const hora = () =>
  new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', hour12: false });
const mandar = (socket, objeto) => { if (socket.readyState === 1) socket.send(JSON.stringify(objeto)); };
// Solo aceptamos JPEG pequeños en base64, así nunca llega código disfrazado de imagen
const imagenValida = (s, max) => typeof s === 'string' && s.length <= max && /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(s);

// ---------- Satélites reales: órbitas públicas de CelesTrak ----------
// Grupo "Iridium NEXT" (la constelación que usan muchos dispositivos de mensajería satelital).
// CelesTrak actualiza sus datos cada ~2 horas y pide no consultar más seguido, así que guardamos una copia.
const URL_ORBITAS = process.env.URL_ORBITAS || 'https://celestrak.org/NORAD/elements/gp.php?GROUP=iridium-NEXT&FORMAT=tle';
let orbitas = '', bajadaEn = 0, intentoEn = 0;

async function obtenerOrbitas() {
  const ahora = Date.now();
  if (orbitas && ahora - bajadaEn < 3 * 3600 * 1000) return orbitas;   // copia reciente (menos de 3 horas)
  if (ahora - intentoEn < 5 * 60 * 1000) return orbitas;               // no insistir más de una vez cada 5 minutos
  intentoEn = ahora;
  try {
    const r = await fetch(URL_ORBITAS, { signal: AbortSignal.timeout(10000) });
    const texto = await r.text();
    if (!r.ok || texto.trim().split('\n').length < 3) throw new Error('respuesta inválida (' + r.status + ')');
    orbitas = texto; bajadaEn = ahora;
    console.log('Órbitas actualizadas:', Math.floor(texto.trim().split('\n').length / 3), 'satélites');
  } catch (error) {
    console.log('No se pudieron bajar las órbitas:', error.message);
  }
  return orbitas;
}

// ---------- Servidor web ----------
const LIBRERIA = path.join(__dirname, 'node_modules', 'satellite.js', 'dist', 'satellite.min.js');

const servidor = http.createServer(async (req, res) => {
  const ruta = (req.url || '/').split('?')[0];

  if (ruta === '/api/satelites') {                  // los datos de órbitas para el navegador
    const texto = await obtenerOrbitas();
    if (!texto) { res.writeHead(503); return res.end('Sin datos de órbitas'); }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=1800' });
    return res.end(texto);
  }

  const esLibreria = ruta === '/satellite.js';      // la librería que calcula dónde está cada satélite
  fs.readFile(esLibreria ? LIBRERIA : path.join(__dirname, 'index.html'), (error, contenido) => {
    if (error) { res.writeHead(500); return res.end('No se encontró ' + (esLibreria ? 'la librería' : 'index.html')); }
    res.writeHead(200, { 'Content-Type': (esLibreria ? 'text/javascript' : 'text/html') + '; charset=utf-8' });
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
  mandar(socket, { tipo: 'amigo', ok: true, nombre: dueno.nombre, foto: fotos.get(k) || '' });
}

function mensaje(socket, m) {
  const t = typeof m.t === 'string' ? m.t.trim().slice(0, 160) : '';      // el servidor también respeta los 160
  const img = imagenValida(m.img, 25000) ? m.img : '';                    // foto opcional, de hasta ~18 KB
  const k = String(m.para || '').trim().toLowerCase();
  const id = String(m.id || '').slice(0, 60);
  if (!VALIDO.test(k)) return;
  if (!t && !img) return m.img ? mandar(socket, { tipo: 'ack', id, error: 'imagen no válida' }) : undefined;

  const destino = conectados.get(k);
  if (!destino && !duenos.has(k)) return mandar(socket, { tipo: 'ack', id, error: 'desconocido' });

  const salida = { tipo: 'msg', de: socket.usuario.nombre, t, h: hora() };
  if (img) salida.img = img;
  if (destino) {
    mandar(destino, salida);
  } else {                                         // no está conectado: se guarda hasta que entre
    const cola = pendientes.get(k) || [];
    if (cola.length >= 100 || (img && cola.filter((x) => x.img).length >= 20)) {
      return mandar(socket, { tipo: 'ack', id, error: 'buzón lleno' });
    }
    cola.push(salida);
    pendientes.set(k, cola);
  }
  mandar(socket, { tipo: 'ack', id });             // confirma al que envió (✓✓)
}

function perfil(socket, m) {
  const k = socket.usuario.k;
  const nueva = typeof m.foto === 'string' ? m.foto : '';
  if (nueva && !imagenValida(nueva, 15000)) {
    return mandar(socket, { tipo: 'perfil', ok: false, error: 'Foto no válida o muy pesada.' });
  }
  const cambio = (fotos.get(k) || '') !== nueva;
  if (nueva) fotos.set(k, nueva); else fotos.delete(k);
  mandar(socket, { tipo: 'perfil', ok: true });
  if (cambio) {                                    // avisa (sin mandar la imagen) para que sus amigos la pidan
    wss.clients.forEach((o) => { if (o !== socket && o.usuario) mandar(o, { tipo: 'foto', nombre: socket.usuario.nombre }); });
  }
}

function pedirFotos(socket, m) {
  const salida = {};
  for (const n of (Array.isArray(m.nombres) ? m.nombres.slice(0, 30) : [])) {
    const k = String(n).trim().toLowerCase();
    const dueno = duenos.get(k);
    if (dueno) salida[dueno.nombre] = fotos.get(k) || '';
  }
  mandar(socket, { tipo: 'fotos', fotos: salida });
}

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server: servidor, maxPayload: 40000 });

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
    if (m.tipo === 'perfil') return perfil(socket, m);
    if (m.tipo === 'fotos') return pedirFotos(socket, m);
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
