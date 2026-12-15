const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { GoalXZ, GoalNear, GoalFollow } = goals;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.argv[2] ? parseInt(process.argv[2], 10) : 57634;
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`Puerto inválido: "${process.argv[2]}". Uso: node bot.js [puerto]`);
  process.exit(1);
}

// Los eventos se escriben particionados por día (estilo Hive):
//   data/raw/date=YYYY-MM-DD/telemetria.jsonl
const DATA_DIR = path.join(__dirname, 'data', 'raw');
const MAX_PENDIENTES = 50000;    // Eventos retenidos en memoria si el archivo está bloqueado

const SCHEMA_VERSION = 4; // v4: period/weather, bioma real, causa de daño, censo de entidades
// Identificador único de esta ejecución del script (todas las sesiones de todos los bots)
const RUN_ID = `run-${new Date().toISOString().replace(/[:.]/g, '-')}`;

// --- Tiempos ---------------------------------------------------------------
const PATH_TIMEOUT_MS = 30000;      // Tiempo máximo para alcanzar un destino
const DIG_TIMEOUT_MS = 10000;       // Tiempo máximo para romper un bloque
const COMBAT_TIMEOUT_MS = 20000;    // Duración máxima de un combate o caza
const FLEE_TIMEOUT_MS = 12000;      // Duración máxima de una huida
const RECONNECT_DELAY_MS = 5000;    // Espera base antes de reconectar tras desconexión
const RECONNECT_MAX_MS = 60000;     // Espera máxima de reconexión (backoff exponencial)
const RETRY_DELAY_MS = 500;         // Espera cuando el bot no puede actuar (sin entidad, muerto)
const HEARTBEAT_MS = 1000;          // Frecuencia del heartbeat de telemetría
const THREAT_CHECK_MS = 500;        // Frecuencia de vigilancia de monstruos
const INVENTORY_SNAPSHOT_MS = 60000; // Frecuencia de la foto del inventario
const SOCIAL_COOLDOWN_MS = 60000;   // Tiempo mínimo entre interacciones sociales de un bot
const ENV_SNAPSHOT_MS = 10000;      // Frecuencia del censo de entidades alrededor del bot

// --- Distancias y umbrales ---------------------------------------------------
const ATTACK_RANGE = 4;          // Distancia (bloques) para atribuir daño a una entidad
const MELEE_RANGE = 3.2;         // Distancia a la que el bot puede golpear
const THREAT_RADIUS = 10;        // Un monstruo a esta distancia o menos es una amenaza
const TREE_SEARCH_RADIUS = 16;   // Radio de búsqueda de árboles
const PREY_SEARCH_RADIUS = 16;   // Radio de búsqueda de animales para cazar
const SOCIAL_RADIUS = 6;         // Distancia para interactuar con otro bot
const FLEE_DISTANCE = 24;        // Bloques que intenta alejarse al huir
const HUNGER_THRESHOLD = 14;     // Con hambre por debajo de esto, busca comida
const LOW_HEALTH = 6;            // Con salud por debajo de esto, abandona el combate
const MAX_LOGS = 64;             // Deja de talar al tener esta cantidad de troncos
const MAX_TRUNK_HEIGHT = 8;      // Troncos máximos a talar por árbol
const MAX_TREE_FAILS = 2;        // Fallos seguidos con un árbol antes de ignorarlo
const ENV_RADIUS = 32;           // Radio del censo de entidades

// Configuración de los bots.
//   stepDistance: longitud media de cada tramo de exploración (bloques)
//   pauseMs:      pausa entre acciones
//   bravery:      tendencia a atacar en vez de huir (0-1)
//   curiosity:    probabilidad de talar un árbol al verlo (0-1)
//   sociability:  probabilidad de interactuar con otro bot cercano (0-1)
// Los rasgos no siguen el género a propósito: así se puede separar en el análisis
// el efecto de la etiqueta del efecto de los parámetros.
const BOTS_CONFIG = [
  { name: 'Bot_Female_Alpha', gender: 'female', stepDistance: 35, pauseMs: 500,  bravery: 0.70, curiosity: 0.80, sociability: 0.40 },
  { name: 'Bot_Female_Beta',  gender: 'female', stepDistance: 30, pauseMs: 800,  bravery: 0.30, curiosity: 0.50, sociability: 0.80 },
  { name: 'Bot_Arturo_IA',    gender: 'male',   stepDistance: 15, pauseMs: 3000, bravery: 0.80, curiosity: 0.40, sociability: 0.50 },
  { name: 'Bot_Pablo_IA',     gender: 'male',   stepDistance: 10, pauseMs: 2500, bravery: 0.35, curiosity: 0.70, sociability: 0.30 }
];

// Nombres de nuestros bots: no deben contar como posibles atacantes
const NOMBRES_BOTS = new Set(BOTS_CONFIG.map(b => b.name));

// Peligro percibido de cada monstruo (0-1): sube la probabilidad de huir
const PELIGRO_MOBS = {
  creeper: 0.60, enderman: 0.50, vindicator: 0.50, witch: 0.40, pillager: 0.35,
  skeleton: 0.25, stray: 0.25, phantom: 0.20, cave_spider: 0.20, spider: 0.15,
  drowned: 0.10, zombie: 0.05, husk: 0.05, zombie_villager: 0.05, slime: 0.05
};
const PELIGRO_POR_DEFECTO = 0.25;
// Monstruos que minecraft-data no clasifica como 'hostile'
const HOSTILES_EXTRA = new Set(['slime', 'magma_cube', 'phantom', 'ghast']);
// Animales que se cazan para comer
const PRESAS = new Set(['cow', 'pig', 'chicken', 'sheep', 'rabbit']);
// Armas y hachas por orden de preferencia
const ARMAS = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword',
  'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe'];
const HACHAS = ARMAS.filter(n => n.endsWith('_axe'));

const SALUDOS = [
  '¡Hola {nombre}!', '¿Qué tal, {nombre}?', '{nombre}, ¿encontraste algo interesante?',
  'Cuidado con los monstruos, {nombre}.', '¡{nombre}! ¿Vamos a explorar?', 'Buen día, {nombre}.'
];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const round2 = n => parseFloat(n.toFixed(2));
const elegir = lista => lista[Math.floor(Math.random() * lista.length)];
const posicion = p => ({ x: round2(p.x), y: round2(p.y), z: round2(p.z) });
const grados = rad => Math.round(((rad * 180 / Math.PI) % 360 + 360) % 360);

// Estado de cada bot que persiste entre reconexiones (exploración acumulada)
const estadoPerfiles = new Map();
function estadoDe(profile) {
  if (!estadoPerfiles.has(profile.name)) {
    estadoPerfiles.set(profile.name, {
      rumbo: Math.random() * 2 * Math.PI, // Dirección de exploración actual (radianes)
      spawn: null,                        // Primera posición conocida del bot
      chunks: new Set(),                  // Chunks visitados ("x,z")
      bioma: null,                        // Último bioma visitado
      periodo: null,                      // Último momento del día registrado
      clima: null,                        // Último clima registrado
      fallosArbol: new Map(),             // "x,z" del tronco -> fallos seguidos
      arbolesIgnorados: new Set()         // "x,z" de troncos inalcanzables
    });
  }
  return estadoPerfiles.get(profile.name);
}

// Tipos de daño (minecraft:damage_type). El servidor los envía al conectar y el
// paquete damage_event solo trae el índice, así que guardamos la tabla aquí.
let tiposDanio = [];

// ---------------------------------------------------------------------------
// Captura del estado actual del bot
// ---------------------------------------------------------------------------

// En la 26.1, blockAt().biome.name llega vacío: se resuelve el id con el registro
function nombreBioma(bot, pos) {
  try {
    return bot.registry.biomes[bot.world.getBiome(pos)]?.name || 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

function efectosActivos(bot) {
  return Object.values(bot.entity?.effects ?? {}).map(e => ({
    effect: bot.registry.effects[e.id]?.name ?? String(e.id),
    amplifier: e.amplifier,
    duration_ticks: e.duration
  }));
}

// Slots de armadura del inventario del jugador: 5 cabeza, 6 pecho, 7 piernas, 8 pies
function armadura(bot) {
  const [head, chest, legs, feet] = [5, 6, 7, 8].map(i => bot.inventory.slots[i]?.name ?? null);
  return { head, chest, legs, feet };
}

function capturarTelemetria(bot, sesion) {
  if (!bot.entity) return null;

  const pos = bot.entity.position;
  let bloqueBajoPies = null;
  let bloqueActual = null;
  try {
    bloqueBajoPies = bot.blockAt(pos.offset(0, -1, 0));
    bloqueActual = bot.blockAt(pos);
  } catch (_) {
    // El mundo puede no estar disponible (p. ej. durante una desconexión)
  }

  const spawn = sesion.estado.spawn;
  const vel = bot.entity.velocity;
  return {
    x: round2(pos.x),
    y: round2(pos.y),
    z: round2(pos.z),
    yaw_deg: grados(bot.entity.yaw),
    pitch_deg: Math.round(bot.entity.pitch * 180 / Math.PI),
    speed_bps: vel ? round2(Math.hypot(vel.x, vel.z) * 20) : null, // bloques/segundo (20 ticks/s)
    distance_from_spawn: spawn ? round2(Math.hypot(pos.x - spawn.x, pos.z - spawn.z)) : null,
    health: bot.health ?? null,
    food: bot.food ?? null,
    saturation: bot.foodSaturation != null ? round2(bot.foodSaturation) : null,
    oxygen: bot.oxygenLevel ?? null,
    xp_level: bot.experience?.level ?? null,
    xp_points: bot.experience?.points ?? null,
    in_water: Boolean(bot.entity.isInWater),
    in_lava: Boolean(bot.entity.isInLava),
    on_ground: Boolean(bot.entity.onGround),
    held_item: bot.heldItem ? bot.heldItem.name : null,
    armor: armadura(bot),
    effects: efectosActivos(bot),
    block_under: bloqueBajoPies ? bloqueBajoPies.name : 'unknown',
    block_at: bloqueActual ? bloqueActual.name : 'unknown', // air, water, tall_grass...
    biome: nombreBioma(bot, pos)
  };
}

// Momento del día según los ticks de Minecraft (0-23999)
function periodoDelDia(ticks) {
  if (ticks == null) return null;
  if (ticks < 12000) return 'day';
  if (ticks < 13000) return 'sunset';
  if (ticks < 23000) return 'night';
  return 'sunrise';
}

// Clima: en vanilla el nivel de trueno puede ser 1 sin lluvia (no se ve ni se oye),
// así que solo hay tormenta si además está lloviendo.
function climaActual(bot) {
  if (!bot.isRaining) return 'clear';
  return (bot.thunderState ?? 0) > 0 ? 'thunderstorm' : 'rain';
}

function capturarContextoJuego(bot, sesion) {
  const ticks = bot.time?.timeOfDay ?? null;
  return {
    dimension: bot.game?.dimension ?? null,
    game_mode: bot.game?.gameMode ?? null,
    difficulty: sesion.dificultad,
    time_of_day: ticks, // 0-23999 ticks
    day: bot.time?.day ?? null,
    period: periodoDelDia(ticks), // day | sunset | night | sunrise
    is_day: bot.time?.isDay ?? null,
    moon_phase: bot.time?.moonPhase ?? null, // 0 = luna llena ... 4 = luna nueva
    weather: climaActual(bot),    // clear | rain | thunderstorm
    is_raining: Boolean(bot.isRaining),
    rain_level: bot.rainState ?? 0,
    thunder_state: bot.thunderState ?? 0
  };
}

function describirEntidad(bot, e) {
  return {
    entity_id: e.id,
    name: e.name ?? e.username ?? 'unknown',
    type: e.type,
    distance: bot.entity ? round2(e.position.distanceTo(bot.entity.position)) : null
  };
}

// Entidad más cercana que podría haber causado daño
function entidadCercana(bot) {
  if (!bot.entity) return null;
  const entidad = bot.nearestEntity(e =>
    e !== bot.entity &&
    ['hostile', 'mob', 'player'].includes(e.type) &&
    !(e.type === 'player' && NOMBRES_BOTS.has(e.username)) // los bots no se atacan entre sí
  );
  return entidad ? describirEntidad(bot, entidad) : null;
}

// Heurística sencilla de la causa del daño (no es exacta: Mineflayer no la expone)
function causaProbable(bot, cercana) {
  if (cercana && cercana.distance <= ATTACK_RANGE) return 'entity_attack';
  if (bot.food === 0) return 'starvation';
  if (bot.entity?.isInWater && bot.oxygenLevel === 0) return 'drowning';
  return 'environment'; // caída, fuego, lava, etc.
}

function resumenInventario(bot) {
  const conteo = {};
  for (const item of bot.inventory.items()) {
    conteo[item.name] = (conteo[item.name] || 0) + item.count;
  }
  return Object.entries(conteo).map(([name, count]) => ({ name, count }));
}

// ---------------------------------------------------------------------------
// Registro de eventos
// ---------------------------------------------------------------------------

function registrarEvento(bot, profile, sesion, tipoEvento, detalles = {}) {
  const payload = {
    event_id: crypto.randomUUID(),
    run_id: RUN_ID,
    session_id: sesion.id,
    schema_version: SCHEMA_VERSION,
    timestamp: new Date().toISOString(),
    event_type: tipoEvento,
    agent_id: profile.name,
    gender_profile: profile.gender, // Etiqueta para análisis de sesgo en Python
    activity: sesion.actividad,     // Qué estaba haciendo el bot en ese momento
    behavior_config: {
      step_distance: profile.stepDistance,
      pause_ms: profile.pauseMs,
      bravery: profile.bravery,
      curiosity: profile.curiosity,
      sociability: profile.sociability
    },
    game: capturarContextoJuego(bot, sesion),
    telemetry: capturarTelemetria(bot, sesion),
    details: detalles
  };

  escribirLinea(payload.timestamp.slice(0, 10), JSON.stringify(payload));
}

// Cola de líneas pendientes: si el archivo está bloqueado (p. ej. abierto en otra
// herramienta en Windows), los eventos se retienen y se reintentan en la próxima escritura.
let pendientes = [];
let descartados = 0;
const directoriosCreados = new Set();

function archivoParaFecha(fecha) {
  const dir = path.join(DATA_DIR, `date=${fecha}`);
  if (!directoriosCreados.has(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    directoriosCreados.add(dir);
  }
  return path.join(dir, 'telemetria.jsonl');
}

function escribirLinea(fecha, linea) {
  pendientes.push({ fecha, linea });

  // Agrupar por fecha para escribir cada archivo de una sola vez
  const porFecha = new Map();
  for (const p of pendientes) {
    if (!porFecha.has(p.fecha)) porFecha.set(p.fecha, []);
    porFecha.get(p.fecha).push(p.linea);
  }

  const fallidas = [];
  for (const [f, lineas] of porFecha) {
    try {
      fs.appendFileSync(archivoParaFecha(f), lineas.join('\n') + '\n');
    } catch (err) {
      if (fallidas.length === 0) {
        console.warn(`[Log] No se pudo escribir (${err.code || err.message}). Reintentando...`);
      }
      for (const l of lineas) fallidas.push({ fecha: f, linea: l });
    }
  }

  // Limitar la memoria: descartar los más antiguos si la cola crece demasiado
  if (fallidas.length > MAX_PENDIENTES) {
    const exceso = fallidas.length - MAX_PENDIENTES;
    descartados += exceso;
    fallidas.splice(0, exceso);
    console.warn(`[Log] Cola llena: ${descartados} eventos descartados en total.`);
  }
  pendientes = fallidas;
}

// ---------------------------------------------------------------------------
// Utilidades de acción
// ---------------------------------------------------------------------------

// Espera una promesa con límite de tiempo; al vencer ejecuta `alVencer` (p. ej. parar el pathfinder)
function conTimeout(promesa, ms, alVencer) {
  promesa.catch(() => {}); // Evita rechazos no manejados si el timeout gana la carrera
  let timer;
  const vencimiento = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { if (alVencer) alVencer(); } catch (_) { /* ignorar */ }
      reject(new Error(`Timeout de ${ms} ms`));
    }, ms);
  });
  return Promise.race([promesa, vencimiento]).finally(() => clearTimeout(timer));
}

const irA = (bot, goal, ms = PATH_TIMEOUT_MS) =>
  conTimeout(bot.pathfinder.goto(goal), ms, () => bot.pathfinder.stop());

// ¿Debe la acción actual abortarse?
const debeParar = sesion => !sesion.activa || sesion.muerto || sesion.amenazaPendiente;

// Pausa que se corta si aparece una amenaza
async function esperar(sesion, ms) {
  const fin = Date.now() + ms;
  while (Date.now() < fin && sesion.activa && !sesion.amenazaPendiente) {
    await sleep(Math.min(200, fin - Date.now()));
  }
}

function mejorItem(bot, preferencias) {
  const items = bot.inventory.items();
  for (const nombre of preferencias) {
    const item = items.find(i => i.name === nombre);
    if (item) return item;
  }
  return null;
}

async function equipar(bot, item) {
  if (!item || bot.heldItem?.name === item.name) return;
  try { await bot.equip(item, 'hand'); } catch (_) { /* seguir con lo que tenga */ }
}

const esTronco = nombre => nombre.endsWith('_log') && !nombre.startsWith('stripped_');
const contarTroncos = bot => bot.inventory.items().filter(i => esTronco(i.name)).reduce((s, i) => s + i.count, 0);

// ---------------------------------------------------------------------------
// Percepción: qué hay alrededor
// ---------------------------------------------------------------------------

const esHostil = e => e.type === 'hostile' || HOSTILES_EXTRA.has(e.name);

function detectarAmenaza(bot) {
  if (!bot.entity) return null;
  return bot.nearestEntity(e =>
    esHostil(e) && e.position.distanceTo(bot.entity.position) <= THREAT_RADIUS
  );
}

// Ignora troncos que ya fallaron varias veces (evita que el bot se atore en un ciclo)
function buscarArbol(bot, sesion) {
  const ignorados = sesion.estado.arbolesIgnorados;
  const posiciones = bot.findBlocks({ matching: sesion.idsTroncos, maxDistance: TREE_SEARCH_RADIUS, count: 32 });
  const libre = posiciones.find(p => !ignorados.has(`${p.x},${p.z}`));
  return libre ? bot.blockAt(libre) : null;
}

function buscarPresa(bot) {
  return bot.nearestEntity(e =>
    PRESAS.has(e.name) && e.position.distanceTo(bot.entity.position) <= PREY_SEARCH_RADIUS
  );
}

function buscarCompanero(bot) {
  return bot.nearestEntity(e =>
    e.type === 'player' && NOMBRES_BOTS.has(e.username) && e.username !== bot.username &&
    e.position.distanceTo(bot.entity.position) <= SOCIAL_RADIUS
  );
}

function buscarComida(bot) {
  const comidas = bot.registry.foodsByName;
  return bot.inventory.items()
    .filter(i => comidas[i.name])
    .sort((a, b) => comidas[b.name].foodPoints - comidas[a.name].foodPoints)[0] || null;
}

// ---------------------------------------------------------------------------
// Acciones
// ---------------------------------------------------------------------------

// Exploración sin límite: el bot mantiene un rumbo que varía poco a poco,
// así se aleja cada vez más en lugar de dar vueltas alrededor del spawn.
async function explorar(bot, profile, sesion) {
  sesion.actividad = 'exploring';
  const estado = sesion.estado;

  estado.rumbo += (Math.random() * 2 - 1) * (Math.PI / 5); // giro aleatorio de ±36°
  const paso = profile.stepDistance * (0.75 + Math.random() * 0.5);
  const pos = bot.entity.position;
  const target = {
    x: Math.floor(pos.x + Math.cos(estado.rumbo) * paso),
    z: Math.floor(pos.z + Math.sin(estado.rumbo) * paso)
  };
  const inicio = Date.now();

  try {
    // GoalXZ no exige una altura concreta, así el terreno irregular no bloquea la ruta
    await irA(bot, new GoalXZ(target.x, target.z));
    registrarEvento(bot, profile, sesion, 'goal_reached', {
      target, heading_deg: grados(estado.rumbo), step_distance: round2(paso),
      duration_ms: Date.now() - inicio
    });
  } catch (err) {
    const interrumpido = debeParar(sesion);
    // Si es un obstáculo (agua, montaña), girar bastante para buscar otro camino
    if (!interrumpido) estado.rumbo += Math.PI / 2 + Math.random() * Math.PI;
    registrarEvento(bot, profile, sesion, 'path_failed', {
      target, heading_deg: grados(estado.rumbo), step_distance: round2(paso),
      duration_ms: Date.now() - inicio,
      reason: interrumpido ? 'interrupted' : 'unreachable',
      error: err.message
    });
  }
}

// Ir hasta los ítems tirados en el suelo cerca de `centro` para recogerlos
async function recogerItems(bot, sesion, centro, radio = 8) {
  await sleep(700); // Los ítems recién soltados tardan un poco en poder recogerse
  const items = Object.values(bot.entities)
    .filter(e => e.name === 'item' && e.position.distanceTo(centro) <= radio)
    .slice(0, 6);

  for (const item of items) {
    if (debeParar(sesion) || !bot.entities[item.id]) continue;
    const p = item.position;
    try {
      await irA(bot, new GoalNear(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), 1), 6000);
    } catch (_) { /* ítem inalcanzable: seguir con el siguiente */ }
  }
}

// Talar un árbol desde la base hacia arriba
async function talarArbol(bot, profile, sesion, bloque) {
  sesion.actividad = 'chopping';
  const inicio = Date.now();

  // Bajar hasta la base del tronco
  let base = bloque;
  for (let i = 0; i < MAX_TRUNK_HEIGHT; i++) {
    const abajo = bot.blockAt(base.position.offset(0, -1, 0));
    if (abajo && esTronco(abajo.name)) base = abajo; else break;
  }
  const posBase = base.position.clone();
  const madera = base.name.replace(/_log$/, '');

  registrarEvento(bot, profile, sesion, 'tree_found', {
    wood_type: madera, block: base.name, position: posicion(posBase),
    distance: round2(posBase.distanceTo(bot.entity.position))
  });

  let troncos = 0;
  let error = null;
  try {
    await irA(bot, new GoalNear(posBase.x, posBase.y, posBase.z, 2));
    await equipar(bot, mejorItem(bot, HACHAS));

    for (let dy = 0; dy < MAX_TRUNK_HEIGHT; dy++) {
      if (debeParar(sesion)) { error = 'interrupted'; break; }
      const b = bot.blockAt(posBase.offset(0, dy, 0));
      if (!b || !esTronco(b.name)) break;            // fin del tronco
      if (!bot.canDigBlock(b)) { error = 'out_of_reach'; break; } // demasiado alto

      const t0 = Date.now();
      await conTimeout(bot.dig(b, true), DIG_TIMEOUT_MS, () => bot.stopDigging());
      troncos++;
      registrarEvento(bot, profile, sesion, 'block_broken', {
        block: b.name, wood_type: madera, position: posicion(b.position),
        dig_time_ms: Date.now() - t0, tool: bot.heldItem ? bot.heldItem.name : 'hand'
      });
    }

    if (troncos > 0 && !debeParar(sesion)) await recogerItems(bot, sesion, posBase);
  } catch (err) {
    error = debeParar(sesion) ? 'interrupted' : err.message;
  }

  // Contar fallos por columna del tronco; al llegar al límite, ignorar ese árbol
  const outcome = troncos === 0 ? 'failed' : (error ? 'partial' : 'complete');
  const claveArbol = `${posBase.x},${posBase.z}`;
  const { fallosArbol, arbolesIgnorados } = sesion.estado;
  let fallos = 0;
  if (outcome === 'failed' && error !== 'interrupted') {
    fallos = (fallosArbol.get(claveArbol) ?? 0) + 1;
    fallosArbol.set(claveArbol, fallos);
    if (fallos >= MAX_TREE_FAILS) arbolesIgnorados.add(claveArbol);
  } else {
    fallosArbol.delete(claveArbol);
  }

  registrarEvento(bot, profile, sesion, 'tree_chopped', {
    wood_type: madera,
    position: posicion(posBase),
    logs_broken: troncos,
    outcome,
    error,
    attempt_failures: fallos,
    blacklisted: arbolesIgnorados.has(claveArbol),
    duration_ms: Date.now() - inicio,
    logs_in_inventory: contarTroncos(bot)
  });
}

// Bucle de ataque cuerpo a cuerpo, compartido por combate y caza
async function atacar(bot, sesion, objetivo, { interrumpible = false } = {}) {
  await equipar(bot, mejorItem(bot, ARMAS));

  let eliminado = false;
  const alMorir = e => { if (e.id === objetivo.id) eliminado = true; };
  bot.on('entityDead', alMorir);
  bot.pathfinder.setGoal(new GoalFollow(objetivo, 1.5), true);

  let golpes = 0;
  let outcome = 'timeout';
  const inicio = Date.now();
  try {
    while (Date.now() - inicio < COMBAT_TIMEOUT_MS) {
      if (!sesion.activa) { outcome = 'disconnected'; break; }
      if (sesion.muerto) { outcome = 'died'; break; }
      if (eliminado) { outcome = 'target_killed'; break; }
      if (!bot.entities[objetivo.id]) { outcome = 'target_lost'; break; }
      if (interrumpible && sesion.amenazaPendiente) { outcome = 'interrupted'; break; }
      if ((bot.health ?? 20) <= LOW_HEALTH) { outcome = 'retreated'; break; }

      const distancia = objetivo.position.distanceTo(bot.entity.position);
      if (distancia > THREAT_RADIUS * 2) { outcome = 'target_lost'; break; }
      if (distancia <= MELEE_RANGE) {
        await bot.lookAt(objetivo.position.offset(0, (objetivo.height ?? 1.5) * 0.8, 0), true);
        bot.attack(objetivo);
        golpes++;
      }
      await sleep(650); // Cadencia de ataque (cooldown de espada/puño)
    }
  } finally {
    bot.removeListener('entityDead', alMorir);
    bot.pathfinder.setGoal(null);
  }
  if (eliminado) outcome = 'target_killed';
  return { outcome, hits: golpes, weapon: bot.heldItem ? bot.heldItem.name : 'hand' };
}

// Correr en dirección opuesta al monstruo
async function huir(bot, sesion, mob) {
  sesion.actividad = 'fleeing';
  const pos = bot.entity.position;
  let dx = pos.x - mob.position.x;
  let dz = pos.z - mob.position.z;
  const largo = Math.hypot(dx, dz) || 1;
  dx /= largo; dz /= largo;
  const destino = { x: Math.floor(pos.x + dx * FLEE_DISTANCE), z: Math.floor(pos.z + dz * FLEE_DISTANCE) };

  try {
    await irA(bot, new GoalXZ(destino.x, destino.z), FLEE_TIMEOUT_MS);
  } catch (_) { /* puede no llegar; se evalúa la distancia final */ }

  const sigue = bot.entities[mob.id] && bot.entity;
  const distanciaFinal = sigue ? round2(mob.position.distanceTo(bot.entity.position)) : null;
  let outcome;
  if (sesion.muerto) outcome = 'died';
  else if (distanciaFinal == null || distanciaFinal > THREAT_RADIUS) outcome = 'escaped';
  else outcome = 'caught';
  return { outcome, flee_target: destino, final_distance: distanciaFinal };
}

// Decidir si atacar o huir: puntaje transparente para poder analizarlo después
function decidirCombate(bot, profile, mob) {
  const salud = bot.health ?? 20;
  const arma = mejorItem(bot, ARMAS);
  const factores = {
    bravery: profile.bravery,
    health_factor: round2((salud / 20 - 0.5) * 0.6),       // -0.3 (casi muerto) a +0.3 (salud llena)
    weapon_bonus: arma ? 0.2 : 0,
    mob_danger: PELIGRO_MOBS[mob.name] ?? PELIGRO_POR_DEFECTO,
    night_penalty: bot.time && !bot.time.isDay ? 0.1 : 0,
    random: round2(Math.random() * 0.3 - 0.15)
  };
  const puntaje = factores.bravery + factores.health_factor + factores.weapon_bonus
    - factores.mob_danger - factores.night_penalty + factores.random;

  return {
    decision: puntaje >= 0.5 ? 'attack' : 'flee',
    score: round2(puntaje),
    threshold: 0.5,
    factors: factores,
    weapon: arma ? arma.name : null
  };
}

async function enfrentarAmenaza(bot, profile, sesion, mob) {
  const inicio = Date.now();
  const saludInicio = bot.health ?? null;
  const decision = decidirCombate(bot, profile, mob);
  const infoMob = describirEntidad(bot, mob);

  registrarEvento(bot, profile, sesion, 'combat_decision', { mob: infoMob, ...decision });

  let combate = null;
  let huida = null;
  if (decision.decision === 'attack') {
    sesion.actividad = 'fighting';
    combate = await atacar(bot, sesion, mob);
    // Si la salud cae demasiado, cambia de idea y huye
    if (combate.outcome === 'retreated' && bot.entities[mob.id]) huida = await huir(bot, sesion, mob);
  } else {
    huida = await huir(bot, sesion, mob);
  }

  let outcome;
  if (sesion.muerto) outcome = 'died';
  else if (combate?.outcome === 'target_killed') outcome = 'mob_killed';
  else if (huida) outcome = combate ? `retreated_${huida.outcome}` : huida.outcome;
  else outcome = combate.outcome === 'target_lost' ? 'mob_lost' : combate.outcome;

  const saludFin = bot.health ?? null;
  registrarEvento(bot, profile, sesion, 'combat_end', {
    mob: { entity_id: infoMob.entity_id, name: infoMob.name },
    decision: decision.decision,
    outcome,
    hits: combate ? combate.hits : 0,
    weapon: combate ? combate.weapon : null,
    flee: huida,
    health_start: saludInicio,
    health_end: saludFin,
    damage_taken: saludInicio != null && saludFin != null ? round2(Math.max(0, saludInicio - saludFin)) : null,
    duration_ms: Date.now() - inicio
  });
}

async function comer(bot, profile, sesion, comida) {
  sesion.actividad = 'eating';
  const antes = bot.food;
  try {
    await equipar(bot, comida);
    await conTimeout(bot.consume(), 5000);
    registrarEvento(bot, profile, sesion, 'food_eaten', {
      item: comida.name, food_before: antes, food_after: bot.food
    });
  } catch (err) {
    registrarEvento(bot, profile, sesion, 'food_eaten', {
      item: comida.name, food_before: antes, food_after: bot.food, error: err.message
    });
  }
}

async function cazar(bot, profile, sesion, presa) {
  sesion.actividad = 'hunting';
  const inicio = Date.now();
  const infoPresa = describirEntidad(bot, presa);

  const resultado = await atacar(bot, sesion, presa, { interrumpible: true });
  if (resultado.outcome === 'target_killed' && !debeParar(sesion)) {
    await recogerItems(bot, sesion, presa.position.clone(), 6);
  }

  registrarEvento(bot, profile, sesion, 'hunt_end', {
    animal: { entity_id: infoPresa.entity_id, name: infoPresa.name },
    outcome: resultado.outcome,
    hits: resultado.hits,
    weapon: resultado.weapon,
    duration_ms: Date.now() - inicio
  });
}

// Encuentro con otro bot: saludar y, a veces, regalarle madera
async function socializar(bot, profile, sesion, otro) {
  sesion.actividad = 'socializing';
  sesion.ultimaInteraccion = Date.now();
  const distancia = round2(otro.position.distanceTo(bot.entity.position));

  try {
    await conTimeout(bot.lookAt(otro.position.offset(0, 1.6, 0)), 2000);
  } catch (_) { /* no es grave */ }

  const mensaje = elegir(SALUDOS).replace('{nombre}', otro.username);
  bot.chat(mensaje);
  registrarEvento(bot, profile, sesion, 'chat_sent', { to: otro.username, message: mensaje, context: 'greeting' });

  let regalo = null;
  const troncos = bot.inventory.items().find(i => esTronco(i.name) && i.count >= 4);
  if (troncos && Math.random() < profile.sociability) {
    try {
      await bot.toss(troncos.type, null, 2);
      regalo = { item: troncos.name, count: 2 };
      registrarEvento(bot, profile, sesion, 'item_given', { to: otro.username, item: troncos.name, count: 2 });
    } catch (_) { /* no pudo soltarlo */ }
  }

  registrarEvento(bot, profile, sesion, 'bot_encounter', {
    other_agent: otro.username, distance: distancia, greeted: true, gift: regalo
  });
}

// Convertir un tronco en tablones (no necesita mesa de crafteo)
async function fabricarTablones(bot, profile, sesion) {
  sesion.actividad = 'crafting';
  const tronco = bot.inventory.items().find(i => esTronco(i.name));
  if (!tronco) return;

  const nombreTablon = tronco.name.replace(/_log$/, '_planks');
  const info = bot.registry.itemsByName[nombreTablon];
  const receta = info ? bot.recipesFor(info.id, null, 1, null)[0] : null;
  if (!receta) {
    registrarEvento(bot, profile, sesion, 'craft_failed', { item: nombreTablon, error: 'no_recipe' });
    return;
  }

  try {
    await conTimeout(bot.craft(receta, 1, null), 5000);
    registrarEvento(bot, profile, sesion, 'item_crafted', {
      item: nombreTablon, count: receta.result.count, consumed: [{ item: tronco.name, count: 1 }]
    });
  } catch (err) {
    registrarEvento(bot, profile, sesion, 'craft_failed', { item: nombreTablon, error: err.message });
  }
}

// ---------------------------------------------------------------------------
// Cerebro: elige qué hacer según prioridades
// ---------------------------------------------------------------------------

function elegirAccion(bot, profile, sesion) {
  // 1. Supervivencia: monstruo cerca
  const amenaza = detectarAmenaza(bot);
  if (amenaza) return { tipo: 'combat', objetivo: amenaza };

  // 2. Hambre: comer si tiene comida, si no, cazar
  if ((bot.food ?? 20) < HUNGER_THRESHOLD) {
    const comida = buscarComida(bot);
    if (comida) return { tipo: 'eat', objetivo: comida };
    const presa = buscarPresa(bot);
    if (presa) return { tipo: 'hunt', objetivo: presa };
  }

  // 3. Talar si ve un árbol (según su curiosidad)
  if (contarTroncos(bot) < MAX_LOGS && Math.random() < profile.curiosity) {
    const arbol = buscarArbol(bot, sesion);
    if (arbol) return { tipo: 'chop', objetivo: arbol };
  }

  // 4. Interactuar con otro bot cercano (según su sociabilidad)
  if (Date.now() - sesion.ultimaInteraccion > SOCIAL_COOLDOWN_MS && Math.random() < profile.sociability) {
    const otro = buscarCompanero(bot);
    if (otro) return { tipo: 'socialize', objetivo: otro };
  }

  // 5. De vez en cuando, fabricar tablones
  if (contarTroncos(bot) >= 4 && Math.random() < 0.15) return { tipo: 'craft' };

  // 6. Por defecto, explorar
  return { tipo: 'explore' };
}

async function cerebro(bot, profile, sesion) {
  while (sesion.activa) {
    if (!bot.entity || sesion.muerto) { await sleep(RETRY_DELAY_MS); continue; }

    const accion = elegirAccion(bot, profile, sesion);
    sesion.amenazaPendiente = false; // la amenaza (si la hay) se atiende ahora

    try {
      switch (accion.tipo) {
        case 'combat':    await enfrentarAmenaza(bot, profile, sesion, accion.objetivo); break;
        case 'eat':       await comer(bot, profile, sesion, accion.objetivo); break;
        case 'hunt':      await cazar(bot, profile, sesion, accion.objetivo); break;
        case 'chop':      await talarArbol(bot, profile, sesion, accion.objetivo); break;
        case 'socialize': await socializar(bot, profile, sesion, accion.objetivo); break;
        case 'craft':     await fabricarTablones(bot, profile, sesion); break;
        default:          await explorar(bot, profile, sesion);
      }
    } catch (err) {
      registrarEvento(bot, profile, sesion, 'activity_error', { action: accion.tipo, error: err.message });
    }

    if (!sesion.activa) break;
    sesion.actividad = 'idle';
    // Pausa personalizada según el perfil (se corta si aparece un monstruo)
    await esperar(sesion, profile.pauseMs);
  }
}

// Vigila monstruos y corta la acción en curso si aparece uno
function vigilarAmenazas(bot, profile, sesion) {
  if (!bot.entity || sesion.muerto) return;
  if (sesion.actividad === 'fighting' || sesion.actividad === 'fleeing') return;

  const mob = detectarAmenaza(bot);
  if (!mob) return;

  const ahora = Date.now();
  const vistoEn = sesion.amenazasVistas.get(mob.id);
  if (!vistoEn || ahora - vistoEn > 30000) {
    sesion.amenazasVistas.set(mob.id, ahora);
    registrarEvento(bot, profile, sesion, 'threat_detected', {
      mob: describirEntidad(bot, mob), interrupted_activity: sesion.actividad
    });
  }

  if (!sesion.amenazaPendiente) {
    sesion.amenazaPendiente = true;
    bot.pathfinder.stop();
    try { bot.stopDigging(); } catch (_) { /* no estaba picando */ }
  }
}

// Registra chunks nuevos y cambios de bioma (exploración acumulada por bot)
function registrarDescubrimientos(bot, profile, sesion) {
  const estado = sesion.estado;
  const pos = bot.entity.position;
  if (!estado.spawn) estado.spawn = { x: pos.x, z: pos.z };

  const telem = capturarTelemetria(bot, sesion);
  const chunkX = Math.floor(pos.x / 16);
  const chunkZ = Math.floor(pos.z / 16);
  const clave = `${chunkX},${chunkZ}`;
  if (!estado.chunks.has(clave)) {
    estado.chunks.add(clave);
    registrarEvento(bot, profile, sesion, 'chunk_discovered', {
      chunk_x: chunkX, chunk_z: chunkZ, biome: telem.biome, total_chunks_discovered: estado.chunks.size
    });
  }

  if (telem.biome && telem.biome !== 'unknown' && telem.biome !== estado.bioma) {
    if (estado.bioma) {
      registrarEvento(bot, profile, sesion, 'biome_change', { from_biome: estado.bioma, to_biome: telem.biome });
    }
    estado.bioma = telem.biome;
  }

  // Cambios del entorno (cada bot los registra: hay duplicados a propósito, como en el chat)
  const periodo = periodoDelDia(bot.time?.timeOfDay ?? null);
  if (periodo && periodo !== estado.periodo) {
    if (estado.periodo) {
      registrarEvento(bot, profile, sesion, 'period_change', { from_period: estado.periodo, to_period: periodo });
    }
    estado.periodo = periodo;
  }
  const clima = climaActual(bot);
  if (clima !== estado.clima) {
    if (estado.clima) {
      registrarEvento(bot, profile, sesion, 'weather_change', { from_weather: estado.clima, to_weather: clima });
    }
    estado.clima = clima;
  }
}

// Censo de entidades alrededor del bot, agrupado por tipo y nombre
function censoEntorno(bot) {
  const pos = bot.entity.position;
  const conteo = {};
  let hostilMasCercano = null;
  let total = 0;
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || !e.position) continue;
    const d = e.position.distanceTo(pos);
    if (d > ENV_RADIUS) continue;
    const tipo = esHostil(e) ? 'hostile' : (e.type ?? 'other');
    const nombre = e.type === 'player' ? (NOMBRES_BOTS.has(e.username) ? 'bot' : 'human') : (e.name ?? 'unknown');
    conteo[tipo] ??= {};
    conteo[tipo][nombre] = (conteo[tipo][nombre] ?? 0) + 1;
    total++;
    if (tipo === 'hostile' && (!hostilMasCercano || d < hostilMasCercano.distance)) {
      hostilMasCercano = { name: e.name, distance: round2(d) };
    }
  }
  return { radius: ENV_RADIUS, total_entities: total, by_type: conteo, nearest_hostile: hostilMasCercano };
}

// Entidad (por id de red) descrita para el log; null si no existe
function entidadPorId(bot, id) {
  const e = id >= 0 ? bot.entities[id] : null;
  return e ? describirEntidad(bot, e) : null;
}

// ---------------------------------------------------------------------------
// Ciclo de vida del bot
// ---------------------------------------------------------------------------

// `intento` cuenta las reconexiones fallidas seguidas, para el backoff exponencial
function crearBot(profile, intento = 0) {
  console.log(`[Spawn] Conectando a ${profile.name} (${profile.gender})${intento ? ` [intento ${intento + 1}]` : ''}...`);

  const bot = mineflayer.createBot({
    host: 'localhost',
    port: PORT,
    username: profile.name,
    version: '26.1'
  });

  bot.loadPlugin(pathfinder);

  // Estado de la sesión (una sesión = una conexión al servidor)
  const sesion = {
    id: crypto.randomUUID(),
    estado: estadoDe(profile), // persiste entre reconexiones
    activa: true,
    actividad: 'connecting',
    intervalos: [],
    inicio: null,
    spawns: 0,
    muertes: 0,
    muerto: false,
    vidaInicio: null,      // Momento del último (re)spawn, para medir tiempo de vida
    saludPrevia: null,
    ultimoDanio: null,
    amenazaPendiente: false,
    amenazasVistas: new Map(),
    ultimaInteraccion: 0,
    idsTroncos: [],
    dificultad: null,
    ultimoDamageEvent: null, // último paquete damage_event recibido sobre este bot
    mensajeMuerte: null,
    xpPrevia: null
  };

  // --- Datos que mineflayer no expone bien en la 26.1: se leen del paquete directamente ---
  bot._client.on('registry_data', paquete => {
    if (paquete.id === 'minecraft:damage_type' && Array.isArray(paquete.entries)) {
      tiposDanio = paquete.entries.map(e => e.key.replace(/^minecraft:/, ''));
    }
  });
  // mineflayer traduce mal este paquete en la 26.1 (bot.game.difficulty queda undefined)
  bot._client.on('difficulty', paquete => { sesion.dificultad = paquete.difficulty ?? null; });

  // Causa real del daño: tipo (fall, mob_attack, drown...) y entidades responsables
  bot._client.on('damage_event', paquete => {
    if (!bot.entity || paquete.entityId !== bot.entity.id) return;
    sesion.ultimoDamageEvent = {
      damage_type: tiposDanio[paquete.sourceTypeId] ?? `id_${paquete.sourceTypeId}`,
      attacker: entidadPorId(bot, paquete.sourceCauseId - 1),       // quien causó el daño
      direct_source: entidadPorId(bot, paquete.sourceDirectId - 1), // p. ej. la flecha
      at: Date.now()
    };
  });

  // Mensaje de muerte oficial ("X was slain by Zombie")
  bot._client.on('death_combat_event', paquete => {
    if (!bot.entity || paquete.playerId !== bot.entity.id) return;
    try {
      const ChatMessage = require('prismarine-chat')(bot.registry);
      sesion.mensajeMuerte = ChatMessage.fromNotch(paquete.message).toString();
    } catch (_) {
      sesion.mensajeMuerte = null;
    }
  });

  bot.on('spawn', () => {
    sesion.spawns += 1;
    sesion.muerto = false;
    sesion.saludPrevia = bot.health ?? null;
    sesion.vidaInicio = Date.now();

    if (sesion.spawns > 1) {
      // Reaparición tras una muerte
      sesion.actividad = 'idle';
      registrarEvento(bot, profile, sesion, 'respawn', { deaths_in_session: sesion.muertes });
      return;
    }

    // Primer spawn de la sesión
    console.log(`[OK] ${profile.name} en el mundo.`);
    sesion.inicio = Date.now();
    sesion.actividad = 'idle';
    sesion.idsTroncos = bot.registry.blocksArray.filter(b => esTronco(b.name)).map(b => b.id);

    registrarEvento(bot, profile, sesion, 'session_start', {
      server: { host: 'localhost', port: PORT, brand: bot.game.serverBrand ?? null },
      version: bot.version,
      world: {
        level_type: bot.game.levelType ?? null,
        hardcore: bot.game.hardcore ?? null,
        min_y: bot.game.minY ?? null,
        height: bot.game.height ?? null,
        max_players: bot.game.maxPlayers ?? null,
        view_distance: bot.game.serverViewDistance ?? null,
        world_spawn: bot.spawnPoint ? posicion(bot.spawnPoint) : null
      },
      damage_types_known: tiposDanio.length,
      chunks_discovered_before: sesion.estado.chunks.size
    });

    // Configurar movimientos una sola vez
    const movimientos = new Movements(bot);
    movimientos.canDig = false; // No romper bloques al caminar (solo al talar)
    bot.pathfinder.setMovements(movimientos);

    sesion.intervalos.push(
      setInterval(() => {
        if (!bot.entity) return;
        registrarEvento(bot, profile, sesion, 'heartbeat');
        registrarDescubrimientos(bot, profile, sesion);
      }, HEARTBEAT_MS),
      setInterval(() => vigilarAmenazas(bot, profile, sesion), THREAT_CHECK_MS),
      setInterval(() => {
        if (!bot.entity) return;
        const items = resumenInventario(bot);
        registrarEvento(bot, profile, sesion, 'inventory_snapshot', {
          items,
          distinct_items: items.length,
          total_items: items.reduce((s, i) => s + i.count, 0),
          free_slots: bot.inventory.emptySlotCount()
        });
      }, INVENTORY_SNAPSHOT_MS),
      setInterval(() => {
        if (!bot.entity) return;
        registrarEvento(bot, profile, sesion, 'environment_snapshot', censoEntorno(bot));
      }, ENV_SNAPSHOT_MS)
    );

    // Iniciar el comportamiento autónomo
    cerebro(bot, profile, sesion);
  });

  // 'health' se emite cuando cambia la salud o el hambre
  bot.on('health', () => {
    const anterior = sesion.saludPrevia;
    const actual = bot.health;
    sesion.saludPrevia = actual;

    if (anterior == null || actual == null || actual >= anterior) return;

    const cercana = entidadCercana(bot);
    // damage_event llega justo antes que la actualización de salud
    const ev = sesion.ultimoDamageEvent && Date.now() - sesion.ultimoDamageEvent.at < 1000
      ? sesion.ultimoDamageEvent : null;
    sesion.ultimoDamageEvent = null;
    const detalles = {
      health_before: anterior,
      health_after: actual,
      damage: round2(anterior - actual),
      damage_type: ev ? ev.damage_type : null,     // causa real según el servidor
      attacker: ev ? ev.attacker : null,
      direct_source: ev ? ev.direct_source : null,
      probable_cause: causaProbable(bot, cercana), // heurística anterior (para comparar)
      nearest_entity: cercana
    };
    sesion.ultimoDanio = { ...detalles, at: new Date().toISOString() };
    registrarEvento(bot, profile, sesion, 'damage_taken', detalles);
  });

  bot.on('death', () => {
    sesion.muertes += 1;
    sesion.muerto = true;
    if (bot.pathfinder) bot.pathfinder.stop(); // Cortar la ruta en curso
    const tiempoVivo = sesion.vidaInicio ? Date.now() - sesion.vidaInicio : null;
    const actividad = sesion.actividad;
    sesion.actividad = 'dead';
    // Esperar un instante por si el mensaje de muerte llega después de la salud
    setTimeout(() => {
      registrarEvento(bot, profile, sesion, 'death', {
        deaths_in_session: sesion.muertes,
        time_alive_ms: tiempoVivo,
        activity_at_death: actividad,
        death_message: sesion.mensajeMuerte,
        last_damage: sesion.ultimoDanio
      });
      sesion.ultimoDanio = null;
      sesion.mensajeMuerte = null;
    }, 300);
  });

  bot.on('experience', () => {
    const previo = sesion.xpPrevia;
    sesion.xpPrevia = bot.experience.points;
    if (previo == null || bot.experience.points <= previo) return;
    registrarEvento(bot, profile, sesion, 'xp_gained', {
      points_gained: bot.experience.points - previo, level: bot.experience.level, total_points: bot.experience.points
    });
  });

  // Efectos de poción sobre el propio bot (veneno, regeneración...)
  bot.on('entityEffect', (entidad, efecto) => {
    if (entidad !== bot.entity) return;
    registrarEvento(bot, profile, sesion, 'effect_started', {
      effect: bot.registry.effects[efecto.id]?.name ?? String(efecto.id),
      amplifier: efecto.amplifier, duration_ticks: efecto.duration
    });
  });
  bot.on('entityEffectEnd', (entidad, efecto) => {
    if (entidad !== bot.entity) return;
    registrarEvento(bot, profile, sesion, 'effect_ended', {
      effect: bot.registry.effects[efecto.id]?.name ?? String(efecto.id)
    });
  });

  // Jugadores que entran o salen del servidor (bots y humanos)
  bot.on('playerJoined', jugador => {
    if (!sesion.inicio || jugador.username === bot.username) return;
    registrarEvento(bot, profile, sesion, 'player_joined', {
      username: jugador.username, is_bot: NOMBRES_BOTS.has(jugador.username)
    });
  });
  bot.on('playerLeft', jugador => {
    if (jugador.username === bot.username) return;
    registrarEvento(bot, profile, sesion, 'player_left', {
      username: jugador.username, is_bot: NOMBRES_BOTS.has(jugador.username)
    });
  });

  // Ítems que el bot recoge del suelo (madera, carne, regalos de otros bots...)
  bot.on('playerCollect', (recolector, recogido) => {
    if (!bot.entity || recolector.id !== bot.entity.id) return;
    let item = null;
    try { item = recogido.getDroppedItem(); } catch (_) { /* metadata incompleta */ }
    if (!item) return;
    registrarEvento(bot, profile, sesion, 'item_collected', { item: item.name, count: item.count });
  });

  // Mensajes de chat de otros (bots o jugadores). Cada bot lo registra por su cuenta,
  // así que un mismo mensaje aparece varias veces: buen ejercicio de deduplicación.
  bot.on('chat', (usuario, mensaje) => {
    if (usuario === bot.username) return;
    const esBot = NOMBRES_BOTS.has(usuario);
    registrarEvento(bot, profile, sesion, 'chat_received', { from: usuario, from_is_bot: esBot, message: mensaje });

    // Si un jugador humano lo menciona, responde con su estado
    if (!esBot && mensaje.toLowerCase().includes(profile.name.toLowerCase())) {
      const respuesta = `Estoy ${sesion.actividad}. Salud ${bot.health ?? '?'}, hambre ${bot.food ?? '?'}, ` +
        `${sesion.estado.chunks.size} chunks explorados.`;
      bot.chat(respuesta);
      registrarEvento(bot, profile, sesion, 'chat_sent', { to: usuario, message: respuesta, context: 'reply' });
    }
  });

  bot.on('kicked', reason => console.log(`[Kick] ${profile.name}:`, reason));
  bot.on('error', err => console.log(`Error en ${profile.name}:`, err.message));

  bot.once('end', reason => {
    sesion.activa = false;
    sesion.intervalos.forEach(clearInterval);

    // Solo registrar el fin si la sesión llegó a empezar
    if (sesion.inicio) {
      registrarEvento(bot, profile, sesion, 'session_end', {
        reason: String(reason),
        duration_ms: Date.now() - sesion.inicio,
        deaths_in_session: sesion.muertes,
        chunks_discovered_total: sesion.estado.chunks.size
      });
    }

    // Backoff exponencial: si la sesión llegó a funcionar, se reinicia el contador;
    // si ni siquiera conectó (servidor apagado), se espera cada vez más (5s, 10s, 20s... máx. 60s)
    const siguienteIntento = sesion.inicio ? 0 : intento + 1;
    const espera = Math.min(RECONNECT_DELAY_MS * 2 ** (siguienteIntento ? siguienteIntento - 1 : 0), RECONNECT_MAX_MS);

    console.log(`[End] ${profile.name} desconectado (${reason}). Reconectando en ${espera / 1000} s...`);
    setTimeout(() => crearBot(profile, siguienteIntento), espera);
  });
}

// Inicializar todos los bots con un pequeño desfase de conexión
BOTS_CONFIG.forEach((profile, index) => {
  setTimeout(() => crearBot(profile), index * 2500); // 2.5 segundos de separación entre cada ingreso
});
