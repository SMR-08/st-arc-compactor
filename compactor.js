/**
 * Arc Compactor — orquestación de compactación, sin dependencias de SillyTavern.
 *
 * Las dependencias se inyectan para poder probar el flujo completo (índice,
 * troceo, unión, guardado) con un LLM y un chat simulados.
 */
import {
    buildIndex,
    transcriptOf,
    fingerprint,
    chunkBlocks,
    buildChapterMessages,
    buildMergeMessages,
    buildArcMessages,
    extractAnchor,
} from './core.js';

export const STORE_VERSION = 1;

export function emptyStore() {
    return { version: STORE_VERSION, arcs: {}, declared: null, overrides: { ignored: [], moves: [] } };
}

/** Referencia estable de un capítulo para los ajustes manuales del índice. */
export function chapterRef(title, number) {
    return `${String(title || '').trim()}::${String(number ?? 'null')}`;
}

export function createCompactor({
    getChat, getStore, saveStore, llm, countTokens, getBudget, onLog = () => {},
}) {
    let index = { arcs: [], warnings: [] };

    function store() {
        const data = getStore() || emptyStore();
        if (!data.overrides || typeof data.overrides !== 'object') data.overrides = {};
        if (!Array.isArray(data.overrides.ignored)) data.overrides.ignored = [];
        if (!Array.isArray(data.overrides.moves)) data.overrides.moves = [];
        return data;
    }

    /**
     * Ajustes manuales sobre el índice: capítulos o arcos ignorados y capítulos
     * movidos de arco. Se aplican al índice reconstruido, así que el chat no se toca.
     */
    function applyOverrides(raw) {
        const { ignored, moves } = store().overrides;
        if (!ignored.length && !moves.length) return raw;

        const arcs = raw.arcs.map(arc => ({ ...arc, chapters: [...arc.chapters] }));

        for (const move of moves) {
            const source = arcs.find(arc => arc.title === move.from);
            if (!source) continue;
            const at = source.chapters.findIndex(chapter => String(chapter.number) === String(move.number));
            if (at < 0) continue;
            const [chapter] = source.chapters.splice(at, 1);
            let target = arcs.find(arc => arc.title === move.to);
            if (!target) {
                target = { title: move.to, start: chapter.start, end: chapter.end, chapters: [], chapterCount: 0, messageCount: 0 };
                arcs.push(target);
            }
            target.chapters.push(chapter);
            target.chapters.sort((a, b) => a.start - b.start);
            target.start = Math.min(target.start, chapter.start);
            target.end = Math.max(target.end, chapter.end);
        }

        const hiddenArcs = new Set(ignored.filter(ref => ref.startsWith('arc::')).map(ref => ref.slice(5)));
        const hiddenChapters = new Set(ignored.filter(ref => !ref.startsWith('arc::')));
        const visible = [];
        for (const arc of arcs) {
            if (hiddenArcs.has(arc.title)) continue;
            arc.chapters = arc.chapters.filter(chapter => !hiddenChapters.has(chapterRef(arc.title, chapter.number)));
            if (!arc.chapters.length) continue;
            arc.chapterCount = arc.chapters.length;
            arc.messageCount = arc.chapters.reduce((total, chapter) => total + chapter.count, 0);
            visible.push(arc);
        }
        return { ...raw, arcs: visible };
    }

    function arcState(title, create = false) {
        const data = store();
        const key = String(title || '').trim();
        if (!key) return null;
        if (!data.arcs[key] && create) {
            data.arcs[key] = { title: key, chapters: {}, summary: '', anchor: '', updatedAt: 0 };
        }
        return data.arcs[key] || null;
    }

    function chapterState(title, number, name = '', create = false) {
        const arc = arcState(title, create);
        if (!arc) return null;
        const key = String(number ?? 0);
        if (!arc.chapters[key] && create) {
            arc.chapters[key] = { number, name: name || '', summary: '', updatedAt: 0, sourceMessages: 0 };
        }
        const chapter = arc.chapters[key];
        if (chapter && name && !chapter.name) chapter.name = name;
        return chapter || null;
    }

    /** Cobertura real del índice: lo que queda en capítulos, huérfano o ignorado a mano. */
    function withCoverage(raw) {
        const chapters = raw.arcs.reduce((sum, arc) => sum + arc.messageCount, 0);
        const orphans = raw.coverage?.orphans ?? 0;
        const total = raw.coverage?.total ?? chapters + orphans;
        raw.coverage = { total, chapters, orphans, ignored: Math.max(0, total - chapters - orphans) };
        return raw;
    }

    function refresh() {
        index = withCoverage(applyOverrides(buildIndex(getChat())));
        return index;
    }

    function ignoreChapter(title, number) {
        const ref = chapterRef(title, number);
        const { ignored } = store().overrides;
        if (!ignored.includes(ref)) {
            ignored.push(ref);
            saveStore();
        }
        refresh();
    }

    function ignoreArc(title) {
        const ref = `arc::${String(title || '').trim()}`;
        const { ignored } = store().overrides;
        if (!ignored.includes(ref)) {
            ignored.push(ref);
            saveStore();
        }
        refresh();
    }

    function moveChapter(from, number, to) {
        const target = String(to || '').trim();
        if (!target || target === from) return false;
        store().overrides.moves.push({ from, number, to: target });
        saveStore();
        refresh();
        return true;
    }

    function restoreIndex() {
        const data = store();
        data.overrides = { ignored: [], moves: [] };
        saveStore();
        refresh();
        return data.overrides;
    }

    function overrides() {
        return store().overrides;
    }

    function findChapter(title, number) {
        const arc = index.arcs.find(item => item.title === title);
        if (!arc) return null;
        return arc.chapters.find(item => item.number === number) || null;
    }

    async function blocksOfTranscript(transcript) {
        const blocks = [];
        for (const [position, raw] of transcript.split(/\n\n(?=### )/).entries()) {
            const text = raw.trim();
            if (!text) continue;
            blocks.push({ position, text, tokens: await countTokens(text) });
        }
        return blocks;
    }

    async function compactRange({ arcTitle, chapterNumber, chapterName, start, end, sourceCount }) {
        const transcript = transcriptOf(getChat(), start, end);
        if (!transcript.trim()) throw new Error('Ese rango no tiene texto que compactar');
        return compactTranscript({ arcTitle, chapterNumber, chapterName, transcript, sourceCount });
    }

    async function compactChapter(arcTitle, chapterNumber) {
        const chapter = findChapter(arcTitle, chapterNumber);
        if (!chapter) throw new Error('Capítulo no encontrado en el índice');
        return compactRange({
            arcTitle,
            chapterNumber,
            chapterName: chapter.name,
            start: chapter.start,
            end: chapter.end,
            sourceCount: chapter.count,
        });
    }

    async function compactTranscript({ arcTitle, chapterNumber, chapterName, transcript, sourceCount }) {

        const budget = Math.max(2000, await getBudget());
        const blocks = await blocksOfTranscript(transcript);
        const chunks = chunkBlocks(blocks, budget);
        onLog(`Cap. ${chapterNumber}: ${blocks.length} bloques → ${chunks.length} trozo(s), ${budget} tok`);

        const partials = [];
        for (const [position, chunk] of chunks.entries()) {
            const chunkText = chunk.map(block => block.text).join('\n\n');
            onLog(`  trozo ${position + 1}/${chunks.length} (${chunkText.length} chars)`);
            partials.push(await llm(buildChapterMessages({
                arcTitle,
                chapterNumber,
                chapterName,
                partIndex: position,
                partCount: chunks.length,
                chunkText,
                isLast: position === chunks.length - 1,
            })));
        }

        let summary = partials[0];
        if (partials.length > 1) {
            onLog('  uniendo parciales');
            summary = await llm(buildMergeMessages({
                arcTitle, chapterNumber, chapterName, partials,
            }));
        }

        const state = chapterState(arcTitle, chapterNumber, chapterName, true);
        state.summary = summary;
        state.updatedAt = Date.now();
        state.sourceMessages = sourceCount || 0;
        state.fingerprint = fingerprint(transcript);
        saveStore(store());
        onLog(`Cap. ${chapterNumber} compactado (${summary.length} chars)`, 'ok');
        return summary;
    }

    async function compactArc(arcTitle) {
        const arc = index.arcs.find(item => item.title === arcTitle);
        if (!arc) throw new Error('Arco no encontrado en el índice');

        const chapterSummaries = [];
        for (const chapter of arc.chapters) {
            const state = chapterState(arcTitle, chapter.number, chapter.name, true);
            if (!state.summary) {
                onLog(`Cap. ${chapter.number} sin resumen: se compacta antes`, 'warn');
                state.summary = await compactChapter(arcTitle, chapter.number);
            }
            chapterSummaries.push({
                label: `Cap. ${chapter.number}${chapter.name ? ` — ${chapter.name}` : ''}`,
                summary: state.summary,
            });
        }

        const budget = Math.max(2000, await getBudget());

        const tokens = [];
        for (const item of chapterSummaries) tokens.push(await countTokens(item.summary));
        const total = tokens.reduce((sum, value) => sum + value, 0);

        // Contexto previo: primero se mira cuánto sobra tras los capítulos y se mete
        // OBLIGATORIAMENTE el arco inmediatamente anterior (completo, no su anclaje).
        // Con lo que quede se añaden los más antiguos, del más reciente al más viejo.
        const position = index.arcs.findIndex(item => item.title === arcTitle);
        const pool = index.arcs
            .slice(0, Math.max(0, position))
            .map(item => ({ title: item.title, summary: arcState(item.title)?.summary || '' }))
            .filter(item => item.summary.trim());

        const previousArcs = [];
        let previousTokens = 0;
        const inmediato = pool[pool.length - 1];
        if (inmediato) {
            previousArcs.push(inmediato);
            previousTokens = await countTokens(inmediato.summary);
        }
        let sobrante = budget - total - previousTokens;
        for (let i = pool.length - 2; i >= 0; i -= 1) {
            const usados = await countTokens(pool[i].summary);
            if (usados > sobrante) break;
            previousArcs.unshift(pool[i]);
            previousTokens += usados;
            sobrante -= usados;
        }
        if (pool.length) {
            onLog(
                `Arco "${arcTitle}": contexto previo ${previousArcs.length}/${pool.length} arco(s) `
                + `(${previousTokens} tok, obligatorio el inmediato)`
                + (previousArcs.length < pool.length
                    ? ` · no caben más: ${Math.max(0, sobrante)} tok libres`
                    : ''),
            );
        }

        const chapterBudget = Math.max(2000, budget - previousTokens);

        let summary;
        if (total <= chapterBudget) {
            onLog(`Arco "${arcTitle}": ${chapterSummaries.length} capítulos, ${total} tok → una pasada`);
            summary = await llm(buildArcMessages({ arcTitle, chapterSummaries, previousArcs }));
        } else {
            const blocks = chapterSummaries.map((item, at) => ({
                position: at, text: item.summary, tokens: tokens[at],
            }));
            const batches = chunkBlocks(blocks, chapterBudget, 0);
            onLog(`Arco "${arcTitle}": ${total} tok → ${batches.length} lotes + repaso final`);
            const partials = [];
            for (const [batchIndex, batch] of batches.entries()) {
                const batchSummaries = batch.map((block, offset) => ({
                    label: `Lote ${batchIndex + 1}.${offset + 1}`,
                    summary: block.text,
                }));
                partials.push(await llm(buildArcMessages({
                    arcTitle, chapterSummaries: batchSummaries, previousArcs,
                })));
            }
            summary = await llm(buildMergeMessages({
                arcTitle, chapterNumber: '—', chapterName: 'repaso final', partials,
            }));
        }

        const state = arcState(arcTitle, true);
        state.summary = summary;
        state.anchor = extractAnchor(summary, 8000);
        state.updatedAt = Date.now();
        saveStore(store());
        onLog(`Arco "${arcTitle}" compactado (${summary.length} chars)`, 'ok');
        return summary;
    }

    /**
     * Memoria de los arcos cerrados para inyectar: el más reciente con resumen
     * (o el anterior, si el arco en curso es el último) va COMPLETO; los más
     * antiguos, solo su anclaje final compacto, del más reciente al más viejo.
     */
    function previousAnchor() {
        const arcs = index.arcs;
        if (arcs.length < 2) return null;
        const last = arcs[arcs.length - 1];
        const lastState = arcState(last.title);
        const lastClosed = Boolean(String(lastState?.summary || lastState?.anchor || '').trim());
        const position = lastClosed ? arcs.length - 1 : arcs.length - 2;
        const previous = arcs[position];
        const state = arcState(previous.title);
        const summary = String(state?.summary || '').trim() || String(state?.anchor || '').trim();
        if (!summary) return null;
        const earlier = [];
        for (let i = position - 1; i >= 0; i -= 1) {
            const older = arcState(arcs[i].title);
            const anchor = String(older?.anchor || '').trim() || extractAnchor(older?.summary || '', 8000);
            if (anchor) earlier.push({ title: arcs[i].title, anchor });
        }
        return { arcTitle: previous.title, summary, earlier };
    }

    /** ¿El resumen guardado corresponde al texto actual del capítulo? */
    function isStale(arcTitle, chapterNumber) {
        const chapter = findChapter(arcTitle, chapterNumber);
        const state = chapterState(arcTitle, chapterNumber);
        if (!chapter || !state?.summary) return false;
        return fingerprint(transcriptOf(getChat(), chapter.start, chapter.end)) !== state.fingerprint;
    }

    return {
        refresh,
        get index() { return index; },
        ignoreChapter,
        ignoreArc,
        moveChapter,
        restoreIndex,
        overrides,
        arcState,
        chapterState,
        findChapter,
        compactChapter,
        compactRange,
        compactArc,
        previousAnchor,
        isStale,
    };
}
