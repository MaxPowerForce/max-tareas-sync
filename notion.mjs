// Adaptador de la API de Notion (llamadas REST directas, sin librerías).
// Usa la versión de API 2025-09-03 (tablas con "fuentes de datos").

const API = 'https://api.notion.com/v1';
const VERSION = '2025-09-03';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyOf = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
// Los nombres de opciones de Notion no pueden llevar comas y tienen máx. 100 caracteres.
const safeName = (s) => String(s ?? '').replace(/,/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);

/** Página de Notion -> tarea normalizada. (Pura: se puede probar sola.) */
export function parseTaskPage(page, props, schema, projectNames) {
  const P = page.properties || {};
  const text = (arr) => (arr || []).map((x) => x.plain_text ?? '').join('');
  const names = (prop, type) => {
    if (!prop) return [];
    if (type === 'multi_select') return (prop.multi_select || []).map((o) => o.name);
    return prop.select ? [prop.select.name] : [];
  };
  const categories = schema.category ? names(P[props.category], schema.category) : [];
  const places = schema.place ? names(P[props.place], schema.place) : [];
  const projectIds = schema.project ? (P[props.project]?.relation || []).map((r) => r.id) : [];
  return {
    id: page.id,
    createdTime: Date.parse(page.created_time),
    editedTime: Date.parse(page.last_edited_time),
    title: text(P[props.title]?.title),
    done: !!P[props.done]?.checkbox,
    important: schema.important ? !!P[props.important]?.checkbox : false,
    myDay: schema.myDay ? !!P[props.myDay]?.checkbox : false,
    category: categories[0] || '',
    categoriesAll: categories,
    place: places[0] || '',
    placesAll: places,
    project: projectNames.get(projectIds[0]) || '',
    projectIdsAll: projectIds,
  };
}

/**
 * Cambios -> propiedades de Notion. (Pura.)
 * En categoría, lugar y proyecto solo se cambia el PRIMER valor y se conservan
 * los demás que tuviera la tarea en Notion.
 */
export function buildProperties(patch, current, props, schema, resolved = {}) {
  const out = {};
  const selectValue = (type, rawName, all) => {
    const name = safeName(rawName);
    if (type === 'select') return { select: name ? { name } : null };
    const rest = (all || []).slice(1).filter((n) => n !== name);
    return { multi_select: (name ? [name, ...rest] : []).map((n) => ({ name: n })) };
  };
  if ('title' in patch) {
    out[props.title] = {
      title: [{ type: 'text', text: { content: String(patch.title ?? '').slice(0, 2000) } }],
    };
  }
  if ('done' in patch) out[props.done] = { checkbox: !!patch.done };
  if ('important' in patch && schema.important) out[props.important] = { checkbox: !!patch.important };
  if ('myDay' in patch && schema.myDay) out[props.myDay] = { checkbox: !!patch.myDay };
  if ('category' in patch && schema.category) {
    out[props.category] = selectValue(schema.category, patch.category, current?.categoriesAll);
  }
  if ('place' in patch && schema.place) {
    out[props.place] = selectValue(schema.place, patch.place, current?.placesAll);
  }
  if ('project' in patch && schema.project) {
    const id = resolved.projectId || '';
    const rest = (current?.projectIdsAll || []).slice(1).filter((x) => x !== id);
    out[props.project] = { relation: (id ? [id, ...rest] : []).map((x) => ({ id: x })) };
  }
  return out;
}

export function createNotionClient({
  token,
  databaseId,
  dataSourceId, // opcional: solo si la tabla tiene varias fuentes y no se elige sola
  props,
  fetchImpl = fetch,
  log = console.log,
  writeDelayMs = 350, // Notion admite ~3 peticiones por segundo
}) {
  let schema = null;
  let tasksSource = null; // id de la fuente de datos de las tareas
  let projectsSource = null; // id de la fuente de datos de los proyectos
  let projectTitleProp = null;
  const projectNames = new Map(); // id -> nombre
  const projectIdByKey = new Map(); // nombre normalizado -> id
  const parsedCache = new Map(); // id de página -> tarea normalizada

  async function api(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(API + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Notion-Version': VERSION,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.ok) return res.json();
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        const retry = Number(res.headers.get('retry-after')) * 1000;
        await sleep(retry > 0 ? retry : 1000 * 2 ** attempt);
        continue;
      }
      const text = await res.text().catch(() => '');
      throw new Error(`Notion ${method} ${path.split('?')[0]} -> ${res.status} ${text.slice(0, 300)}`);
    }
  }

  async function queryAll(sourceId) {
    const out = [];
    let cursor;
    do {
      const res = await api('POST', `/data_sources/${sourceId}/query`, {
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      for (const page of res.results) {
        if (page.object === 'page' && !page.archived && !page.in_trash) out.push(page);
      }
      cursor = res.has_more ? res.next_cursor : undefined;
    } while (cursor);
    return out;
  }

  /** Devuelve la fuente de datos de las tareas (su id y sus columnas). */
  async function pickTasksSource() {
    const hasColumns = (p) => p?.[props.title]?.type === 'title' && p?.[props.done]?.type === 'checkbox';
    if (dataSourceId) {
      const ds = await api('GET', `/data_sources/${dataSourceId}`);
      return { id: dataSourceId, properties: ds.properties || {} };
    }
    let db;
    try {
      db = await api('GET', `/databases/${databaseId}`);
    } catch (e) {
      // Quizá lo que se ha pegado es el ID de la fuente de datos y no el de la tabla
      try {
        const ds = await api('GET', `/data_sources/${databaseId}`);
        return { id: databaseId, properties: ds.properties || {} };
      } catch {
        throw e;
      }
    }
    const sources = db.data_sources || [];
    if (!sources.length) throw new Error('La tabla no tiene ninguna fuente de datos accesible para la conexión.');
    const loaded = [];
    for (const src of sources) {
      const ds = await api('GET', `/data_sources/${src.id}`);
      loaded.push({ id: src.id, name: src.name, properties: ds.properties || {} });
    }
    if (loaded.length === 1) return loaded[0];
    const matches = loaded.filter((x) => hasColumns(x.properties));
    if (matches.length === 1) {
      log(`La tabla tiene ${loaded.length} fuentes de datos; se usa la que tiene las columnas de tareas.`);
      return matches[0];
    }
    throw new Error(
      `La tabla tiene varias fuentes de datos (${loaded.map((x) => `"${x.name}" ${x.id}`).join(', ')}) ` +
        `y no puedo saber cuál es la de tareas. Guarda el ID correcto en el secreto NOTION_DATA_SOURCE_ID.`,
    );
  }

  async function loadSchema() {
    const source = await pickTasksSource();
    tasksSource = source.id;
    const p = source.properties;
    const describe = () =>
      Object.entries(p)
        .map(([n, v]) => `"${n}" (${v.type})`)
        .join(', ');
    const check = (field, types, required) => {
      const name = props[field];
      const prop = p[name];
      if (!prop) {
        if (required) {
          throw new Error(
            `No encuentro la columna "${name}" en la tabla de Notion. Columnas que veo: ${describe()}`,
          );
        }
        log(`Aviso: no existe la columna "${name}"; ese dato no se sincroniza.`);
        return null;
      }
      if (!types.includes(prop.type)) {
        throw new Error(
          `La columna "${name}" es de tipo "${prop.type}" y debería ser ${types.join(' o ')}.`,
        );
      }
      return prop.type;
    };
    schema = {
      title: check('title', ['title'], true),
      done: check('done', ['checkbox'], true),
      important: check('important', ['checkbox'], false),
      myDay: check('myDay', ['checkbox'], false),
      category: check('category', ['multi_select', 'select'], false),
      place: check('place', ['multi_select', 'select'], false),
      project: check('project', ['relation'], false),
    };

    if (schema.project) {
      try {
        const rel = p[props.project].relation || {};
        projectsSource = rel.data_source_id || null;
        if (!projectsSource && rel.database_id) {
          const rdb = await api('GET', `/databases/${rel.database_id}`);
          projectsSource = rdb.data_sources?.[0]?.id || null;
        }
        if (!projectsSource) throw new Error('sin fuente de datos de proyectos');
        const pds = await api('GET', `/data_sources/${projectsSource}`);
        projectTitleProp = Object.entries(pds.properties || {}).find(([, v]) => v.type === 'title')?.[0];
        if (!projectTitleProp) throw new Error('sin columna de título');
      } catch (e) {
        log(
          'Aviso: no puedo leer la tabla de proyectos (¿la has compartido con la conexión?). ' +
            'Los proyectos no se sincronizarán.',
        );
        schema.project = null;
      }
    }
  }

  async function loadProjects() {
    projectNames.clear();
    projectIdByKey.clear();
    for (const page of await queryAll(projectsSource)) {
      const name = (page.properties?.[projectTitleProp]?.title || []).map((x) => x.plain_text ?? '').join('');
      projectNames.set(page.id, name);
      if (name && !projectIdByKey.has(keyOf(name))) projectIdByKey.set(keyOf(name), page.id);
    }
  }

  async function ensureProjectPage(name) {
    const k = keyOf(name);
    if (projectIdByKey.has(k)) return projectIdByKey.get(k);
    const page = await api('POST', '/pages', {
      parent: { type: 'data_source_id', data_source_id: projectsSource },
      properties: { [projectTitleProp]: { title: [{ type: 'text', text: { content: name.slice(0, 2000) } }] } },
    });
    await sleep(writeDelayMs);
    projectIdByKey.set(k, page.id);
    projectNames.set(page.id, name);
    return page.id;
  }

  return {
    /** Datos que se sincronizan de verdad (según las columnas que existen). */
    get enabled() {
      const s = new Set(['title', 'done']);
      for (const f of ['important', 'myDay', 'category', 'place', 'project']) if (schema?.[f]) s.add(f);
      return s;
    },

    async listTasks() {
      if (!schema) await loadSchema();
      if (schema.project) await loadProjects();
      const pages = await queryAll(tasksSource);
      parsedCache.clear();
      const out = pages.map((pg) => parseTaskPage(pg, props, schema, projectNames));
      for (const t of out) parsedCache.set(t.id, t);
      return out;
    },

    async updateTask(pageId, patch) {
      const projectId =
        'project' in patch && schema.project && patch.project ? await ensureProjectPage(patch.project) : '';
      const properties = buildProperties(patch, parsedCache.get(pageId), props, schema, { projectId });
      if (!Object.keys(properties).length) return;
      await api('PATCH', `/pages/${pageId}`, { properties });
      await sleep(writeDelayMs);
    },

    async createTask(fields) {
      const projectId = schema.project && fields.project ? await ensureProjectPage(fields.project) : '';
      const properties = buildProperties(fields, null, props, schema, { projectId });
      const page = await api('POST', '/pages', {
        parent: { type: 'data_source_id', data_source_id: tasksSource },
        properties,
      });
      await sleep(writeDelayMs);
      return page.id;
    },

    async archive(pageId) {
      try {
        await api('PATCH', `/pages/${pageId}`, { in_trash: true });
      } catch (e) {
        if (!String(e.message).includes('-> 400')) throw e;
        await api('PATCH', `/pages/${pageId}`, { archived: true }); // versiones antiguas
      }
      await sleep(writeDelayMs);
    },
  };
}
