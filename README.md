# Max Tareas ⇄ Notion

Sincroniza la app **Max Tareas** (Firebase) con tu tabla de **Notion**, en los dos sentidos, cada ~5 minutos, gratis, usando GitHub Actions.

## Qué se sincroniza

| Dato | Notion | App |
|---|---|---|
| Título | Tarea | título |
| Hecha | Terminado (casilla) | Completadas |
| Importante | Prioritaria (casilla) | estrella |
| Mi día | Mi día (casilla) | Mi día |
| Categoría | Categoría | categoría |
| Lugar | Donde | lugar |
| Proyecto | 🌱Proyecto (relación) | proyecto |

No se sincronizan: pasos, notas, orden, fecha de vencimiento.

## Reglas

- **Altas**: una tarea nueva en un lado aparece en el otro.
- **Bajas**: si borras (o archivas) una tarea en un lado, se borra (archiva) en el otro. En Notion queda en la papelera 30 días; en la app el borrado es definitivo.
- **Cambios**: se comparan campo a campo. Si cambias campos distintos en cada lado, se conservan los dos. Si cambias el *mismo* campo en los dos lados antes de sincronizar, gana Notion.
- **Mi día**: la casilla significa "está en Mi día **de hoy**". Igual que en la app, **se desmarca sola cada día**.
- **Categoría / Lugar / Proyecto con varios valores en Notion**: la app solo tiene uno. Solo se cambia el *primero* y se respetan los demás.
- **Frenos de seguridad**: si una pasada fuese a borrar más de 10 tareas o a crear más de 25, se detiene con un error (por si la API de Notion falla o devuelve la tabla vacía).
- **Privacidad**: el registro de ejecución **no muestra títulos**, solo números.

## Puesta en marcha

### 1. Notion
1. Entra en https://www.notion.so/profile/integrations → **New integration** (tipo *Internal*). Ponle de nombre "Max Tareas sync".
2. En *Capabilities* deja marcados **Read content**, **Update content** e **Insert content**.
3. Copia el **Internal Integration Secret** (empieza por `ntn_` o `secret_`). Es el `NOTION_TOKEN`. **No lo compartas con nadie.**
4. Abre tu tabla de tareas en Notion **como página completa** → menú `•••` (arriba a la derecha) → **Connections** → añade tu integración.
5. Haz lo mismo con la tabla de **Proyectos** (la que enlaza la columna 🌱Proyecto).
6. El `NOTION_DATABASE_ID` es el código de 32 letras y números de la dirección de tu tabla de tareas:
   `https://www.notion.so/tu-espacio/`**`0123456789abcdef0123456789abcdef`**`?v=...`

### 2. Firebase
1. Consola de Firebase → ⚙️ **Configuración del proyecto** → pestaña **Cuentas de servicio** → **Generar nueva clave privada**. Se descarga un archivo `.json`. Es el `FIREBASE_SERVICE_ACCOUNT` (se pega **entero**). **No lo compartas.**
2. **Authentication → Usuarios** → copia tu **UID de usuario**. Es el `FIREBASE_UID`.

### 3. GitHub
1. Crea una cuenta gratuita en https://github.com y un repositorio **público** (por ejemplo `max-tareas-sync`). Público = ejecuciones ilimitadas y gratis. Tus claves no se ven: se guardan como secretos.
2. Sube todos los archivos de esta carpeta (incluida la carpeta oculta `.github`): *Add file → Upload files*, arrastrando el contenido.
   - Si `.github` no se sube, crea el archivo a mano: *Add file → Create new file*, nombre `.github/workflows/sync.yml`, y pega el contenido.
3. **Settings → Secrets and variables → Actions → New repository secret**. Crea estos 4 secretos:
   - `NOTION_TOKEN`
   - `NOTION_DATABASE_ID`
   - `FIREBASE_SERVICE_ACCOUNT` (todo el contenido del `.json`)
   - `FIREBASE_UID`

### 4. Primera prueba (no cambia nada)
1. Pestaña **Actions** → *Sincronizar Notion* → **Run workflow** → modo **prueba**.
2. Abre la ejecución y lee el registro. Debe decir algo como:
   `emparejar por primera vez: 245 · crear en app: 0 · crear en Notion: 0 · borrar: 0`
3. Si hay errores (columna que no se encuentra, permisos...), el mensaje dice qué es. Los nombres de las columnas se ajustan en `config.mjs`.

### 5. Activar
- Haz una ejecución manual en modo **aplicar** y comprueba el resultado.
- Después, para que se ejecute sola cada 5 minutos: **Settings → Secrets and variables → Actions → pestaña Variables → New repository variable**, nombre `SYNC_LIVE`, valor `true`.
- Para pausarlo: borra esa variable (o pon otro valor). Las ejecuciones seguirán en modo prueba.

## Cosas que debes saber

- GitHub puede retrasar las ejecuciones programadas varios minutos y **las desactiva si el repositorio pasa 60 días sin actividad** (te avisa por email; se reactivan con un clic en Actions).
- Si una ejecución falla, GitHub te manda un email.
- Renombrar un proyecto en la app crea uno nuevo en Notion (el antiguo se queda). Renómbralo en Notion y se actualizará en la app.
- Para probar el código sin tocar nada real: `npm test`.
