// Adaptador de Firestore (los datos de la app) usando firebase-admin.
// Estructura (la misma que usa la app): users/{uid}/tasks, projects, options
// y, solo para la sincronización, users/{uid}/syncState/{idDePáginaDeNotion}.

import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

// Colores de fondo para categorías/lugares nuevos (los mismos de la app, sin el gris)
const PALETTE = [
  0xffffcdd2, 0xffffe0b2, 0xfffff59d, 0xffc8e6c9, 0xffb2ebf2, 0xffbbdefb, 0xffd1c4e9, 0xfff8bbd0,
  0xffd7ccc8,
];
const keyOf = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

export function createFirestoreStore({ serviceAccount, uid }) {
  initializeApp({ credential: cert(serviceAccount) });
  const db = getFirestore();
  const root = db.collection('users').doc(uid);
  const col = (name) => root.collection(name);

  let optionIdByKey = new Map(); // "kind|nombre" -> id
  let projectIdByKey = new Map(); // nombre -> id
  let optionCount = { category: 0, place: 0 };

  async function ensureOption(kind, name) {
    const k = `${kind}|${keyOf(name)}`;
    if (optionIdByKey.has(k)) return optionIdByKey.get(k);
    const ref = await col('options').add({
      kind,
      name: name.trim(),
      color: PALETTE[optionCount[kind]++ % PALETTE.length],
      createdAt: Timestamp.now(),
    });
    optionIdByKey.set(k, ref.id);
    return ref.id;
  }

  async function ensureProject(name) {
    const k = keyOf(name);
    if (projectIdByKey.has(k)) return projectIdByKey.get(k);
    const ref = await col('projects').add({ name: name.trim(), createdAt: Timestamp.now() });
    projectIdByKey.set(k, ref.id);
    return ref.id;
  }

  return {
    async loadAll() {
      const [t, p, o, s] = await Promise.all(
        ['tasks', 'projects', 'options', 'syncState'].map((n) => col(n).get()),
      );
      const tasks = t.docs.map((d) => {
        const x = d.data();
        return {
          id: d.id,
          title: x.title ?? '',
          done: !!x.done,
          important: !!x.important,
          myDay: x.myDay ?? null,
          categoryId: x.categoryId ?? '',
          placeId: x.placeId ?? '',
          projectId: x.projectId ?? '',
          createdAt: x.createdAt?.toMillis?.() ?? 0,
          updatedAt: d.updateTime?.toMillis?.() ?? null,
        };
      });
      const optionName = new Map();
      const projectName = new Map();
      optionIdByKey = new Map();
      projectIdByKey = new Map();
      optionCount = { category: 0, place: 0 };
      for (const d of o.docs) {
        const x = d.data();
        optionName.set(d.id, x.name ?? '');
        optionIdByKey.set(`${x.kind}|${keyOf(x.name)}`, d.id);
        if (x.kind in optionCount) optionCount[x.kind]++;
      }
      for (const d of p.docs) {
        const x = d.data();
        projectName.set(d.id, x.name ?? '');
        projectIdByKey.set(keyOf(x.name), d.id);
      }
      const state = s.docs.map((d) => ({
        pageId: d.id,
        taskId: d.data().taskId,
        base: d.data().base ?? null,
      }));
      return { tasks, state, maps: { optionName, projectName } };
    },

    /** Notion -> app: aplica solo los campos que han cambiado. */
    async updateTask(id, patch, today) {
      const data = {};
      if ('title' in patch) data.title = String(patch.title ?? '').trim();
      if ('done' in patch) data.done = !!patch.done;
      if ('important' in patch) data.important = !!patch.important;
      if ('myDay' in patch) data.myDay = patch.myDay ? today : null;
      if ('category' in patch) data.categoryId = patch.category ? await ensureOption('category', patch.category) : '';
      if ('place' in patch) data.placeId = patch.place ? await ensureOption('place', patch.place) : '';
      if ('project' in patch) data.projectId = patch.project ? await ensureProject(patch.project) : '';
      await col('tasks').doc(id).update(data);
    },

    /** Notion -> app: crea una tarea nueva. Devuelve su id. */
    async addTask(page, today) {
      const ref = await col('tasks').add({
        title: String(page.title ?? '').trim(),
        projectId: page.project ? await ensureProject(page.project) : '',
        categoryId: page.category ? await ensureOption('category', page.category) : '',
        placeId: page.place ? await ensureOption('place', page.place) : '',
        done: !!page.done,
        important: !!page.important,
        dueDate: null,
        myDay: page.myDay ? today : null,
        notes: '',
        steps: [],
        createdAt: Timestamp.fromMillis(Number.isFinite(page.createdTime) ? page.createdTime : Date.now()),
      });
      return ref.id;
    },

    async deleteTask(id) {
      await col('tasks').doc(id).delete();
    },

    /** Guarda cómo estaba la tarea tras sincronizar (la "base" para la próxima vez). */
    async setState(pageId, taskId, base) {
      await col('syncState').doc(pageId).set({ taskId, base, updatedAt: Timestamp.now() });
    },

    async deleteState(pageId) {
      await col('syncState').doc(pageId).delete();
    },
  };
}
