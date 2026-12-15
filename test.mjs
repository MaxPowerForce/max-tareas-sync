// Pruebas con datos simulados (no tocan ni Notion ni Firebase).
// Ejecutar:  node test.mjs
import assert from 'node:assert/strict';
import { runSync, normFields } from './core.mjs';
import { createNotionClient, parseTaskPage, buildProperties } from './notion.mjs';
import { PROPS } from './config.mjs';

const TODAY = '2026-12-14';
const YESTERDAY = '2026-12-13';
const silent = () => {};
let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`  FALLA  ${name}\n`, e);
    process.exitCode = 1;
  }
};

// ---------------------------------------------------------------- simulados

/** Almacén (Firestore) simulado en memoria. */
function fakeStore({ tasks = [], options = [], projects = [], state = [] } = {}) {
  let n = 100;
  const s = { tasks, options, projects, state, calls: [] };
  const optionId = (kind, name) => {
    let o = s.options.find((x) => x.kind === kind && x.name === name);
    if (!o) {
      o = { id: `o${n++}`, kind, name };
      s.options.push(o);
    }
    return o.id;
  };
  const projectId = (name) => {
    let p = s.projects.find((x) => x.name === name);
    if (!p) {
      p = { id: `p${n++}`, name };
      s.projects.push(p);
    }
    return p.id;
  };
  return Object.assign(s, {
    async loadAll() {
      return {
        tasks: s.tasks.map((t) => ({ ...t })),
        state: s.state.map((x) => ({ ...x })),
        maps: {
          optionName: new Map(s.options.map((o) => [o.id, o.name])),
          projectName: new Map(s.projects.map((p) => [p.id, p.name])),
        },
      };
    },
    async updateTask(id, patch, today) {
      s.calls.push(['app.update', id, Object.keys(patch).sort().join(',')]);
      const t = s.tasks.find((x) => x.id === id);
      if ('title' in patch) t.title = patch.title.trim();
      if ('done' in patch) t.done = !!patch.done;
      if ('important' in patch) t.important = !!patch.important;
      if ('myDay' in patch) t.myDay = patch.myDay ? today : null;
      if ('category' in patch) t.categoryId = patch.category ? optionId('category', patch.category) : '';
      if ('place' in patch) t.placeId = patch.place ? optionId('place', patch.place) : '';
      if ('project' in patch) t.projectId = patch.project ? projectId(patch.project) : '';
    },
    async addTask(page, today) {
      s.calls.push(['app.add']);
      const id = `t${n++}`;
      s.tasks.push({
        id,
        title: page.title.trim(),
        done: page.done,
        important: page.important,
        myDay: page.myDay ? today : null,
        categoryId: page.category ? optionId('category', page.category) : '',
        placeId: page.place ? optionId('place', page.place) : '',
        projectId: page.project ? projectId(page.project) : '',
        createdAt: page.createdTime,
      });
      return id;
    },
    async deleteTask(id) {
      s.calls.push(['app.delete', id]);
      s.tasks = s.tasks.filter((t) => t.id !== id);
    },
    async setState(pageId, taskId, base) {
      s.state = s.state.filter((x) => x.pageId !== pageId);
      s.state.push({ pageId, taskId, base });
    },
    async deleteState(pageId) {
      s.state = s.state.filter((x) => x.pageId !== pageId);
    },
  });
}

const mkTask = (id, title, o = {}) => ({
  id,
  title,
  done: false,
  important: false,
  myDay: null,
  categoryId: '',
  placeId: '',
  projectId: '',
  createdAt: Date.parse('2026-01-01T10:00:00Z'),
  ...o,
});
const mkPage = (id, title, o = {}) => ({
  id,
  title,
  createdTime: Date.parse('2026-01-01T10:00:00Z'),
  done: false,
  important: false,
  myDay: false,
  category: '',
  place: '',
  project: '',
  ...o,
});

/** Notion simulado a nivel de adaptador (para probar el núcleo). */
function fakeNotion(pages, enabled) {
  const n = { pages, calls: [], enabled: enabled ?? new Set(['title', 'done', 'important', 'myDay', 'category', 'place', 'project']) };
  let c = 0;
  return Object.assign(n, {
    async listTasks() {
      return n.pages.map((p) => ({ ...p }));
    },
    async updateTask(id, patch) {
      n.calls.push(['notion.update', id, Object.keys(patch).sort().join(',')]);
      Object.assign(n.pages.find((p) => p.id === id), patch);
    },
    async createTask(fields) {
      n.calls.push(['notion.create']);
      const id = `pg${++c}`;
      n.pages.push(mkPage(id, fields.title, fields));
      return id;
    },
    async archive(id) {
      n.calls.push(['notion.archive', id]);
      n.pages = n.pages.filter((p) => p.id !== id);
    },
  });
}

const run = (notion, store, extra = {}) =>
  runSync({ notion, store, today: TODAY, live: true, log: silent, ...extra });

// ---------------------------------------------------------------- núcleo

console.log('Núcleo de sincronización');

await test('primera vez: empareja por título (incluidos duplicados) sin crear nada', async () => {
  const store = fakeStore({
    tasks: [
      mkTask('t1', 'Comprar pan'),
      mkTask('t2', 'Instalar Windows', { createdAt: 1000 }),
      mkTask('t3', 'Instalar Windows', { createdAt: 5000 }),
    ],
  });
  const notion = fakeNotion([
    mkPage('p1', 'comprar  pan'),
    mkPage('p2', 'Instalar Windows', { createdTime: 1000 }),
    mkPage('p3', 'Instalar Windows', { createdTime: 5000 }),
  ]);
  const r = await run(notion, store);
  assert.equal(r.ops.paired, 3);
  assert.equal(r.ops.createInApp.length + r.ops.createInNotion.length, 0);
  assert.equal(store.state.length, 3);
  assert.deepEqual(store.state.map((s) => s.taskId + s.pageId).sort(), ['t1p1', 't2p2', 't3p3']);
});

await test('primera vez: Mi día gana el "sí" (la app lo tenía en Mi día, Notion no)', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A', { myDay: TODAY })] });
  const notion = fakeNotion([mkPage('p1', 'A')]);
  await run(notion, store);
  assert.equal(notion.pages[0].myDay, true);
  assert.equal(store.tasks[0].myDay, TODAY);
});

await test('segunda pasada sin cambios: no hace nada', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A')] });
  const notion = fakeNotion([mkPage('p1', 'A')]);
  await run(notion, store);
  notion.calls.length = 0;
  store.calls.length = 0;
  const r = await run(notion, store);
  assert.equal(r.ops.unchanged, 1);
  assert.equal(notion.calls.length + store.calls.length, 0);
});

await test('cambio en la app -> se copia a Notion', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A')] });
  const notion = fakeNotion([mkPage('p1', 'A')]);
  await run(notion, store);
  store.tasks[0].done = true;
  store.tasks[0].important = true;
  await run(notion, store);
  assert.equal(notion.pages[0].done, true);
  assert.equal(notion.pages[0].important, true);
});

await test('cambio en Notion -> se copia a la app (título, categoría, proyecto)', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A')] });
  const notion = fakeNotion([mkPage('p1', 'A')]);
  await run(notion, store);
  Object.assign(notion.pages[0], { title: 'A renombrada', category: '🛒Comprar', project: 'Local Bar' });
  await run(notion, store);
  assert.equal(store.tasks[0].title, 'A renombrada');
  assert.equal(store.options.find((o) => o.id === store.tasks[0].categoryId).name, '🛒Comprar');
  assert.equal(store.projects.find((p) => p.id === store.tasks[0].projectId).name, 'Local Bar');
});

await test('cambian las dos partes: gana Notion', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A')] });
  const notion = fakeNotion([mkPage('p1', 'A')]);
  await run(notion, store);
  store.tasks[0].title = 'Título de la app';
  notion.pages[0].title = 'Título de Notion';
  const r = await run(notion, store);
  assert.equal(r.ops.conflicts, 1);
  assert.equal(store.tasks[0].title, 'Título de Notion');
});

await test('cambios en campos DISTINTOS de la misma tarea: se conservan los dos', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A')] });
  const notion = fakeNotion([mkPage('p1', 'A')]);
  await run(notion, store);
  store.tasks[0].important = true; // se cambia en la app
  notion.pages[0].done = true; // se cambia en Notion
  const r = await run(notion, store);
  assert.equal(r.ops.conflicts, 0);
  assert.equal(store.tasks[0].done, true);
  assert.equal(store.tasks[0].important, true);
  assert.equal(notion.pages[0].done, true);
  assert.equal(notion.pages[0].important, true);
});

await test('mismo campo cambiado en los dos lados: gana Notion y se cuenta como conflicto', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A')] });
  const notion = fakeNotion([mkPage('p1', 'A')]);
  await run(notion, store);
  store.tasks[0].title = 'Título de la app';
  notion.pages[0].title = 'Título de Notion';
  const r = await run(notion, store);
  assert.equal(r.ops.conflicts, 1);
  assert.equal(store.tasks[0].title, 'Título de Notion');
  assert.equal(notion.pages[0].title, 'Título de Notion');
});

await test('tras medianoche: Mi día caduca en la app aunque renombres la tarea en Notion', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A', { myDay: YESTERDAY })] });
  const notion = fakeNotion([mkPage('p1', 'A renombrada', { myDay: true })]);
  // estado de ayer: tarea "en Mi día" y con el título antiguo en los dos lados
  store.state.push({
    pageId: 'p1',
    taskId: 't1',
    base: normFields({ title: 'A', myDay: true }),
  });
  await run(notion, store);
  assert.equal(store.tasks[0].title, 'A renombrada'); // el cambio de Notion llega a la app
  assert.equal(notion.pages[0].myDay, false); // y Mi día se desmarca en Notion
  assert.equal(store.tasks[0].myDay, YESTERDAY); // la app no vuelve a poner Mi día
});

await test('si falla una escritura no se guarda el estado y se reintenta en la siguiente pasada', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A')] });
  const notion = fakeNotion([mkPage('p1', 'A')]);
  await run(notion, store);
  store.tasks[0].done = true;
  const original = notion.updateTask;
  notion.updateTask = async () => {
    throw new Error('Notion no responde');
  };
  const r1 = await run(notion, store);
  assert.equal(r1.failures, 1);
  assert.equal(notion.pages[0].done, false);
  notion.updateTask = original;
  await run(notion, store);
  assert.equal(notion.pages[0].done, true);
});

await test('borrar en la app -> se archiva en Notion', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A'), mkTask('t2', 'B')] });
  const notion = fakeNotion([mkPage('p1', 'A'), mkPage('p2', 'B')]);
  await run(notion, store);
  store.tasks = store.tasks.filter((t) => t.id !== 't1');
  await run(notion, store);
  assert.deepEqual(notion.pages.map((p) => p.id), ['p2']);
  assert.equal(store.state.length, 1);
});

await test('borrar/archivar en Notion -> se borra en la app', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A'), mkTask('t2', 'B')] });
  const notion = fakeNotion([mkPage('p1', 'A'), mkPage('p2', 'B')]);
  await run(notion, store);
  notion.pages = notion.pages.filter((p) => p.id !== 'p2');
  await run(notion, store);
  assert.deepEqual(store.tasks.map((t) => t.id), ['t1']);
  assert.equal(store.state.length, 1);
});

await test('tarea nueva en la app -> se crea en Notion; nueva en Notion -> se crea en la app', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A')] });
  const notion = fakeNotion([mkPage('p1', 'A')]);
  await run(notion, store);
  store.tasks.push(mkTask('t9', 'Nueva en la app', { important: true }));
  notion.pages.push(mkPage('p9', 'Nueva en Notion', { myDay: true, category: 'X' }));
  await run(notion, store);
  assert.ok(notion.pages.find((p) => p.title === 'Nueva en la app' && p.important));
  const created = store.tasks.find((t) => t.title === 'Nueva en Notion');
  assert.equal(created.myDay, TODAY);
  assert.equal(store.state.length, 3);
  // y la siguiente pasada ya no crea nada
  notion.calls.length = 0;
  store.calls.length = 0;
  await run(notion, store);
  assert.equal(notion.calls.length + store.calls.length, 0);
});

await test('Mi día: al cambiar de día se desmarca en Notion (igual que en la app)', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A', { myDay: YESTERDAY })] });
  const notion = fakeNotion([mkPage('p1', 'A', { myDay: true })]);
  // estado guardado ayer: ambas partes "en Mi día"
  store.state.push({ pageId: 'p1', taskId: 't1', base: normFields({ title: 'A', myDay: true }) });
  await run(notion, store);
  assert.equal(notion.pages[0].myDay, false);
  assert.equal(store.tasks[0].myDay, YESTERDAY); // la app no se toca
});

await test('Mi día: marcar la casilla en Notion pone la tarea en Mi día de hoy', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A')] });
  const notion = fakeNotion([mkPage('p1', 'A')]);
  await run(notion, store);
  notion.pages[0].myDay = true;
  await run(notion, store);
  assert.equal(store.tasks[0].myDay, TODAY);
  notion.pages[0].myDay = false;
  await run(notion, store);
  assert.equal(store.tasks[0].myDay, null);
});

await test('modo prueba: no cambia nada', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A'), mkTask('t2', 'Solo app')] });
  const notion = fakeNotion([mkPage('p1', 'A'), mkPage('p3', 'Solo Notion')]);
  const r = await run(notion, store, { live: false });
  assert.equal(r.applied, false);
  assert.equal(notion.calls.length + store.calls.length, 0);
  assert.equal(store.state.length, 0);
});

await test('freno: no borra más de 10 tareas de golpe', async () => {
  const tasks = Array.from({ length: 12 }, (_, i) => mkTask(`t${i}`, `Tarea ${i}`));
  const pages = tasks.map((t, i) => mkPage(`p${i}`, t.title));
  const store = fakeStore({ tasks });
  const notion = fakeNotion(pages);
  await run(notion, store);
  notion.pages = []; // p. ej. un fallo de la API devuelve la tabla vacía
  await assert.rejects(() => run(notion, store), /Frenado/);
  assert.equal(store.tasks.length, 12);
  await run(notion, store, { allowBulk: true });
  assert.equal(store.tasks.length, 0);
});

await test('freno: no crea más de 25 tareas de golpe (por si falla el emparejamiento)', async () => {
  const store = fakeStore({ tasks: Array.from({ length: 30 }, (_, i) => mkTask(`t${i}`, `Tarea ${i}`)) });
  const notion = fakeNotion([]);
  await assert.rejects(() => run(notion, store), /Frenado/);
  assert.equal(notion.pages.length, 0);
});

await test('si falta una columna en Notion (p. ej. Mi día) ese dato se ignora sin romper nada', async () => {
  const store = fakeStore({ tasks: [mkTask('t1', 'A', { myDay: TODAY })] });
  const notion = fakeNotion([mkPage('p1', 'A')], new Set(['title', 'done', 'important', 'category', 'place', 'project']));
  await run(notion, store);
  await run(notion, store);
  assert.equal(store.tasks[0].myDay, TODAY);
  assert.equal(notion.calls.length, 0);
});

// ---------------------------------------------------------------- Notion

console.log('Adaptador de Notion (API simulada)');

/** Servidor de Notion simulado: responde como la API REST. */
function fakeNotionServer() {
  const requests = [];
  const schemas = {
    db1: {
      properties: {
        Tarea: { type: 'title' },
        Terminado: { type: 'checkbox' },
        Prioritaria: { type: 'checkbox' },
        'Mi día': { type: 'checkbox' },
        Categoría: { type: 'multi_select' },
        Donde: { type: 'multi_select' },
        '🌱Proyecto': { type: 'relation', relation: { database_id: 'dbP' } },
      },
    },
    dbP: { properties: { Nombre: { type: 'title' } } },
  };
  const pages = new Map();
  let seq = 0;
  const text = (s) => [{ type: 'text', plain_text: s, text: { content: s } }];
  const add = (db, props) => {
    const id = `pg-${++seq}`;
    pages.set(id, { object: 'page', id, archived: false, created_time: `2026-01-0${(seq % 8) + 1}T10:00:00.000Z`, db, properties: props });
    return id;
  };
  const fromWrite = (props) => {
    const out = {};
    for (const [k, v] of Object.entries(props)) {
      if (v.title) out[k] = { title: v.title.map((t) => ({ plain_text: t.text.content })) };
      else out[k] = v;
    }
    return out;
  };
  const server = {
    requests,
    pages,
    add,
    text,
    pageSize: 2, // pequeño a propósito, para probar la paginación
    fetch: async (url, opts) => {
      const path = url.replace('https://api.notion.com/v1', '');
      const body = opts.body ? JSON.parse(opts.body) : {};
      requests.push({ method: opts.method, path, body });
      const res = (status, json) => ({
        ok: status < 300,
        status,
        headers: { get: () => null },
        json: async () => json,
        text: async () => JSON.stringify(json),
      });
      let m;
      if ((m = path.match(/^\/databases\/(\w+)$/)) && opts.method === 'GET') return res(200, schemas[m[1]]);
      if ((m = path.match(/^\/databases\/(\w+)\/query$/))) {
        const all = [...pages.values()].filter((p) => p.db === m[1] && !p.archived);
        const start = Number(body.start_cursor || 0);
        const slice = all.slice(start, start + server.pageSize);
        const more = start + server.pageSize < all.length;
        return res(200, { results: slice, has_more: more, next_cursor: more ? String(start + server.pageSize) : null });
      }
      if (path === '/pages' && opts.method === 'POST') {
        const id = add(body.parent.database_id, fromWrite(body.properties));
        return res(200, pages.get(id));
      }
      if ((m = path.match(/^\/pages\/([\w-]+)$/)) && opts.method === 'PATCH') {
        const p = pages.get(m[1]);
        if (body.archived !== undefined) p.archived = body.archived;
        if (body.properties) Object.assign(p.properties, fromWrite(body.properties));
        return res(200, p);
      }
      return res(404, { message: `ruta no simulada: ${opts.method} ${path}` });
    },
  };
  return server;
}

const taskProps = (srv, o) => ({
  Tarea: { title: srv.text(o.title) },
  Terminado: { checkbox: !!o.done },
  Prioritaria: { checkbox: !!o.important },
  'Mi día': { checkbox: !!o.myDay },
  Categoría: { multi_select: (o.cats || []).map((name) => ({ name })) },
  Donde: { multi_select: (o.places || []).map((name) => ({ name })) },
  '🌱Proyecto': { relation: (o.rel || []).map((id) => ({ id })) },
});

const mkClient = (srv) =>
  createNotionClient({ token: 't', databaseId: 'db1', props: PROPS, fetchImpl: srv.fetch, log: silent, writeDelayMs: 0 });

await test('lee todas las páginas (con paginación) y resuelve proyectos', async () => {
  const srv = fakeNotionServer();
  const proj = srv.add('dbP', { Nombre: { title: srv.text('Local Bar') } });
  for (let i = 0; i < 5; i++) srv.add('db1', taskProps(srv, { title: `T${i}`, rel: i === 0 ? [proj] : [], cats: i === 1 ? ['🛒Comprar', 'Otra'] : [] }));
  const list = await mkClient(srv).listTasks();
  assert.equal(list.length, 5);
  assert.equal(list[0].project, 'Local Bar');
  assert.equal(list[1].category, '🛒Comprar');
  assert.deepEqual(list[1].categoriesAll, ['🛒Comprar', 'Otra']);
});

await test('ignora las páginas archivadas', async () => {
  const srv = fakeNotionServer();
  const id = srv.add('db1', taskProps(srv, { title: 'Archivada' }));
  srv.add('db1', taskProps(srv, { title: 'Viva' }));
  srv.pages.get(id).archived = true;
  const list = await mkClient(srv).listTasks();
  assert.deepEqual(list.map((t) => t.title), ['Viva']);
});

await test('cambiar la categoría en la app conserva los otros valores de Notion', async () => {
  const srv = fakeNotionServer();
  const id = srv.add('db1', taskProps(srv, { title: 'T', cats: ['A', 'C'] }));
  const c = mkClient(srv);
  await c.listTasks();
  await c.updateTask(id, { category: 'B' });
  assert.deepEqual(srv.pages.get(id).properties.Categoría.multi_select.map((o) => o.name), ['B', 'C']);
  await c.updateTask(id, { category: '' });
  assert.deepEqual(srv.pages.get(id).properties.Categoría.multi_select, []);
});

await test('crear en Notion una tarea con proyecto nuevo crea también el proyecto', async () => {
  const srv = fakeNotionServer();
  const c = mkClient(srv);
  await c.listTasks();
  const id = await c.createTask({ title: 'Nueva', done: false, important: true, myDay: true, category: 'Una, con coma', place: '', project: 'Proyecto nuevo' });
  const page = srv.pages.get(id);
  assert.equal(page.properties.Tarea.title[0].plain_text, 'Nueva');
  assert.equal(page.properties['Mi día'].checkbox, true);
  assert.equal(page.properties.Categoría.multi_select[0].name, 'Una con coma');
  const projectPage = [...srv.pages.values()].find((p) => p.db === 'dbP');
  assert.equal(projectPage.properties.Nombre.title[0].plain_text, 'Proyecto nuevo');
  assert.equal(page.properties['🌱Proyecto'].relation[0].id, projectPage.id);
  // un segundo uso del mismo proyecto no lo duplica
  await c.createTask({ title: 'Otra', done: false, important: false, myDay: false, category: '', place: '', project: 'proyecto  NUEVO' });
  assert.equal([...srv.pages.values()].filter((p) => p.db === 'dbP').length, 1);
});

await test('archivar marca la página como archivada', async () => {
  const srv = fakeNotionServer();
  const id = srv.add('db1', taskProps(srv, { title: 'T' }));
  await mkClient(srv).archive(id);
  assert.equal(srv.pages.get(id).archived, true);
});

await test('error claro si falta una columna o tiene el tipo equivocado', async () => {
  const srv = fakeNotionServer();
  const c1 = createNotionClient({ token: 't', databaseId: 'db1', props: { ...PROPS, title: 'Nombre raro' }, fetchImpl: srv.fetch, log: silent, writeDelayMs: 0 });
  await assert.rejects(() => c1.listTasks(), /No encuentro la columna "Nombre raro".*"Tarea" \(title\)/);
  const c2 = createNotionClient({ token: 't', databaseId: 'db1', props: { ...PROPS, done: 'Categoría' }, fetchImpl: srv.fetch, log: silent, writeDelayMs: 0 });
  await assert.rejects(() => c2.listTasks(), /es de tipo "multi_select" y debería ser checkbox/);
});

await test('sin la columna "Mi día" funciona y la ignora', async () => {
  const srv = fakeNotionServer();
  const c = createNotionClient({ token: 't', databaseId: 'db1', props: { ...PROPS, myDay: 'No existe' }, fetchImpl: srv.fetch, log: silent, writeDelayMs: 0 });
  srv.add('db1', taskProps(srv, { title: 'T' }));
  await c.listTasks();
  assert.equal(c.enabled.has('myDay'), false);
  assert.equal(c.enabled.has('title'), true);
});

await test('buildProperties / parseTaskPage: ida y vuelta', async () => {
  const schema = { title: 'title', done: 'checkbox', important: 'checkbox', myDay: 'checkbox', category: 'select', place: 'multi_select', project: 'relation' };
  const props = buildProperties({ title: 'X', done: true, category: 'A', place: 'B', project: 'P' }, null, PROPS, schema, { projectId: 'id-p' });
  assert.deepEqual(props['Categoría'], { select: { name: 'A' } });
  assert.deepEqual(props['Donde'], { multi_select: [{ name: 'B' }] });
  assert.deepEqual(props['🌱Proyecto'], { relation: [{ id: 'id-p' }] });
  const page = {
    id: 'a',
    created_time: '2026-01-01T00:00:00.000Z',
    properties: {
      Tarea: { title: [{ plain_text: 'Hola ' }, { plain_text: 'mundo' }] },
      Terminado: { checkbox: true },
      Categoría: { select: { name: 'A' } },
      Donde: { multi_select: [{ name: 'B' }, { name: 'C' }] },
      '🌱Proyecto': { relation: [{ id: 'id-p' }] },
    },
  };
  const parsed = parseTaskPage(page, PROPS, schema, new Map([['id-p', 'P']]));
  assert.equal(parsed.title, 'Hola mundo');
  assert.equal(parsed.done, true);
  assert.equal(parsed.category, 'A');
  assert.deepEqual(parsed.placesAll, ['B', 'C']);
  assert.equal(parsed.project, 'P');
});

// ---------------------------------------------------------------- todo junto

console.log('Núcleo + adaptador de Notion juntos');

await test('flujo completo: emparejar, editar en los dos lados, borrar', async () => {
  const srv = fakeNotionServer();
  const proj = srv.add('dbP', { Nombre: { title: srv.text('Local Bar') } });
  srv.add('db1', taskProps(srv, { title: 'Comprar pan', cats: ['🛒Comprar', 'Otra'], rel: [proj] }));
  srv.add('db1', taskProps(srv, { title: 'Llamar al banco', done: true }));
  const store = fakeStore({
    tasks: [
      mkTask('t1', 'Comprar pan', { categoryId: 'oc', projectId: 'pp' }),
      mkTask('t2', 'Llamar al banco', { done: true }),
      mkTask('t3', 'Solo en la app', { important: true }),
    ],
    options: [{ id: 'oc', kind: 'category', name: '🛒Comprar' }],
    projects: [{ id: 'pp', name: 'Local Bar' }],
  });
  const notion = mkClient(srv);

  await runSync({ notion, store, today: TODAY, live: true, log: silent });
  assert.equal(store.state.length, 3);
  const titles = [...srv.pages.values()].filter((p) => p.db === 'db1').map((p) => p.properties.Tarea.title[0].plain_text);
  assert.ok(titles.includes('Solo en la app'));

  // la app cambia la categoría de "Comprar pan": en Notion se conserva "Otra"
  store.tasks.find((t) => t.id === 't1').categoryId = store.options.find((o) => o.id === 'oc').id;
  store.options.push({ id: 'o2', kind: 'category', name: 'Casa' });
  store.tasks.find((t) => t.id === 't1').categoryId = 'o2';
  await runSync({ notion, store, today: TODAY, live: true, log: silent });
  const pan = [...srv.pages.values()].find((p) => p.properties.Tarea?.title[0].plain_text === 'Comprar pan');
  assert.deepEqual(pan.properties.Categoría.multi_select.map((o) => o.name), ['Casa', 'Otra']);

  // en Notion se archiva "Llamar al banco": desaparece de la app
  const banco = [...srv.pages.values()].find((p) => p.properties.Tarea?.title[0].plain_text === 'Llamar al banco');
  banco.archived = true;
  await runSync({ notion, store, today: TODAY, live: true, log: silent });
  assert.ok(!store.tasks.find((t) => t.title === 'Llamar al banco'));

  // la app borra "Solo en la app": se archiva en Notion
  store.tasks = store.tasks.filter((t) => t.title !== 'Solo en la app');
  await runSync({ notion, store, today: TODAY, live: true, log: silent });
  const solo = [...srv.pages.values()].find((p) => p.properties.Tarea?.title[0].plain_text === 'Solo en la app');
  assert.equal(solo.archived, true);
});

console.log(`\n${passed} pruebas correctas${process.exitCode ? ' (HAY FALLOS)' : ''}`);
