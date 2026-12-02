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
    return { version: STORE_VERSION, arcs: {}, declared: null };
}

export function createCompactor({ getChat, getStore, saveStore, llm, countTokens, getBudget, onLog = () => {} }) {
    let index = { arcs: [], warnings: [] };

    function store() {
        return getStore() || emptyStore();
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

    function refresh() {
        index = buildIndex(getChat());
        return index;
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

        let summary;
        if (total <= budget) {
            onLog(`Arco "${arcTitle}": ${chapterSummaries.length} capítulos, ${total} tok → una pasada`);
            summary = await llm(buildArcMessages({ arcTitle, chapterSummaries }));
        } else {
            const blocks = chapterSummaries.map((item, position) => ({
                position, text: item.summary, tokens: tokens[position],
            }));
            const batches = chunkBlocks(blocks, budget, 0);
            onLog(`Arco "${arcTitle}": ${total} tok → ${batches.length} lotes + repaso final`);
            const partials = [];
            for (const [position, batch] of batches.entries()) {
                const batchSummaries = batch.map((block, offset) => ({
                    label: `Lote ${position + 1}.${offset + 1}`,
                    summary: block.text,
                }));
                partials.push(await llm(buildArcMessages({ arcTitle, chapterSummaries: batchSummaries })));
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
     * Anclaje del arco inmediatamente anterior. Solo ese: mirar más atrás
     * inyectaría contexto de hace dos arcos como si fuera el anterior.
     */
    function previousAnchor() {
        const arcs = index.arcs;
        if (arcs.length < 2) return null;
        const previous = arcs[arcs.length - 2];
        const state = arcState(previous.title);
        const anchor = state?.anchor || extractAnchor(state?.summary || '', 8000);
        return anchor ? { arcTitle: previous.title, anchor } : null;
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
