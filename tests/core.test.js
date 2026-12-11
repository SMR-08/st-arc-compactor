import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseHeader,
    headerOfMessage,
    buildIndex,
    transcriptOf,
    chunkBlocks,
    extractAnchor,
    buildInjection,
    buildChapterMessages,
    buildArcMessages,
    buildMergeMessages,
    toMarkdown,
    parseStoreJson,
    mergeStores,
    isChapterClosed,
    indexSignature,
    stripThinking,
    normalizeBaseUrl,
    parseModelsResponse,
    HEADER_RULES,
    INJECTION_PREAMBLE,
} from '../core.js';

const msg = (mes, extra = {}) => ({ mes, is_user: false, is_system: false, name: 'Narrador', ...extra });

test('Cabeceras: formato del preset y variantes toleradas', () => {
    assert.deepEqual(parseHeader('[Arco: El Eco de las Sombras | Cap. 3: Callejón B-7]'), {
        arcTitle: 'El Eco de las Sombras', chapterNumber: 3, chapterName: 'Callejón B-7',
        raw: '[Arco: El Eco de las Sombras | Cap. 3: Callejón B-7]',
    });
    assert.equal(parseHeader('**[Arco: Prueba | Capítulo 12 — La Grieta]**').chapterNumber, 12);
    assert.equal(parseHeader('Arco: Prueba · Cap 4: Nombre').chapterNumber, 4);
    assert.equal(parseHeader('Arco - Prueba | Chapter 7: Name').chapterNumber, 7);
    assert.equal(parseHeader('Arco: Solo arco sin capítulo').chapterNumber, null);
    assert.equal(parseHeader('Cap. 3: sin arco'), null);
    assert.equal(parseHeader('texto normal de la escena'), null);
    assert.equal(parseHeader(''), null);
});

test('Cabeceras: se leen de la primera línea no vacía del mensaje', () => {
    assert.equal(headerOfMessage(msg('\n\n[Arco: A | Cap. 2: B]\nresto')).chapterNumber, 2);
    assert.equal(headerOfMessage(msg('***[Arco: A | Cap. 5: B]***')).chapterNumber, 5, 'tolera markdown alrededor');
    assert.equal(headerOfMessage(msg('**[Arco: A | Cap. 5: B]**')).chapterNumber, 5);
    assert.equal(headerOfMessage(msg('**Kirara**: "Hola"')), null, 'el diálogo no es cabecera');
    assert.equal(headerOfMessage(null), null);
});

test('Índice: arcos, capítulos y rangos de mensajes', () => {
    const chat = [
        msg('[Arco: Uno | Cap. 1: Inicio]'),
        msg('escena 1'),
        msg('escena 2'),
        msg('[Arco: Uno | Cap. 2: Nudo]'),
        msg('escena 3'),
        msg('[Arco: Dos | Cap. 1: Otro]'),
        msg('escena 4'),
        msg('mensaje de sistema', { is_system: true }),
    ];
    const { arcs, warnings } = buildIndex(chat);
    assert.equal(arcs.length, 2);
    assert.equal(arcs[0].title, 'Uno');
    assert.equal(arcs[0].chapters.length, 2);
    assert.deepEqual(
        arcs[0].chapters.map(c => [c.number, c.start, c.end, c.count]),
        [[1, 0, 2, 3], [2, 3, 4, 2]],
    );
    assert.equal(arcs[1].title, 'Dos');
    assert.equal(arcs[1].chapters[0].count, 2);
    assert.equal(warnings.length, 0);
});

test('Índice: avisa de mensajes previos sin cabecera y de numeración hacia atrás', () => {
    const chat = [
        msg('antes de todo'),
        msg('[Arco: Uno | Cap. 5: Cinco]'),
        msg('x'),
        msg('[Arco: Uno | Cap. 2: Dos]'),
    ];
    const { arcs, warnings, orphans } = buildIndex(chat);
    assert.equal(arcs.length, 1);
    assert.equal(orphans.length, 1);
    assert.deepEqual([orphans[0].start, orphans[0].end, orphans[0].count], [0, 0, 1]);
    assert.ok(warnings.some(w => w.includes('sin cabecera')));
    assert.ok(warnings.some(w => w.includes('revisa la numeración')));
});

test('Transcripción: incluye hablante y omite mensajes de sistema', () => {
    const chat = [
        msg('[Arco: A | Cap. 1: X]', { is_user: true, name: 'Mateo' }),
        msg('segundo', { name: 'Kirara' }),
        msg('sistema', { is_system: true }),
    ];
    const text = transcriptOf(chat, 0, 2);
    assert.ok(text.includes('### Mateo'));
    assert.ok(text.includes('### Kirara'));
    assert.ok(!text.includes('sistema'));
});

test('Troceo: respeta presupuesto y solapa bloques', () => {
    const blocks = Array.from({ length: 10 }, (_, i) => ({ position: i, text: `b${i}`, tokens: 100 }));
    const chunks = chunkBlocks(blocks, 300, 0.2);
    assert.ok(chunks.length >= 4);
    for (const chunk of chunks) {
        const total = chunk.reduce((sum, block) => sum + block.tokens, 0);
        assert.ok(total <= 300 || chunk.length === 1, `trozo de ${total} tok`);
    }
    const flattened = chunks.flat().map(block => block.position);
    assert.ok(new Set(flattened).size === 10, 'todos los bloques aparecen');
    assert.ok(flattened.length > 10, 'hay solapamiento');
    assert.equal(chunkBlocks([], 300).length, 0);
});

test('Troceo: un bloque mayor que el presupuesto se parte por caracteres', () => {
    const big = { position: 0, text: 'x'.repeat(10000), tokens: 5000 };
    const chunks = chunkBlocks([big], 1000, 0);
    assert.ok(chunks.length >= 5);
    assert.equal(chunks.flat().map(b => b.text).join('').length, 10000);
});

test('Anclaje: extrae la sección final; si no existe, cae al final del texto', () => {
    const summary = [
        '# Arco 2', '## 1. Conexión', 'bla',
        '## 9. Anclaje final compacto para el siguiente arco', 'Aquí va el anclaje.',
    ].join('\n\n');
    assert.ok(extractAnchor(summary).startsWith('## 9. Anclaje final'));
    const plain = 'a'.repeat(300);
    assert.equal(extractAnchor(plain, 100).length, 100);
    assert.equal(extractAnchor(''), '');
});

test('Inyección: encuadre, título y anclaje; vacía sin anclaje', () => {
    const text = buildInjection({ arcTitle: 'Arco Uno', anchor: 'cuerpo' });
    assert.ok(text.includes('Arco cerrado: Arco Uno'));
    assert.ok(text.includes(INJECTION_PREAMBLE));
    assert.ok(text.endsWith('cuerpo'));
    assert.equal(buildInjection({ arcTitle: 'X', anchor: '   ' }), '');
});

test('Inyección: el inmediato completo y los antiguos por anclaje, con presupuesto', () => {
    const text = buildInjection({
        arcTitle: 'Actual',
        summary: 'RESUMEN COMPLETO',
        earlier: [{ title: 'B', anchor: 'a'.repeat(100) }, { title: 'A', anchor: 'b'.repeat(100) }],
        maxChars: 180,
    });
    assert.ok(text.includes('RESUMEN COMPLETO'));
    assert.ok(text.includes('--- Arco: B ---'));
    assert.ok(!text.includes('--- Arco: A ---'), 'el antiguo que no cabe se omite entero');
    assert.ok(text.includes('1 arco(s) más antiguos omitidos'));
});

test('Prompts: capítulo, unión y arco llevan el contexto necesario', () => {
    const chapter = buildChapterMessages({
        arcTitle: 'A', chapterNumber: 3, chapterName: 'N', partIndex: 0, partCount: 2,
        chunkText: 'material', isLast: false,
    });
    assert.equal(chapter[0].role, 'system');
    assert.ok(chapter[0].content.includes('archivista'));
    assert.ok(chapter[1].content.includes('trozo 1 de 2'));
    assert.ok(chapter[1].content.includes('--- INICIO DEL MATERIAL ---'));

    const last = buildChapterMessages({
        arcTitle: 'A', chapterNumber: 3, chapterName: 'N', partIndex: 1, partCount: 2,
        chunkText: 'material', isLast: true,
    });
    assert.ok(last[1].content.includes('último trozo'));

    const merge = buildMergeMessages({ arcTitle: 'A', chapterNumber: 3, chapterName: 'N', partials: ['p1', 'p2'] });
    assert.ok(merge[1].content.includes('PARCIAL 1'));
    assert.ok(merge[0].content.includes('No pierdas detalle'));

    const arc = buildArcMessages({ arcTitle: 'A', chapterSummaries: [{ label: 'Cap. 1', summary: 's1' }] });
    assert.ok(arc[0].content.includes('ESTRUCTURA OBLIGATORIA'));
    assert.ok(arc[1].content.includes('--- Cap. 1 ---'));
});

test('Exportación markdown conserva capítulos y resúmenes', () => {
    const md = toMarkdown({
        arc: { title: 'Arco Uno' },
        chapters: [{ number: 1, name: 'Inicio', summary: 'resumen uno' }, { number: 2, name: '', summary: '' }],
    });
    assert.ok(md.startsWith('# Arco Uno'));
    assert.ok(md.includes('## Cap. 1 — Inicio'));
    assert.ok(md.includes('resumen uno'));
    assert.ok(md.includes('_(sin resumen)_'));
});

test('Reglas de cabecera: mantienen el contrato del preset', () => {
    assert.ok(HEADER_RULES.includes('[Arco: <Título del Arco> | Cap. N: <Nombre o Fase del Capítulo>]'));
    assert.ok(HEADER_RULES.includes('NO cambies el número de capítulo en cada mensaje'));
});

test('Import/export: valida el JSON y rechaza lo que no es un almacén', () => {
    const store = { version: 1, arcs: { A: { chapters: {} } }, declared: null };
    const parsed = parseStoreJson(JSON.stringify(store));
    assert.deepEqual(Object.keys(parsed.arcs), ['A']);
    assert.throws(() => parseStoreJson('no json'), /JSON válido/);
    assert.throws(() => parseStoreJson('{"foo":1}'), /falta el objeto "arcs"/);
});

test('Import/export: combinar gana el capítulo más reciente, reemplazar sustituye', () => {
    const base = {
        version: 1,
        arcs: { A: { updatedAt: 10, summary: 'viejo', anchor: 'a', chapters: { 1: { number: 1, summary: 'c1 viejo', updatedAt: 10 } } } },
    };
    const incoming = {
        version: 1,
        arcs: {
            A: { updatedAt: 20, summary: 'nuevo', anchor: 'b', chapters: { 1: { number: 1, summary: 'c1 nuevo', updatedAt: 20 }, 2: { number: 2, summary: 'c2', updatedAt: 5 } } },
            B: { updatedAt: 1, chapters: {} },
        },
    };
    const merged = mergeStores(base, incoming, 'merge');
    assert.equal(merged.arcs.A.chapters[1].summary, 'c1 nuevo');
    assert.equal(merged.arcs.A.chapters[2].summary, 'c2');
    assert.equal(merged.arcs.A.summary, 'nuevo');
    assert.equal(merged.arcs.B !== undefined, true);

    const older = { version: 1, arcs: { A: { updatedAt: 1, summary: 'antiguo', chapters: { 1: { number: 1, summary: 'x', updatedAt: 1 } } } } };
    assert.equal(mergeStores(base, older, 'merge').arcs.A.chapters[1].summary, 'c1 viejo');

    const replaced = mergeStores(base, incoming, 'replace');
    assert.deepEqual(Object.keys(replaced.arcs), ['A', 'B']);
    assert.equal(replaced.arcs.A.chapters[2].summary, 'c2');
});

test('Capítulo cerrado: solo cuando hay material posterior', () => {
    const index = {
        arcs: [
            { title: 'Uno', chapters: [{ number: 1 }, { number: 2 }] },
            { title: 'Dos', chapters: [{ number: 1 }] },
        ],
    };
    assert.equal(isChapterClosed(index, 'Uno', 1), true, 'hay otro capítulo después en el mismo arco');
    assert.equal(isChapterClosed(index, 'Uno', 2), true, 'hay un arco posterior');
    assert.equal(isChapterClosed(index, 'Dos', 1), false, 'es el último capítulo del último arco: en curso');
    assert.equal(isChapterClosed(index, 'Tres', 1), false, 'arco inexistente');
    assert.equal(isChapterClosed({ arcs: [] }, 'Uno', 1), false);
    assert.equal(isChapterClosed(null, 'Uno', 1), false);
});

test('Motor: normaliza la URL base y evita duplicar /chat/completions', () => {
    assert.equal(normalizeBaseUrl('https://api.x.com/v1/'), 'https://api.x.com/v1');
    assert.equal(normalizeBaseUrl('https://api.x.com/v1/chat/completions'), 'https://api.x.com/v1');
    assert.equal(normalizeBaseUrl('  https://api.x.com/v1  '), 'https://api.x.com/v1');
    assert.equal(normalizeBaseUrl(''), '');
    assert.equal(normalizeBaseUrl(null), '');
});

test('Motor: lista de modelos desde respuesta OpenAI, lista simple o vacía', () => {
    assert.deepEqual(parseModelsResponse({ data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }] }), ['a', 'b']);
    assert.deepEqual(parseModelsResponse(['z', 'y']), ['y', 'z']);
    assert.deepEqual(parseModelsResponse({ models: [{ name: 'm1' }] }), ['m1']);
    assert.deepEqual(parseModelsResponse({}), []);
    assert.deepEqual(parseModelsResponse(null), []);
});

// ---------------------------------------------------------------------------
// Cabeceras reales que rompían el índice (chat de 1.462 mensajes)
// ---------------------------------------------------------------------------

test('Cabecera: tolera el prefijo markdown `# ` del modelo', () => {
    const h = parseHeader('# [Arco: La Constelación del Hereje | Cap. 9: El Amanecer de los Mil Millones]');
    assert.equal(h.arcTitle, 'La Constelación del Hereje');
    assert.equal(h.chapterNumber, 9);
    assert.equal(h.chapterName, 'El Amanecer de los Mil Millones');
    assert.ok(headerOfMessage(msg('# [Arco: Uno | Cap. 2: Dos]')), 'primera línea con `#`');
});

test('Cabecera: la intermisión no se come el título del arco', () => {
    const h = parseHeader('[Arco: La Constelación del Hereje | Intermisión: El Plan del Prodigio — Fase 1]');
    assert.equal(h.arcTitle, 'La Constelación del Hereje');
    assert.equal(h.chapterNumber, null);
    assert.match(h.chapterName, /^Intermisión — El Plan del Prodigio/);
});

test('Cabecera: `Cap. ¿?` no genera un capítulo 0 sin nombre', () => {
    const h = parseHeader('[Arco: X | Cap. ¿?: Intermisión — El Plan del Prodigio: Fase 1]');
    assert.equal(h.arcTitle, 'X');
    assert.equal(h.chapterNumber, null);
    assert.match(h.chapterName, /Intermisión/);
});

test('Índice: variantes de intermisión son el mismo capítulo', () => {
    const index = buildIndex([
        msg('[Arco: X | Cap. 1: Uno]'),
        msg('[Arco: X | Cap. ¿? - Intermision: El Plan - Fase 1]'),
        msg('texto'),
        msg('[Arco: X | Intermisión: El Plan — Fase 1]'),
        msg('[Arco: X | Cap. 2: Dos]'),
    ]);
    assert.equal(index.arcs.length, 1, 'un solo arco');
    assert.deepEqual(index.arcs[0].chapters.map(c => c.number), [1, null, 2]);
    assert.equal(index.arcs[0].chapterCount, 3);
});

test('Índice: una cabecera con `#` no pierde su capítulo', () => {
    const index = buildIndex([
        msg('[Arco: X | Cap. 1: Uno]'),
        msg('# [Arco: X | Cap. 2: Dos]'),
        msg('escena'),
        msg('[Arco: X | Cap. 3: Tres]'),
    ]);
    assert.deepEqual(index.arcs[0].chapters.map(c => c.number), [1, 2, 3]);
    assert.equal(index.arcs[0].chapters[1].count, 2, 'incluye el mensaje de la escena');
});

test('Índice: un mensaje de usuario con cabecera no parte el capítulo', () => {
    const index = buildIndex([
        msg('[Arco: X | Cap. 1: Uno]'),
        msg('[Arco: X | Cap. 1: Uno]', { is_user: true, name: 'Yo' }),
        msg('[Arco: X | Cap. 2: Dos]'),
    ]);
    assert.deepEqual(index.arcs[0].chapters.map(c => c.number), [1, 2]);
    assert.equal(index.arcs[0].chapters[0].count, 2);
});

test('Índice: un capítulo renumerado no solapa rangos ajenos', () => {
    const index = buildIndex([
        msg('[Arco: X | Cap. 1: Uno]'),
        msg('[Arco: X | Cap. 2: Dos]'),
        msg('[Arco: X | Cap. 1: Uno]'),
        msg('[Arco: X | Cap. 2: Dos]'),
    ]);
    const chapters = index.arcs[0].chapters;
    for (let i = 1; i < chapters.length; i += 1) {
        assert.ok(chapters[i].start > chapters[i - 1].end, `rango ${i} no solapa`);
    }
    assert.ok(index.warnings.some(w => /reaparece/.test(w)));
});

test('Índice: avisa de los capítulos que faltan en la numeración', () => {
    const index = buildIndex([
        msg('[Arco: X | Cap. 8: Ocho]'),
        msg('[Arco: X | Cap. 11: Once]'),
    ]);
    assert.ok(index.warnings.some(w => /Faltan capítulos 9, 10/.test(w)));
});

test('Transcripción: no arrastra bloques de herramientas ni OOC', () => {
    const text = transcriptOf([
        msg('<details><summary>Tool calls</summary></details>'),
        msg('OOC: cambia el tono', { is_user: true }),
        msg('[Arco: X | Cap. 1: Uno]'),
        msg('la escena'),
    ], 0, 3);
    assert.ok(!/Tool calls/.test(text));
    assert.ok(!/OOC/.test(text));
    assert.ok(/la escena/.test(text));
});

test('Cabecera: capítulo decimal (`18.5`) para intermedios', () => {
    const h = parseHeader('[Arco: X | Cap. 18.5: Intermisión — El Plan: Fase 1]');
    assert.equal(h.chapterNumber, 18.5);
    assert.equal(h.chapterName, 'Intermisión — El Plan: Fase 1');
    const index = buildIndex([
        msg('[Arco: X | Cap. 18: Dieciocho]'),
        msg('[Arco: X | Cap. 18.5: Intermisión]'),
        msg('escena'),
        msg('[Arco: X | Cap. 19: Diecinueve]'),
    ]);
    assert.deepEqual(index.arcs[0].chapters.map(c => c.number), [18, 18.5, 19]);
    assert.equal(index.arcs[0].chapters[1].count, 2);
    assert.equal(index.warnings.length, 0, 'sin huecos ni repeticiones');
});

test('Firma del índice: cambia al ocultar un mensaje o al ignorar un capítulo', () => {
    const base = [msg('[Arco: X | Cap. 1: A]'), msg('escena'), msg('[Arco: X | Cap. 2: B]')];
    const hidden = [base[0], { ...base[1], is_system: true }, base[2]];
    assert.notEqual(indexSignature(base, null), indexSignature(hidden, null));

    const overrides = { ignored: ['X::2'], moves: [] };
    assert.notEqual(indexSignature(base, null), indexSignature(base, overrides));
    assert.equal(indexSignature(base, null), indexSignature(base, { ignored: [], moves: [] }));

    // El índice real ignora lo oculto: el capítulo pierde ese mensaje.
    const index = buildIndex(hidden);
    assert.equal(index.arcs[0].chapters[0].count, 1);
    assert.equal(index.coverage.total, 2);
});

test('Limpieza: quita bloques de pensamiento solo si hay etiquetas', () => {
    assert.equal(stripThinking('<thinking>dudas</thinking>Respuesta.'), 'Respuesta.');
    const limpio = stripThinking('A\n<thought>pienso</thought>\nB');
    assert.ok(limpio.includes('A') && limpio.includes('B') && !limpio.includes('pienso'));
    // Sin etiquetas no se toca, aunque la palabra aparezca en la prosa.
    const prosa = 'El thinking de Kirara era evidente.';
    assert.equal(stripThinking(prosa), prosa);
    // Cierre huérfano: lo de antes era el bloque.
    assert.equal(stripThinking('pienso mucho</thinking>Resumen real'), 'Resumen real');
    // Cortesía con el mayúsculas/espacios.
    assert.equal(stripThinking('<THINKING>x</THINKING>\nListo'), 'Listo');
});

test('Cabecera: una nota OOC delante no oculta el capítulo', () => {
    const mes = '[[OOC: reescribe esto con dos cambios.]]\n\n[Arco: Antología | Cap. 37: Los días en Tokio]\nShoko no se conformó.';
    const header = headerOfMessage(msg(mes));
    assert.ok(header, 'detecta la cabecera tras el OOC');
    assert.equal(header.arcTitle, 'Antología');
    assert.equal(header.chapterNumber, 37);

    const index = buildIndex([msg('[Arco: Antología | Cap. 36: Antes]'), msg(mes)]);
    assert.deepEqual(index.arcs[0].chapters.map(c => c.number), [36, 37]);
    assert.equal(index.arcs[0].chapters[1].count, 1);
});

test('Transcripción: quita la línea OOC y conserva la escena del mismo mensaje', () => {
    const mes = '[[OOC: instrucciones para el modelo]]\n\n[Arco: X | Cap. 1: Uno]\nShoko no se conformó.';
    const text = transcriptOf([msg(mes)], 0, 0);
    assert.ok(!/OOC/.test(text), 'la nota OOC no entra');
    assert.ok(/Shoko no se conformó/.test(text), 'la escena sí entra');
});

test('Transcripción: un mensaje que solo era OOC se descarta entero', () => {
    const text = transcriptOf([msg('OOC: cambia el tono', { is_user: true })], 0, 0);
    assert.equal(text, '');
});
