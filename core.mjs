// Núcleo de la sincronización bidireccional Notion <-> app (Firestore).
// No habla con Notion ni con Firebase directamente: recibe dos "adaptadores"
// (notion y store), por eso se puede probar con datos simulados.
//
// Idea: de cada tarea emparejada se guarda cómo estaba en la última
// sincronización (la "base"). En cada pasada se compara CAMPO A CAMPO:
//   - solo cambió en Notion  -> se copia a la app
//   - solo cambió en la app  -> se copia a Notion
//   - cambió en los dos      -> gana Notion
//   - la tarea desapareció de un lado -> se borra en el otro
// Los títulos NUNCA se escriben en el registro (los registros de un repositorio
// público los puede ver cualquiera).

const collapse = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
// Clave para emparejar títulos: sin diferencias de Unicode, caracteres invisibles,
// espacios de más ni mayúsculas.
const INVISIBLE = /[\u200b-\u200d\u2060\ufeff\ufe0e\ufe0f]/g;
const key = (s) => collapse(String(s ?? '').normalize('NFC').replace(INVISIBLE, '')).toLowerCase();

export const FIELDS = ['title', 'done', 'important', 'myDay', 'category', 'place', 'project'];

/** Deja una tarea con los campos comparables (título sin espacios de más, etc.). */
export function normFields(n) {
  return {
    title: collapse(n.title),
    done: !!n.done,
    important: !!n.important,
    myDay: !!n.myDay,
    category: n.category || '',
    place: n.place || '',
    project: n.project || '',
  };
}

/** Tarea de la app -> forma comparable con la de Notion. */
export function appNormalized(task, maps, today) {
  return {
    title: task.title,
    done: !!task.done,
    important: !!task.important,
    myDay: task.myDay === today, // "en Mi día" = está marcada para HOY
    category: maps.optionName.get(task.categoryId) || '',
    place: maps.optionName.get(task.placeId) || '',
    project: maps.projectName.get(task.projectId) || '',
  };
}

/**
 * Notion admite varias categorías/lugares por tarea y la app solo una. Si el valor
 * de la app está entre los de Notion (aunque no sea el primero), no es una diferencia.
 */
function canon(a, page) {
  const out = { ...a };
  if (a.category && (page.categoriesAll || []).includes(a.category)) out.category = page.category;
  if (a.place && (page.placesAll || []).includes(a.place)) out.place = page.place;
  return out;
}

const sameBase = (a, b) => FIELDS.every((f) => normFields(a ?? {})[f] === normFields(b ?? {})[f]);

/** Empareja tareas sin pareja: por título y, si hay varias iguales, por fecha. */
function pairUnmapped(pages, tasks) {
  const group = (items, get) => {
    const m = new Map();
    for (const it of items) {
      const k = key(get(it));
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(it);
    }
    return m;
  };
  const pm = group(pages, (p) => p.title);
  const tm = group(tasks, (t) => t.title);
  const pairs = [];
  const usedPages = new Set();
  const usedTasks = new Set();
  const TOL = 10 * 60 * 1000; // 10 minutos

  for (const [k, ps] of pm) {
    const ts = tm.get(k);
    if (!ts) continue;
    const P = [...ps].sort((a, b) => a.createdTime - b.createdTime);
    const T = [...ts].sort((a, b) => a.createdAt - b.createdAt);
    if (P.length === T.length) {
      // mismo número a cada lado: se emparejan en orden de creación
      P.forEach((p, i) => {
        pairs.push([p, T[i]]);
        usedPages.add(p.id);
        usedTasks.add(T[i].id);
      });
    } else {
      // distinto número: cada una con la más cercana en el tiempo (máx. 10 min)
      for (const p of P) {
        let best = null;
        let bestD = Infinity;
        for (const t of T) {
          if (usedTasks.has(t.id)) continue;
          const d = Math.abs(t.createdAt - p.createdTime);
          if (d < bestD) {
            best = t;
            bestD = d;
          }
        }
        if (best && bestD <= TOL) {
          pairs.push([p, best]);
          usedPages.add(p.id);
          usedTasks.add(best.id);
        }
      }
    }
  }
  // Segunda pasada: tareas que han cambiado de título (o no coinciden) pero se crearon
  // a la vez. Se corrige la diferencia horaria que se ve en las ya emparejadas y solo
  // se aceptan parejas "mutuas" y muy cercanas en el tiempo.
  const leftoverPages = pages.filter((p) => !usedPages.has(p.id));
  const leftoverTasks = tasks.filter((t) => !usedTasks.has(t.id));
  if (pairs.length >= 10 && leftoverPages.length && leftoverTasks.length) {
    const diffs = pairs.map(([p, t]) => t.createdAt - p.createdTime).sort((a, b) => a - b);
    const offset = diffs[Math.floor(diffs.length / 2)];
    const TOL2 = 3 * 60 * 1000; // 3 minutos
    const nearest = (target, list, get) => {
      let best = null;
      let bestD = Infinity;
      for (const it of list) {
        const d = Math.abs(get(it) - target);
        if (d < bestD) {
          best = it;
          bestD = d;
        }
      }
      return { best, d: bestD };
    };
    for (const p of leftoverPages) {
      const { best: t, d } = nearest(p.createdTime + offset, leftoverTasks, (x) => x.createdAt);
      if (!t || d > TOL2 || usedTasks.has(t.id)) continue;
      const back = nearest(t.createdAt - offset, leftoverPages, (x) => x.createdTime);
      if (back.best?.id !== p.id) continue;
      pairs.push([p, t]);
      usedPages.add(p.id);
      usedTasks.add(t.id);
    }
  }

  return {
    pairs,
    newPages: pages.filter((p) => !usedPages.has(p.id)),
    newTasks: tasks.filter((t) => !usedTasks.has(t.id)),
  };
}

/**
 * Ejecuta una pasada de sincronización.
 *  - notion: { listTasks(), enabled, updateTask(id, patch), createTask(fields), archive(id) }
 *  - store:  { loadAll(), updateTask(id, patch, today), addTask(page, today), deleteTask(id),
 *              setState(pageId, taskId, base), deleteState(pageId) }
 *  - live:   false = solo prueba (no cambia nada)
 */
export async function runSync({
  notion,
  store,
  today,
  live,
  log = console.log,
  maxDeletes = 10,
  maxCreates = 25,
  allowBulk = false,
}) {
  const pages = await notion.listTasks();
  const data = await store.loadAll();
  const { tasks, state, maps } = data;

  // Solo se comparan los datos cuyas columnas existen en Notion
  const enabled = notion.enabled ?? new Set(FIELDS);
  const mask = (n) => {
    const m = { ...n };
    for (const f of FIELDS) if (!enabled.has(f)) m[f] = typeof n[f] === 'boolean' ? false : '';
    return m;
  };
  const appN = (task) => mask(appNormalized(task, maps, today));

  const stateByPage = new Map(state.map((s) => [s.pageId, s]));
  const stateByTask = new Map(state.map((s) => [s.taskId, s]));
  const pageById = new Map(pages.map((p) => [p.id, p]));
  const taskById = new Map(tasks.map((t) => [t.id, t]));

  const ops = {
    merges: [], // tareas emparejadas con algo que copiar: { task, page, toApp, toNotion, base }
    createInApp: [],
    createInNotion: [],
    deleteInApp: [],
    archiveInNotion: [],
    stateSet: [], // [pageId, taskId, base]
    stateDelete: [],
    conflicts: 0,
    unchanged: 0,
    paired: 0,
  };

  /** Primera vez que se emparejan: gana lo más reciente; en Mi día gana el "sí". */
  const mergeFirstTime = (page, task) => {
    const A = normFields(canon(appN(task), page));
    const N = normFields(page);
    // Sin historial previo: gana lo editado más recientemente (fecha de última
    // edición en Notion contra la de la última escritura en la app).
    const appNewer =
      Number.isFinite(task.updatedAt) && Number.isFinite(page.editedTime) && task.updatedAt > page.editedTime;
    const base = appNewer ? { ...A, myDay: A.myDay || N.myDay } : { ...N, myDay: N.myDay || A.myDay };
    const toApp = {};
    const toNotion = {};
    for (const f of FIELDS) {
      if (A[f] !== base[f]) toApp[f] = f === 'title' ? page.title : base[f];
      if (N[f] !== base[f]) toNotion[f] = f === 'title' ? task.title : base[f];
    }
    return { task, page, toApp, toNotion, base };
  };

  /** Pareja ya conocida: se mira campo a campo qué cambió y dónde. */
  const mergeWithBase = (page, task, rawBase) => {
    const A = normFields(canon(appN(task), page));
    const N = normFields(page);
    const B = normFields(rawBase);
    const toApp = {};
    const toNotion = {};
    const base = {};
    let conflicts = 0;
    for (const f of FIELDS) {
      if (A[f] === N[f]) {
        base[f] = A[f];
      } else if (A[f] === B[f]) {
        toApp[f] = f === 'title' ? page.title : N[f]; // solo cambió Notion
        base[f] = N[f];
      } else if (N[f] === B[f]) {
        toNotion[f] = f === 'title' ? task.title : A[f]; // solo cambió la app
        base[f] = A[f];
      } else {
        toApp[f] = f === 'title' ? page.title : N[f]; // cambió en los dos: gana Notion
        base[f] = N[f];
        conflicts++;
      }
    }
    return { task, page, toApp, toNotion, base, conflicts };
  };

  // 1) Tareas ya emparejadas en pasadas anteriores
  for (const s of state) {
    const page = pageById.get(s.pageId);
    const task = taskById.get(s.taskId);
    if (page && task) {
      const m = s.base ? mergeWithBase(page, task, s.base) : mergeFirstTime(page, task);
      ops.conflicts += m.conflicts || 0;
      if (Object.keys(m.toApp).length || Object.keys(m.toNotion).length) {
        ops.merges.push(m);
      } else {
        ops.unchanged++;
        if (!s.base || !sameBase(s.base, m.base)) ops.stateSet.push([s.pageId, s.taskId, m.base]);
      }
    } else if (page && !task) {
      ops.archiveInNotion.push(s.pageId); // borrada en la app
      ops.stateDelete.push(s.pageId);
    } else if (!page && task) {
      ops.deleteInApp.push(s.taskId); // borrada o archivada en Notion
      ops.stateDelete.push(s.pageId);
    } else {
      ops.stateDelete.push(s.pageId);
    }
  }

  // 2) Tareas sin pareja: se emparejan por título (primera vez) o son nuevas
  const freePages = pages.filter((p) => !stateByPage.has(p.id));
  const freeTasks = tasks.filter((t) => !stateByTask.has(t.id));
  const { pairs, newPages, newTasks } = pairUnmapped(freePages, freeTasks);
  for (const [page, task] of pairs) {
    ops.paired++;
    const m = mergeFirstTime(page, task);
    if (Object.keys(m.toApp).length || Object.keys(m.toNotion).length) ops.merges.push(m);
    else ops.stateSet.push([page.id, task.id, m.base]);
  }
  for (const page of newPages) ops.createInApp.push(page);
  for (const task of newTasks) ops.createInNotion.push(task);

  // 3) Resumen (solo números, nunca títulos)
  const pulls = ops.merges.filter((m) => Object.keys(m.toApp).length).length;
  const pushes = ops.merges.filter((m) => Object.keys(m.toNotion).length).length;
  const deletes = ops.deleteInApp.length + ops.archiveInNotion.length;
  const creates = ops.createInApp.length + ops.createInNotion.length;
  log(`Notion: ${pages.length} tareas · App: ${tasks.length} tareas · ya emparejadas: ${state.length}`);
  log(
    `Plan -> emparejar por primera vez: ${ops.paired} · sin cambios: ${ops.unchanged} · ` +
      `tareas con cambios Notion->app: ${pulls} · app->Notion: ${pushes} · ` +
      `campos en conflicto (gana Notion): ${ops.conflicts}`,
  );
  log(
    `Plan -> crear en app: ${ops.createInApp.length} · crear en Notion: ${ops.createInNotion.length} · ` +
      `borrar en app: ${ops.deleteInApp.length} · archivar en Notion: ${ops.archiveInNotion.length}`,
  );

  const byField = (side) => {
    const c = {};
    for (const m of ops.merges) for (const f of Object.keys(m[side])) c[f] = (c[f] || 0) + 1;
    return Object.entries(c).map(([f, n]) => `${f} ${n}`).join(', ') || 'ninguno';
  };
  log(`Detalle de campos -> Notion->app: ${byField('toApp')} · app->Notion: ${byField('toNotion')}`);

  // 4) Frenos de seguridad
  if (!allowBulk && deletes > maxDeletes) {
    throw new Error(
      `Frenado: esta pasada borraría ${deletes} tareas (máximo ${maxDeletes}). ` +
        `Si es correcto, ejecuta con ALLOW_BULK=1.`,
    );
  }
  if (!allowBulk && creates > maxCreates) {
    throw new Error(
      `Frenado: esta pasada crearía ${creates} tareas (máximo ${maxCreates}). ` +
        `Puede que el emparejamiento haya fallado. Si es correcto, ejecuta con ALLOW_BULK=1.`,
    );
  }

  if (!live) {
    log('MODO PRUEBA: no se ha cambiado nada.');
    return { applied: false, ops, pulls, pushes };
  }

  // 5) Aplicar
  let failures = 0;
  const attempt = async (what, fn) => {
    try {
      await fn();
    } catch (e) {
      failures++;
      log(`Error en "${what}": ${e.message}`);
    }
  };

  for (const m of ops.merges) {
    await attempt('sincronizar tarea', async () => {
      if (Object.keys(m.toApp).length) await store.updateTask(m.task.id, m.toApp, today);
      if (Object.keys(m.toNotion).length) await notion.updateTask(m.page.id, m.toNotion);
      // El estado solo se guarda si todo salió bien: si algo falla, se reintenta.
      await store.setState(m.page.id, m.task.id, m.base);
    });
  }
  for (const page of ops.createInApp) {
    await attempt('crear en app', async () => {
      const id = await store.addTask(page, today);
      await store.setState(page.id, id, normFields(page));
    });
  }
  for (const task of ops.createInNotion) {
    await attempt('crear en Notion', async () => {
      const n = appN(task);
      const pageId = await notion.createTask(n);
      await store.setState(pageId, task.id, normFields(n));
    });
  }
  for (const taskId of ops.deleteInApp) {
    await attempt('borrar en app', () => store.deleteTask(taskId));
  }
  for (const pageId of ops.archiveInNotion) {
    await attempt('archivar en Notion', () => notion.archive(pageId));
  }
  for (const [pageId, taskId, base] of ops.stateSet) {
    await attempt('guardar estado', () => store.setState(pageId, taskId, base));
  }
  for (const pageId of ops.stateDelete) {
    await attempt('limpiar estado', () => store.deleteState(pageId));
  }

  log(
    failures
      ? `Terminado con ${failures} error(es); se reintentarán en la próxima pasada.`
      : 'Terminado sin errores.',
  );
  return { applied: true, ops, pulls, pushes, failures };
}
