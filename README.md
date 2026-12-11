# Arc Compactor (SillyTavern)

Extensión para chats de rol largos organizados por **arcos y capítulos**. Lee las
cabeceras que escribe el modelo, compacta capítulos y arcos en resúmenes detallados
y mantiene el contexto heredado sin ensuciar el chat.

## Razonamiento del resumidor

Ajuste aparte: **el modelo que resume puede pensar** (`Ninguno · Bajo · Medio · Alto · Extra alto`).
No tiene nada que ver con el razonamiento de la escena, que nunca se envía.

- Se manda como `reasoning_effort` (endpoint propio y perfil del Connection Manager).
- Sube `max_tokens` automáticamente (+2k bajo, +4k medio, +8k alto, +16k extra alto) porque el
  pensamiento se come parte de la salida y el resumen quedaría cortado.
- Si el proveedor rechaza el parámetro (400 con `reasoning`/`effort`/`thinking` en el error), se
  reintenta una vez sin él y se avisa en el registro.
- La respuesta se limpia de bloques delimitados (`<thinking>…</thinking>`, `<thought>`,
  `<analysis>`, y el cierre huérfano). La palabra "thinking" suelta en la prosa no se toca.

## Resumen de arco

El arco se resume con los resúmenes de SUS capítulos (nunca con los mensajes crudos) **más los
resúmenes completos de los arcos anteriores**, en este orden:

1. Se cuentan los capítulos y se mira cuánto presupuesto sobra.
2. Entra siempre el arco **inmediatamente anterior**, completo, aunque apriete.
3. Con lo que quede se añaden los más antiguos, del más reciente al más viejo; si uno no cabe,
   se para (no se recorta ninguno a medias).
4. El troceo de los capítulos usa el presupuesto restante.

El bloque previo va marcado como "ya ocurrió, no lo resumas" y alimenta la sección 1 del resumen.

## Índice manual

- **Mensajes ocultos**: `/hide` en SillyTavern marca el mensaje como `is_system`, y el índice y el
  transcript ya saltan los `is_system`. Ocultar es la forma limpia de sacar un OOC del alcance.
- **Ignorar capítulo / arco**: lo saca del árbol y de los pendientes sin tocar el chat.
- **Mover capítulo**: lo reasigna a otro arco (el chat no se modifica; solo cambia el agrupado).
- **Deshacer ajustes del índice**: revierte ignorados y movimientos.
- El nombre del capítulo se corta con puntos suspensivos; el `title` nativo muestra el completo.

## Qué resuelve

En un RP largo el modelo olvida los primeros arcos. Meter el historial completo en
cada turno no cabe; meter un resumen como mensaje contamina la memoria (otras
extensiones lo indexan como si fuera ficción nueva). Esta extensión:

- indexa el chat por sus cabeceras `[Arco: … | Cap. N: …]`;
- compacta un capítulo en un resumen rico (cadena causal, no sinopsis);
- compacta un arco entero usando sus resúmenes de capítulo;
- inyecta el **anclaje del arco anterior** en el bloque de sistema, delante del
  historial y sin crear ningún mensaje.

## Cómo funciona la inyección

`setExtensionPrompt(..., IN_PROMPT, 0, false, SYSTEM)`. En SillyTavern eso añade un
mensaje de sistema al bloque de contexto, **antes** del historial
(`public/scripts/openai.js:1440-1452`). Consecuencias:

- el modelo lo ve como contexto estable, no como la última instrucción (no "pisa");
- no entra en el array `chat`, así que el retain de otras extensiones (Hindsight,
  por ejemplo) no lo reindexa ni lo confunde con ficción.

La inyección va precedida de un encuadre: *"Contexto de arcos anteriores… referencia,
no narración; no lo repitas"*.

### Qué se inyecta de cada arco

- El arco **inmediatamente anterior** va con su **resumen completo**. Es el contexto que
  de verdad se usa, y con el anclaje solo se perdía el detalle causal de lo recién jugado.
- Los arcos **más antiguos** aportan únicamente su **anclaje final compacto**, del más
  reciente al más viejo.
- Presupuesto del bloque completo: 24.000 caracteres (≈6.000 tokens). El del arco
  inmediato entra siempre; los anclajes se añaden mientras quepan y, si alguno no cabe,
  se omite entero (no se recorta a medias) y se avisa en el texto con cuántos quedaron
  fuera. **Ver inyección** muestra el resultado exacto.

## Instalación

Copia la carpeta en `data/default-user/extensions/st-arc-compactor` y recarga
SillyTavern. El panel aparece en *Extensiones* → **Arc Compactor**.

Requisitos: SillyTavern con Connection Manager activo (para poder llamar al LLM de
compactación con un perfil). No requiere backend propio.

## Uso

1. El modelo escribe la cabecera al inicio de cada respuesta (la extensión puede
   inyectar la regla si tu preset no la trae).
2. Cuando termina un capítulo, pulsa **Compactar** en su fila. El resumen se guarda
   en el chat y se puede **Ver**, editar, **Guardar** o **Rehacer**.
3. Al cerrar un arco, **Cerrar arco** compacta todos sus capítulos y genera el
   resumen de arco con su sección *Anclaje final compacto*. Cuando empieza el arco
   siguiente se inyecta el **resumen completo** de ese arco; los anteriores ya solo
   aportan su anclaje.
4. **Exportar .md** descarga el arco con sus capítulos y resúmenes.

Si el capítulo o el arco no caben en la ventana del modelo, el trabajo se trocea:
capítulos con solapamiento entre trozos y una pasada final de unión; arcos en lotes
de capítulos más un repaso final.

### Guardarraíl de capítulo en curso

Solo los capítulos **cerrados** (hay otro capítulo después en el mismo arco, o un arco
posterior) se consideran compactables sin preguntar. El último capítulo del último arco
está en curso: su botón aparece como **Compactar (en curso)** y abre un aviso corto con
**Sí / No**. Lo mismo al cerrar el arco actual. El botón *Compactar pendientes* nunca
toca el capítulo en curso.

### Cierres por el modelo

Con *"El modelo puede pedir cierres"* activo, el LLM dispone de las herramientas
`arc_close_chapter` y `arc_close_arc`. Por defecto solo **avisan** y esperan tu
confirmación en el panel; con *"Ejecutarlos sin confirmar"* se ejecutan solos.

## Ajustes

| Ajuste | Por defecto | Qué hace |
|---|---|---|
| Activo | sí | Interruptor general de índice e inyección |
| Inyectar reglas de cabecera | sí | Añade la regla del formato de cabecera (útil si tu preset no la trae) |
| Inyectar memoria de arcos anteriores | sí | Resumen completo del último arco cerrado + anclaje de los anteriores |
| Motor | Perfil | *Perfil del Connection Manager* o *Endpoint propio* (URL + API key) |
| Perfil | activo | Perfil con el que se compacta; el desplegable lista los del Connection Manager |
| Modelo | el del perfil | Desplegable: se rellena con **Descubrir modelos** (no hay que escribir nada) |
| Endpoint | vacío | URL base y API key para un endpoint propio; **Descubrir modelos** llama a `/models` |
| Contexto | 0 (leer del perfil) | Ventana del modelo; 0 intenta leerla del perfil |
| Salida por pasada | 6000 | Tokens máximos por llamada de compactación |
| Solapamiento | 0.12 | Fracción de bloques repetidos entre trozos de un capítulo |

## Almacenamiento

Todo vive en `chatMetadata.arcCompactor` del chat actual:

```json
{
  "version": 1,
  "arcs": {
    "Título del arco": {
      "chapters": { "3": { "number": 3, "name": "…", "summary": "…", "updatedAt": 0 } },
      "summary": "…",
      "anchor": "## 9. Anclaje final compacto…"
    }
  }
}
```

Los datos viven **dentro del fichero del chat** (primera línea `chat_metadata` del `.jsonl`), así
que no se mezclan entre chats y **desaparecen al borrar el chat**. ST conserva copias en
`data/default-user/backups/`, que sí mantienen los resúmenes.

Por eso hay dos exportaciones:

- **Exportar .md** por arco: para leerlos fuera.
- **Exportar JSON** del almacén completo del chat, y **Importar JSON** con dos modos:
  *Combinar* (gana el capítulo con `updatedAt` más reciente) o *Reemplazar*. Sirve para conservar
  los resúmenes al borrar un chat, llevarlos a una rama o moverlos de instalación.

## Pruebas

```bash
npm test          # 29 tests + revisión de UI
node --test tests/*.test.js
node tests/ui-smoke.mjs
```

- `tests/core.test.js`: cabeceras (formato del preset y variantes), índice, troceo,
  anclaje, inyección, prompts y exportación.
- `tests/ui-smoke.mjs`: revisión pre-entrega de la UI — ids que el JS busca y el HTML debe
  tener, drawer con su flecha (lo que necesita el handler de clicks de ST), modal con Sí/No
  y Escape, y guardarraíl de capítulo en curso.
- `tests/st-sim.test.js`: simulador del comportamiento de SillyTavern que usa la
  extensión — `IN_PROMPT` antes del historial, `IN_CHAT` con profundidad dentro del
  historial, inyección fuera del array `chat`, flujo de herramientas con y sin
  confirmación, y compactación completa con un LLM falso.

## Casos edge

| Caso | Qué hace |
|---|---|
| Historia empezada antes de instalar la extensión | El panel muestra los tramos sin cabecera con **Adoptar y compactar**: crea un `Cap. 0 — Prólogo (adoptado)` en el último arco (o en "Prólogo") y resume ese material. |
| Mensajes sin cabecera entre capítulos | Cuentan como parte del capítulo anterior; si están antes del primero, salen como tramo adoptable. |
| Editas o haces swipe después de resumir | El resumen se marca **obsoleto** comparando una huella del material con la guardada. |
| Cambias el título del arco a mitad | Se crea un arco nuevo. Los resúmenes se indexan por título: si repites título, lo avisa. |
| Numeración hacia atrás o repetida | Aviso en el panel; se sigue pidiendo el capítulo por número. |
| Dos arcos con el mismo título | Comparten entrada de resumen (limitación conocida, se avisa en la consola). |
| Mensajes ocultos | Se incluyen en el resumen (siguen siendo historia); los de sistema no. |
| Chat ramificado / exportado | El almacén vive en el chat: un branch empieza sin resúmenes. Exporta `.md` antes. |
| Chats muy largos | El índice se recalcula solo si cambia la longitud o el último mensaje. |
| Arco anterior sin anclaje | No se inyecta nada: nunca se salta un arco intermedio para inyectar uno más viejo. |

## Límites conocidos

- La cabecera la escribe el modelo: si la omite, ese mensaje cuenta como parte del
  capítulo anterior. El panel lo avisa con advertencias en vez de inventar datos.
- Los resúmenes de capítulo no se inyectan por defecto; se consultan a mano.
- Sin Connection Manager no hay compactación (no se hace HTTP propio).
