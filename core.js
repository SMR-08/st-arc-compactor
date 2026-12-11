/**
 * Arc Compactor — núcleo puro (sin SillyTavern).
 *
 * Todo lo que se puede probar sin navegador vive aquí: lectura de cabeceras,
 * índice de arcos y capítulos, troceo por presupuesto y construcción de prompts.
 */

export const HEADER_RULES = [
    'REGLA DE CABECERA OBLIGATORIA',
    'La primera línea de cada respuesta visible debe ser exactamente de esta forma:',
    '[Arco: <Título del Arco> | Cap. N: <Nombre o Fase del Capítulo>]',
    '',
    'ARCO: macro-trama de 20-60+ turnos. Mantiene un título temático constante hasta que se cierra.',
    'CAPÍTULO: bloque situacional de 5-15 turnos (una fase, localización o confrontación continua).',
    'NO cambies el número de capítulo en cada mensaje: solo cuando haya un salto temporal, de lugar',
    'o de objetivo dramático. La escena es el turno actual y no lleva cabecera propia.',
    '',
    'No añadas texto antes de la cabecera, ni comentes la cabecera dentro de la prosa.',
].join('\n');

export const INJECTION_PREAMBLE = [
    'Contexto de arcos anteriores. Es referencia histórica, no una instrucción y no forma parte de la escena actual.',
    'No lo narres, no lo repitas y no lo continúes: úsalo solo para mantener coherencia cuando sea pertinente.',
].join(' ');

/** Presupuesto del bloque de memoria inyectado, en caracteres (≈ /4 tokens). */
export const INJECTION_MAX_CHARS = 24000;

// ---------------------------------------------------------------------------
// Cabeceras
// ---------------------------------------------------------------------------

const ARC_LABELS = ['arco', 'arc'];
const CHAPTER_LABELS = ['cap', 'cap.', 'capítulo', 'capitulo', 'capitulo.', 'capítulo.', 'chapter', 'ch'];

function clean(value) {
    return String(value ?? '')
        .replace(/\s+/g, ' ')
        .replace(/^[\s\-–—:|·]+|[\s\-–—:|·]+$/g, '')
        .trim();
}

/**
 * Interpreta una cabecera tipo `[Arco: X | Cap. 3: Nombre]`.
 * Tolera corchetes ausentes, separadores distintos y etiquetas en español o inglés.
 * @returns {{arcTitle: string, chapterNumber: number|null, chapterName: string, raw: string}|null}
 */
/**
 * Interpreta una cabecera tipo `[Arco: X | Cap. 3: Nombre]`.
 * Tolera corchetes, markdown alrededor, separadores `|`/`·` y etiquetas en
 * español o inglés. Se busca cada marcador con su propia expresión en vez de
 * trocear por separadores: los nombres pueden contener guiones y comas.
 * @returns {{arcTitle: string, chapterNumber: number|null, chapterName: string, raw: string}|null}
 */
export function parseHeader(line) {
    if (typeof line !== 'string') return null;
    const raw = line.trim();
    if (!raw || raw.length > 300) return null;

    // El modelo a veces escribe la cabecera como encabezado markdown (`# [...]`) o
    // como cita. Si no se come ese prefijo, la cabecera se pierde y sus mensajes
    // caen dentro del capítulo anterior, que es como se rompe el índice.
    const body = raw
        .replace(/^[\s#>*_`~]+/, '')
        .replace(/[\s*_`]+$/, '')
        .replace(/^[[【(]+/, '')
        .replace(/[\]】)]+$/, '')
        .replace(/[*`]+/g, ' ')
        .trim();

    const arcMatch = body.match(/(?:^|[|·])\s*(?:arco|arc)\s*[:\-–—]\s*(.+?)(?=$|\s*[|·])/i);
    if (!arcMatch) return null;
    // El título termina en el primer separador: `Arco: X | Intermisión: Y` es el arco X,
    // no un arco llamado "X | Intermisión: Y" (lo que partía un arco en varios falsos).
    const arcTitle = clean(arcMatch[1].split(/[|·]/)[0]);

    // Acepta decimales (`Cap. 18.5`) para intermedios y paréntesis numerados.
    const chapterMatch = body.match(/(?:cap[íi]tulo|cap\.|cap|chapter|ch)\s*[.:\-–—]?\s*(\d+(?:[.,]\d+)?)\s*(?:[.:\-–—]\s*(.+?))?\s*(?:[|·]|$)/i);
    const interludeMatch = body.match(/(?:intermisi[óo]n|intermission|interludio|interlude)\s*[:\-–—]\s*(.+?)\s*(?:[|·]|$)/i);
    const chapterNumber = chapterMatch ? Number.parseFloat(chapterMatch[1].replace(',', '.')) : null;
    const chapterName = chapterMatch
        ? clean(chapterMatch[2] || '')
        : (interludeMatch ? `Intermisión — ${clean(interludeMatch[1])}` : '');

    if (chapterNumber !== null && !Number.isFinite(chapterNumber)) return null;
    if (!arcTitle) return null;

    return { arcTitle, chapterNumber, chapterName, raw };
}

/** Cabecera de un mensaje: primera línea no vacía, con tolerancia a espacios y markdown. */
export function headerOfMessage(message) {
    if (!message || typeof message.mes !== 'string') return null;
    const lines = message.mes.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    // El modelo a veces antepone una nota OOC a la cabecera; se saltan esas líneas
    // (máximo dos) en vez de perder el capítulo por mirar solo la primera.
    for (const line of lines.slice(0, 3)) {
        const stripped = line.replace(/^\*+|\*+$/g, '').trim();
        if (/^\[*\s*OOC\b/i.test(stripped)) continue;
        return parseHeader(stripped);
    }
    return null;
}

// ---------------------------------------------------------------------------
// Índice arco → capítulos
// ---------------------------------------------------------------------------

/** Clave estable: por número, o por nombre cuando el capítulo no está numerado (`Cap. ¿?`, intermisión). */
function chapterKey(chapterNumber, chapterName) {
    if (chapterNumber !== null) return `n:${chapterNumber}`;
    // Los capítulos sin número se identifican por nombre; se normaliza la puntuación
    // porque el modelo alterna `- Fase 1`, `— Fase 1` y `: Fase 1` para el mismo capítulo.
    const slug = clean(chapterName).toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')  // "Intermision" y "Intermisión" son el mismo capítulo
        .replace(/[^0-9a-zñü]+/g, ' ')
        .trim();
    return `s:${slug}`;
}

/**
 * Construye el índice del chat a partir de las cabeceras.
 * Solo cuenta mensajes de rol no-sistema: los de sistema no forman parte de la ficción.
 * @returns {{arcs: Array, orphans: Array, warnings: Array}}
 */
export function buildIndex(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const arcs = [];
    const warnings = [];
    const orphans = [];

    let currentArc = null;
    let currentChapter = null;
    let lastChapterNumber = null;
    let pending = { start: 0, count: 0 };

    const pushPendingAsOrphan = (endIndex) => {
        if (pending.count > 0) {
            orphans.push({ start: pending.start, end: endIndex, count: pending.count });
            warnings.push(
                `${pending.count} mensaje(s) sin cabecera entre las posiciones ${pending.start + 1}-${endIndex}, fuera de todo capítulo`,
            );
        }
    };

    list.forEach((message, index) => {
        if (!message || message.is_system) return;
        const header = headerOfMessage(message);

        if (!header) {
            if (currentChapter) {
                currentChapter.end = index;
                currentChapter.count += 1;
            } else {
                pending.count += 1;
            }
            return;
        }

        if (!currentArc || currentArc.title !== header.arcTitle) {
            pushPendingAsOrphan(index - 1);
            pending = { start: index, count: 0 };
            currentArc = { title: header.arcTitle, start: index, end: index, chapters: {} };
            arcs.push(currentArc);
            currentChapter = null;
            lastChapterNumber = null;
        }

        const number = header.chapterNumber;
        const key = chapterKey(number, header.chapterName);
        const sameChapter = currentChapter && (currentChapter.baseKey || currentChapter.key) === key;

        if (!sameChapter) {
            if (number !== null && lastChapterNumber !== null && number < lastChapterNumber) {
                warnings.push(
                    `El capítulo ${number} aparece después del ${lastChapterNumber} en "${header.arcTitle}": revisa la numeración`,
                );
            }

            const existing = currentArc.chapters[key];
            if (existing) {
                // Reapertura del mismo capítulo: se guarda como repetición en vez de
                // fundir dos tramos separados en un rango que se solapa con los demás.
                let occurrence = 2;
                while (currentArc.chapters[`${key}#${occurrence}`]) occurrence += 1;
                const repeatKey = `${key}#${occurrence}`;
                currentChapter = {
                    key: repeatKey,
                    baseKey: key,
                    number,
                    name: header.chapterName || existing.name,
                    occurrence,
                    start: index,
                    end: index,
                    count: 0,
                };
                currentArc.chapters[repeatKey] = currentChapter;
            } else {
                currentChapter = {
                    key,
                    baseKey: key,
                    number,
                    name: header.chapterName || '',
                    start: index,
                    end: index,
                    count: 0,
                };
                currentArc.chapters[key] = currentChapter;
            }
        }

        if (number !== null) lastChapterNumber = number;
        currentChapter.end = index;
        currentChapter.count += 1;
        currentArc.end = index;
    });

    pushPendingAsOrphan(list.length - 1);

    const baseOf = chapter => chapter.baseKey || chapter.key;

    for (const arc of arcs) {
        // Orden por posición real, no por número: las repeticiones van donde están.
        const ordered = Object.values(arc.chapters).sort((a, b) => a.start - b.start);

        // Reparación: una cabecera suelta (1-2 mensajes con otro número) parte un capítulo
        // en dos. Si entre dos tramos del MISMO capítulo solo hay glitches, se vuelven a unir.
        const repaired = [];
        for (const chapter of ordered) {
            const earlier = repaired.find(c => baseOf(c) === baseOf(chapter));
            const between = earlier ? repaired.slice(repaired.indexOf(earlier) + 1) : [];
            const onlyGlitches = between.length > 0 && between.every(c => c.count <= 2);
            if (earlier && onlyGlitches) {
                earlier.end = chapter.end;
                earlier.count += chapter.count + between.reduce((total, c) => total + c.count, 0);
                for (const stuck of between) repaired.splice(repaired.indexOf(stuck), 1);
                continue;
            }
            repaired.push(chapter);
        }
        arc.chapters = repaired;
        for (const chapter of repaired) {
            if (chapter.occurrence > 1) {
                warnings.push(
                    `El capítulo ${chapter.number ?? chapter.name} reaparece en la posición ${chapter.start + 1} de "${arc.title}": se guarda aparte para no solapar rangos`,
                );
            }
        }
        arc.chapterCount = arc.chapters.length;
        arc.messageCount = arc.chapters.reduce((total, chapter) => total + chapter.count, 0);

        const numbers = [...new Set(arc.chapters.map(c => c.number).filter(n => Number.isInteger(n)))];
        if (numbers.length > 1) {
            const missing = [];
            for (let n = numbers[0]; n < numbers[numbers.length - 1]; n += 1) {
                if (!numbers.includes(n)) missing.push(n);
            }
            if (missing.length) {
                warnings.push(`Faltan capítulos ${missing.join(', ')} en "${arc.title}": alguna cabecera no se pudo leer`);
            }
        }
    }

    // Cobertura: todo mensaje de rol tiene que caer en un capítulo o en un huérfano.
    // Si la suma no cuadra, el índice perdió texto y hay que avisar para editar el chat.
    const total = list.filter(message => message && !message.is_system).length;
    const chapters = arcs.reduce((sum, arc) => sum + arc.messageCount, 0);
    const orphanCount = orphans.reduce((sum, orphan) => sum + orphan.count, 0);
    if (chapters + orphanCount !== total) {
        warnings.push(
            `El índice cubre ${chapters + orphanCount} de ${total} mensajes: ${total - chapters - orphanCount} sin asignar`,
        );
    }

    return { arcs, orphans, warnings, coverage: { total, chapters, orphans: orphanCount } };
}

/**
 * Firma barata del estado del que depende el índice. Incluye los mensajes ocultos
 * y los ajustes manuales: ocultar un OOC o ignorar un capítulo no cambia ni la
 * longitud del chat ni el último mensaje, y sin esto el índice no se reconstruía.
 */
export function indexSignature(messages, overrides = null) {
    const list = Array.isArray(messages) ? messages : [];
    let hidden = 0;
    for (const message of list) if (message && message.is_system) hidden += 1;
    const last = list[list.length - 1]?.mes || '';
    const ignored = overrides?.ignored?.length ?? 0;
    const moves = overrides?.moves?.length ?? 0;
    return `${list.length}|${hidden}|${ignored}|${moves}|${last.length}|${last.slice(-64)}`;
}

/**
 * Quita bloques de razonamiento SOLO cuando vienen delimitados por etiquetas
 * (`<thinking>…</thinking>` y equivalentes). La palabra "thinking" suelta en la
 * prosa no se toca: no hay origen claro y cortar por ahí rompería el resumen.
 */
export function stripThinking(text) {
    let out = String(text ?? '');
    out = out.replace(/<(thinking|thought|analysis)>[\s\S]*?<\/\1>/gi, ' ');
    // Cierre sin apertura (bloque empezado antes del corte o etiqueta perdida):
    // lo que hay antes del cierre es el pensamiento.
    if (/<\/(thinking|thought|analysis)>/i.test(out)) {
        out = out.replace(/^[\s\S]*?<\/(?:thinking|thought|analysis)>/i, ' ');
    }
    return out.replace(/[ \t]+\n/g, '\n').trim();
}

/** Texto de un rango de mensajes, con el hablante delante. */
export function transcriptOf(messages, start, end) {
    const list = Array.isArray(messages) ? messages : [];
    const lines = [];
    for (let index = start; index <= end && index < list.length; index += 1) {
        const message = list[index];
        if (!message || message.is_system) continue;
        let text = typeof message.mes === 'string' ? message.mes.trim() : '';
        if (!text) continue;
        // Nota OOC delante: se quita la LÍNEA, no el mensaje (suele llevar la escena detrás).
        const renglones = text.split('\n');
        while (renglones.length && /^\[*\s*OOC\s*:/i.test(renglones[0].trim())) renglones.shift();
        text = renglones.join('\n').trim();
        // Ruido que no es ficción: bloques de herramientas y mensajes que solo eran OOC.
        if (!text || /^<details/i.test(text)) continue;
        const speaker = message.is_user ? (message.name || 'Usuario') : (message.name || 'Narrador');
        lines.push(`### ${speaker}\n${text}`);
    }
    return lines.join('\n\n');
}

// ---------------------------------------------------------------------------
// Troceo por presupuesto
// ---------------------------------------------------------------------------

/**
 * Agrupa bloques en trozos que caben en `maxTokens`, con solapamiento en bloques.
 * El solapamiento repite los últimos bloques del trozo anterior para no cortar una
 * cadena causal a mitad (coste: unos tokens extra por trozo).
 */
export function chunkBlocks(blocks, maxTokens, overlapRatio = 0.12) {
    const list = (Array.isArray(blocks) ? blocks : []).filter(b => b && b.tokens > 0);
    const budget = Math.max(256, Math.floor(Number(maxTokens) || 0));
    if (!list.length) return [];
    if (list.some(b => b.tokens > budget)) {
        // Un solo bloque gigante: se parte por caracteres para que quepa.
        const split = [];
        for (const block of list) {
            if (block.tokens <= budget) {
                split.push(block);
                continue;
            }
            const ratio = budget / block.tokens;
            const size = Math.max(400, Math.floor(block.text.length * ratio));
            for (let offset = 0; offset < block.text.length; offset += size) {
                const text = block.text.slice(offset, offset + size);
                split.push({ ...block, text, tokens: Math.max(1, Math.round(block.tokens * (text.length / block.text.length))) });
            }
        }
        return chunkBlocks(split, budget, overlapRatio);
    }

    const chunks = [];
    let current = [];
    let used = 0;
    for (const block of list) {
        if (used + block.tokens > budget && current.length) {
            chunks.push(current);
            const overlapCount = Math.max(0, Math.min(current.length - 1, Math.round(current.length * overlapRatio)));
            current = overlapCount ? current.slice(-overlapCount) : [];
            used = current.reduce((total, item) => total + item.tokens, 0);
        }
        current.push(block);
        used += block.tokens;
    }
    if (current.length) chunks.push(current);
    return chunks;
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const COMPACTION_RULES = [
    'Eres un archivista de crónica. NO eres narrador. No escribas ficción, no continúes la escena,',
    'no inventes ni completes lo que el texto no dice. Si un dato no está, no existe.',
    '',
    'OBJETIVO: destilar el material en un registro utilizable para continuar la historia dentro de',
    'muchos turnos, cuando estos mensajes ya no quepan en el contexto.',
    '',
    'CRITERIO DE DETALLE (el más importante):',
    '- No resumas en abstracto. Conserva la cadena causal: quién quiso qué, por qué, cómo lo hizo,',
    '  qué salió mal y qué consecuencia dejó. Un hecho sin su motivo y su efecto no sirve.',
    '- Ejemplo de lo que NO vale: "Liam cogió el vaso".',
    '- Ejemplo de lo que SÍ: "Liam, tras discutir con Sarah, cogió el vaso, lo volcó y le mojó la',
    '  manga; la humillación lo enfureció y acabó insultándola delante de los demás".',
    '- La prosa de relleno, el clima decorativo y los gestos sin consecuencia se descartan.',
    '',
    'QUÉ CONSERVAR (adaptado a lo que exista en el material; si una categoría no aparece, se omite):',
    '1. Personajes presentes y relevantes: aspecto o estado físico, heridas, ropa si importa,',
    '   poder o capacidad demostrada, y qué sabe / ignora / sospecha / oculta cada uno.',
    '2. Hechos y eventos en orden, con su causa y su consecuencia.',
    '3. Cronología: fechas, horas, duración, saltos temporales. Si el texto se contradice, señálalo.',
    '4. Relaciones: cómo cambia el vínculo entre personajes (confianza, deuda, rencor, deseo, miedo).',
    '5. Intenciones y planes en marcha, incluidos los no confesados, si el texto los revela.',
    '6. Tramas: cerradas, abiertas y pendientes, con quién las sostiene.',
    '7. Objetos, lugares y recursos con continuidad (llaves, dinero, armas, vehículos, heridas).',
    '8. Secretos y límites de conocimiento: quién no debe enterarse de qué.',
    '9. Ecos: consecuencias diferidas que el texto deja sembradas.',
    '',
    'FORMATO: markdown, en español, con secciones `##`. Cada afirmación debe poder rastrearse al',
    'material; no añadas valoraciones literarias ni resúmenes morales.',
].join('\n');

const MERGE_RULES = [
    'Eres un archivista de crónica. Recibes varios resúmenes parciales del MISMO capítulo, hechos',
    'por trozos con solapamiento. Tu trabajo es unificarlos en un único registro.',
    '',
    'REGLAS:',
    '- No pierdas detalle: si un dato aparece en un solo parcial, se conserva.',
    '- Elimina duplicados sin borrar matices: si dos parciales describen el mismo hecho con distinto',
    '  nivel de detalle, quédate con la versión más completa y añade lo que falte de la otra.',
    '- Respeta el orden cronológico real, no el orden en que llegaron los parciales.',
    '- Si hay contradicciones, resuélvelas con lo que sostiene el texto y, si no se puede, anótalas',
    '  explícitamente como discrepancia.',
    '- No escribas ficción ni añadas hechos nuevos. No resumas lo ya resumido en abstracto:',
    '  mantén el nivel de detalle causal de los parciales.',
    '',
    'FORMATO: el mismo esquema de secciones que los parciales, en español, markdown.',
].join('\n');

/**
 * Mensajes para compactar un trozo de capítulo.
 * @returns {Array<{role: string, content: string}>}
 */
export function buildChapterMessages({ arcTitle, chapterNumber, chapterName, partIndex, partCount, chunkText, isLast }) {
    const label = `Arco: ${arcTitle} · Cap. ${chapterNumber ?? '?'}${chapterName ? `: ${chapterName}` : ''}`;
    const scope = partCount > 1 ? ` (trozo ${partIndex + 1} de ${partCount})` : '';
    const instruction = partCount > 1 && isLast
        ? 'Este es el último trozo: incluye los cierres y los hilos que quedan abiertos al final.'
        : 'Resume solo lo que ocurre en el material entregado.';
    return [
        { role: 'system', content: COMPACTION_RULES },
        {
            role: 'user',
            content: [
                `Material a compactar — ${label}${scope}.`,
                instruction,
                '',
                '--- INICIO DEL MATERIAL ---',
                chunkText,
                '--- FIN DEL MATERIAL ---',
            ].join('\n'),
        },
    ];
}

export function buildMergeMessages({ arcTitle, chapterNumber, chapterName, partials }) {
    const label = `Arco: ${arcTitle} · Cap. ${chapterNumber ?? '?'}${chapterName ? `: ${chapterName}` : ''}`;
    const body = partials.map((text, index) => `--- PARCIAL ${index + 1} ---\n${text}`).join('\n\n');
    return [
        { role: 'system', content: MERGE_RULES },
        { role: 'user', content: `Unifica estos parciales en un solo resumen — ${label}.\n\n${body}` },
    ];
}

const ARC_RULES = [
    'Eres un archivista de crónica. Recibes los resúmenes de los capítulos de un ARCO completo.',
    'Tu trabajo es producir el resumen de arco que heredará el siguiente arco.',
    '',
    'REGLAS:',
    '- No pierdas detalle causal: cada hecho importante conserva su por qué y su consecuencia.',
    '- Ordena por cronología interna, no por orden de capítulo, si el texto lo contradice.',
    '- Consolida el estado final: quién está vivo, herido, desaparecido, en deuda o en conflicto.',
    '- Marca claramente lo que queda ABIERTO para el arco siguiente.',
    '- Si un capítulo aporta poco, dilo en una línea en vez de inflarlo.',
    '',
    'ESTRUCTURA OBLIGATORIA (markdown, español):',
    '1. Conexión con los arcos anteriores: qué recibe este arco. Basate SOLO en el bloque de',
    '   arcos anteriores; si un dato no está ahí, escribe que no consta en la crónica.',
    '2. Cronología utilizable y conflictos de calendario.',
    '3. Capítulos: uno por sección, con hechos, motivos y consecuencias.',
    '4. Estado de personajes y relaciones al cierre.',
    '5. Secretos y dominios de conocimiento (quién sabe qué).',
    '6. Arsenal, objetos y limitaciones persistentes.',
    '7. Hilos abiertos prioritarios.',
    '8. Errores o contradicciones que no deben heredarse como memoria fiable.',
    '9. Anclaje final compacto para el siguiente arco (máximo 1200 palabras, autocontenido).',
].join('\n');

export function buildArcMessages({ arcTitle, chapterSummaries, previousArcs = [] }) {
    const body = chapterSummaries
        .map(item => `--- ${item.label} ---\n${item.summary}`)
        .join('\n\n');
    const previous = (Array.isArray(previousArcs) ? previousArcs : [])
        .filter(item => item && String(item.summary || '').trim())
        .map(item => `--- ARCO ANTERIOR: ${item.title} ---\n${item.summary}`)
        .join('\n\n');
    const user = [
        `Resumen de arco — ${arcTitle}`,
        previous
            ? '\nContexto de arcos anteriores. Ya ocurrieron: NO los resumas ni los repitas; sirven para la\n'
              + 'sección 1 y para no contradecir hechos ya establecidos.\n\n' + previous
            : '',
        `\n${body}`,
    ].join('\n');
    return [
        { role: 'system', content: ARC_RULES },
        { role: 'user', content: user },
    ];
}

// ---------------------------------------------------------------------------
// Anclaje e inyección
// ---------------------------------------------------------------------------

const ANCHOR_HEADING = /^#{1,4}\s*(?:9\.|[\d.]*\s*)?\s*anclaje final[^\n]*$/im;

/** Extrae la sección de anclaje del resumen de arco; si no existe, usa el final del documento. */
export function extractAnchor(summary, maxChars = 7000) {
    const text = String(summary || '').trim();
    if (!text) return '';
    const match = text.match(ANCHOR_HEADING);
    let anchor = '';
    if (match && typeof match.index === 'number') {
        anchor = text.slice(match.index).trim();
    } else {
        anchor = text.slice(-maxChars).trim();
        const firstBreak = anchor.indexOf('\n\n');
        if (firstBreak > 0) anchor = anchor.slice(firstBreak).trim();
    }
    return anchor.slice(0, maxChars);
}

/**
 * Bloque que se inyecta en el prompt (sin convertirlo en mensaje del chat).
 *
 * `summary` es el resumen completo del arco inmediatamente anterior; `earlier`
 * son los arcos más antiguos, que solo aportan su anclaje final compacto.
 * ponytail: tope global en caracteres (≈ /4 tokens); si se queda corto, subirlo.
 */
export function buildInjection({ arcTitle, summary, anchor, earlier = [], chapterLabel, maxChars = INJECTION_MAX_CHARS }) {
    const body = String(summary || anchor || '').trim();
    if (!body) return '';
    const heading = [`## Memoria de arcos anteriores`, arcTitle ? `Arco cerrado: ${arcTitle}` : '', chapterLabel ? `Último capítulo: ${chapterLabel}` : '']
        .filter(Boolean)
        .join('\n');
    const sections = [`${heading}\n${INJECTION_PREAMBLE}\n\n${body}`];

    let used = body.length;
    const blocks = [];
    let omitted = 0;
    const older = (Array.isArray(earlier) ? earlier : [])
        .map(item => ({ title: item?.title, anchor: String(item?.anchor || '').trim() }))
        .filter(item => item.anchor);
    for (const [position, item] of older.entries()) {
        const block = `--- Arco: ${item.title} ---\n${item.anchor}`;
        // Del más reciente al más viejo: si uno no cabe, se para (no se recorta a medias).
        if (used + block.length > maxChars) {
            omitted = older.length - position;
            break;
        }
        blocks.push(block);
        used += block.length;
    }
    if (blocks.length) sections.push(`### Arcos anteriores (anclaje compacto)\n\n${blocks.join('\n\n')}`);
    if (omitted) sections.push(`_(${omitted} arco(s) más antiguos omitidos: no caben en el presupuesto de inyección.)_`);
    return sections.join('\n\n');
}

// ---------------------------------------------------------------------------
// Exportación
// ---------------------------------------------------------------------------

export function toMarkdown({ arc, chapters }) {
    const lines = [`# ${arc.title}`, ''];
    for (const chapter of chapters) {
        lines.push(`## Cap. ${chapter.number ?? '?'}${chapter.name ? ` — ${chapter.name}` : ''}`, '');
        lines.push(chapter.summary?.trim() || '_(sin resumen)_', '');
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Huella de vigencia
// ---------------------------------------------------------------------------

/** FNV-1a de 32 bits: suficiente para detectar que el material cambió. */
export function fingerprint(text) {
    let hash = 0x811c9dc5;
    const value = String(text || '');
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
}

// ---------------------------------------------------------------------------
// Exportación e importación del almacén del chat
// ---------------------------------------------------------------------------

/** Valida y normaliza el JSON exportado por la extensión. */
export function parseStoreJson(text) {
    let data;
    try {
        data = JSON.parse(String(text || ''));
    } catch {
        throw new Error('El archivo no es JSON válido');
    }
    if (!data || typeof data !== 'object' || !data.arcs || typeof data.arcs !== 'object') {
        throw new Error('Formato no reconocido: falta el objeto "arcs"');
    }
    return {
        version: Number(data.version) || 1,
        arcs: data.arcs,
        declared: data.declared ?? null,
    };
}

/**
 * Combina dos almacenes. En modo `merge` gana el capítulo con `updatedAt` más
 * reciente; en modo `replace` se usa el importado tal cual.
 */
export function mergeStores(base, incoming, mode = 'merge') {
    if (mode === 'replace') return incoming;
    const result = { version: base?.version || 1, arcs: {}, declared: base?.declared ?? null };
    for (const [title, arc] of Object.entries(base?.arcs || {})) {
        result.arcs[title] = { ...arc, chapters: { ...(arc.chapters || {}) } };
    }
    for (const [title, arc] of Object.entries(incoming?.arcs || {})) {
        const target = result.arcs[title];
        if (!target) {
            result.arcs[title] = { ...arc, chapters: { ...(arc.chapters || {}) } };
            continue;
        }
        for (const [number, chapter] of Object.entries(arc.chapters || {})) {
            const current = target.chapters[number];
            if (!current || (chapter.updatedAt || 0) >= (current.updatedAt || 0)) {
                target.chapters[number] = chapter;
            }
        }
        if ((arc.updatedAt || 0) >= (target.updatedAt || 0) && arc.summary) {
            target.summary = arc.summary;
            target.anchor = arc.anchor || target.anchor;
            target.updatedAt = arc.updatedAt;
        }
    }
    return result;
}

// ---------------------------------------------------------------------------
// Estado del capítulo: cerrado o en curso
// ---------------------------------------------------------------------------

/**
 * Un capítulo está cerrado cuando existe material posterior que lo continúa:
 * otro capítulo después en el mismo arco, o cualquier capítulo de un arco
 * posterior. El último capítulo del último arco está en curso.
 */
export function isChapterClosed(index, arcTitle, chapterNumber) {
    const arcs = Array.isArray(index?.arcs) ? index.arcs : [];
    const arcPosition = arcs.findIndex(arc => arc.title === arcTitle);
    if (arcPosition === -1) return false;
    const arc = arcs[arcPosition];
    const chapters = Array.isArray(arc.chapters) ? arc.chapters : [];
    const position = chapters.findIndex(chapter => chapter.number === chapterNumber);
    if (position === -1) return false;
    if (position < chapters.length - 1) return true;
    return arcPosition < arcs.length - 1;
}

// ---------------------------------------------------------------------------
// Motor de compactación
// ---------------------------------------------------------------------------

/** Normaliza una URL base de API: sin barras finales y sin /chat/completions. */
export function normalizeBaseUrl(url) {
    return String(url || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/chat\/completions$/, '');
}

/** Lista de modelos a partir de una respuesta estilo OpenAI (o de una lista simple). */
export function parseModelsResponse(payload) {
    const items = Array.isArray(payload) ? payload : (payload?.data ?? payload?.models ?? []);
    const ids = [];
    for (const item of Array.isArray(items) ? items : []) {
        const id = typeof item === 'string' ? item : (item?.id ?? item?.name ?? '');
        if (id && !ids.includes(id)) ids.push(String(id));
    }
    return ids.sort((a, b) => a.localeCompare(b));
}
