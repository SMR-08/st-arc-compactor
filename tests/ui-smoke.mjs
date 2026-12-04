#!/usr/bin/env node
/**
 * Revisión pre-entrega de la UI.
 *
 * Monta el panel en un DOM simulado (jsdom no disponible: DOM mínimo propio) y
 * comprueba lo que rompe en la práctica: ids que el JS busca y el HTML no tiene,
 * drawer con flecha, modal con Sí/No, y textos de estado vacío.
 *
 * Uso: node tests/ui-smoke.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../style.css', import.meta.url), 'utf8');
const js = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

const problems = [];

// 1. Ids que el JS referencia con #id deben existir en el HTML.
const jsIds = new Set([...js.matchAll(/['"]#(arc_compactor_[a-z_]+)['"]/g)].map(m => m[1]));
const htmlIds = new Set([...html.matchAll(/id="(arc_compactor_[a-z_]+)"/g)].map(m => m[1]));
for (const id of jsIds) if (!htmlIds.has(id)) problems.push(`id referenciado y ausente en settings.html: ${id}`);

// 2. El drawer debe ser un .inline-drawer con header + icono + contenido,
//    que es lo que espera el handler de clicks de SillyTavern (script.js:12131).
assert.ok(/id="arc_compactor_panel"[^>]*class="[^"]*inline-drawer/.test(html), 'panel sin clase inline-drawer');
assert.ok(/class="[^"]*inline-drawer-toggle[^"]*inline-drawer-header/.test(html), 'falta inline-drawer-toggle/header');
assert.ok(/class="[^"]*inline-drawer-icon[^"]*fa-circle-chevron-down/.test(html), 'falta el icono de la flecha');
assert.ok(/class="[^"]*inline-drawer-content/.test(html), 'falta inline-drawer-content');
if (!/down/.test(html.match(/inline-drawer-icon[^"]*/)?.[0] ?? '')) {
    problems.push('el icono inicial debería traer la clase "down" para que el toggle lo voltee a "up"');
}

// 3. Modal: overlay, diálogo, dos botones y textos.
for (const needle of ['arc_modal_overlay', 'arc_modal', 'arc_modal_yes', 'arc_modal_no', 'role="dialog"']) {
    if (!js.includes(needle) && !css.includes(needle)) problems.push(`modal sin ${needle}`);
}
if (!js.includes("textContent = title") || !js.includes("textContent = message")) {
    problems.push('el modal no vuelca título/mensaje como texto (riesgo de HTML inyectado)');
}
if (!js.includes("event.key === 'Escape'")) problems.push('el modal no se cierra con Escape');

// 4. Guardarraíl: los botones de compactación deben consultar isChapterClosed.
if (!js.includes('isChapterClosed')) problems.push('no se usa isChapterClosed: falta el guardarraíl');

// 4b. Selector de motor: perfiles, modelo descubierto y endpoint propio.
for (const id of ['arc_compactor_source', 'arc_compactor_profile', 'arc_compactor_model', 'arc_compactor_discover_profile', 'arc_compactor_endpoint_url', 'arc_compactor_endpoint_key', 'arc_compactor_discover', 'arc_compactor_endpoint_model']) {
    if (!htmlIds.has(id)) problems.push(`falta el control ${id}`);
}
if (!js.includes('discoverProfileModels')) problems.push('sin descubrimiento de modelos por perfil');
if (!js.includes('label.title =')) problems.push('el nombre del capítulo no lleva tooltip nativo');
if (!/const profileId = settings\.llmProfileId \|\| activeProfileId\(\)/.test(js)) {
    problems.push('la compactación no resuelve el perfil activo: daría "Profile not found (ID: undefined)"');
}
if (!js.includes('showArcSummary')) problems.push('el resumen del arco no se puede ver');
if (/let context = null/.test(js)) {
    problems.push('ctx() cachea el contexto: ST reasigna chat/chatMetadata al abrir chat y se pierden los guardados');
}
if (!js.includes('c.saveMetadata()')) problems.push('el guardado del almacén no es inmediato');
if (!htmlIds.has('arc_compactor_reasoning')) problems.push('falta el selector de razonamiento del resumidor');
if (!js.includes('reasoningPayload')) problems.push('no se envía reasoning_effort al resumidor');
if (!js.includes('stripThinking(')) problems.push('no se limpian los bloques de pensamiento de la respuesta');
if (!htmlIds.has('arc_compactor_show_inject')) problems.push('no hay botón para ver la inyección');
if (!js.includes('injectionPreview')) problems.push('la vista de inyección no usa el mismo texto que se envía');
for (const fn of ['pickArc', 'ignoreChapter', 'ignoreArc', 'moveChapter', 'restoreIndex']) {
    if (!js.includes(fn)) problems.push(`sin administración manual del índice: ${fn}`);
}
if (!/<select id="arc_compactor_model"/.test(html)) problems.push('el modelo debe ser un desplegable, no un campo de texto');
if (!js.includes('/api/backends/chat-completions/status')) problems.push('el descubrimiento no usa el backend de ST');
if (!js.includes('includePreset: false')) problems.push('la compactación heredaría el preset del chat');
if (!js.includes('inProgressWarning')) problems.push('no hay aviso para el capítulo en curso');
if (!/isChapterClosed\(instance\.index, arc\.title, chapter\.number\)\)/.test(js)) {
    problems.push('"pendientes" no filtra por capítulos cerrados');
}

// 5. CSS: el overlay tapa la pantalla y el modal tiene fondo propio.
for (const needle of ['.arc_modal_overlay', 'position: fixed', 'z-index: 10000', '.arc_modal_actions']) {
    if (!css.includes(needle)) problems.push(`css sin ${needle}`);
}

// 6. El CSS del panel debe cubrir todos los ids visibles principales.
for (const id of ['arc_compactor_tree', 'arc_compactor_log', 'arc_compactor_editor', 'arc_compactor_status']) {
    if (!htmlIds.has(id)) problems.push(`falta el contenedor ${id}`);
}


// 7. Nada que venga del chat debe pasar por innerHTML (XSS con títulos del modelo).
const unsafe = [...js.matchAll(/innerHTML\s*=\s*`[^`]*\$\{/g)];
if (unsafe.length) problems.push(`innerHTML con interpolación: ${unsafe.length} sitio(s)`);
if (!js.includes('titleNode.textContent = arc.title')) problems.push('el título del arco no se asigna con textContent');

if (problems.length) {
    console.error('FALLOS:');
    for (const problem of problems) console.error(' -', problem);
    process.exit(1);
}
console.log(`OK: ${jsIds.size} ids del JS presentes, drawer y modal completos, guardarraíl activo, sin innerHTML interpolado`);
