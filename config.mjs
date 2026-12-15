// Nombres EXACTOS de las columnas de tu tabla de Notion.
// Si alguna se llama distinto, cámbialo aquí (respeta mayúsculas, tildes y emojis).
//
// Tipos que debe tener cada columna en Notion:
//   title      -> "Título" (la columna principal)
//   done       -> Casilla
//   important  -> Casilla
//   myDay      -> Casilla  (marcada = la tarea está en "Mi día" de HOY)
//   category   -> Selección múltiple (o Selección)
//   place      -> Selección múltiple (o Selección)
//   project    -> Relación (con tu tabla de proyectos)
export const PROPS = {
  title: 'Tarea',
  done: 'Terminado',
  important: 'Prioritaria',
  myDay: 'Mi día',
  category: 'Categoría',
  place: 'Donde',
  project: '🌱Proyecto',
};
