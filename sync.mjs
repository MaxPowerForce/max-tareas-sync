// Punto de entrada: lee los secretos del entorno y lanza una pasada de sincronización.

import { PROPS } from './config.mjs';
import { runSync } from './core.mjs';
import { createNotionClient } from './notion.mjs';
import { createFirestoreStore } from './store.mjs';

function need(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`Falta el secreto ${name}. Revisa Settings > Secrets and variables > Actions.`);
    process.exit(1);
  }
  return v;
}

const token = need('NOTION_TOKEN');
const databaseId = need('NOTION_DATABASE_ID');
const uid = need('FIREBASE_UID');

let serviceAccount;
try {
  serviceAccount = JSON.parse(need('FIREBASE_SERVICE_ACCOUNT'));
} catch {
  console.error('FIREBASE_SERVICE_ACCOUNT no es un JSON válido: pega el contenido completo del archivo.');
  process.exit(1);
}

// "Hoy" según tu zona horaria (los servidores de GitHub van en UTC)
const tz = process.env.TZ_NAME || 'Europe/Madrid';
const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: tz,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date()); // 2026-12-14

// ¿Aplicar cambios o solo probar?
//  - Ejecución manual: según lo que elijas en el botón "Run workflow".
//  - Ejecución automática (cada pocos minutos): solo si existe la variable SYNC_LIVE = true.
const live =
  process.env.EVENT_NAME === 'workflow_dispatch'
    ? process.env.INPUT_MODE === 'aplicar'
    : process.env.VAR_LIVE === 'true';

console.log(`Sincronización · día ${today} (${tz}) · modo: ${live ? 'APLICAR' : 'PRUEBA'}`);

try {
  const notion = createNotionClient({ token, databaseId, props: PROPS });
  const store = createFirestoreStore({ serviceAccount: serviceAccount, uid });
  await runSync({
    notion,
    store,
    today,
    live,
    allowBulk: process.env.ALLOW_BULK === '1',
  });
} catch (e) {
  console.error(`ERROR: ${e.message}`);
  process.exit(1);
}
