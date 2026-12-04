/**
 * Arc Compactor — pegamento con SillyTavern.
 *
 * El modelo escribe las cabeceras `[Arco: … | Cap. N: …]`; esta extensión las
 * lee, mantiene el índice arco → capítulos, compacta capítulos y arcos con el
 * LLM y publica el anclaje del arco cerrado como inyección de sistema.
 * Nada de esto se escribe en el chat, así que el retain de otras extensiones
 * no lo reindexa.
 */
import {
    eventSource,
    event_types,
    saveSettingsDebounced,
    setExtensionPrompt,
    extension_prompt_types,
    extension_prompt_roles,
} from '../../../../script.js';
import { extension_settings, getContext, saveMetadataDebounced } from '../../../extensions.js';
import { HEADER_RULES, buildInjection, toMarkdown, parseStoreJson, mergeStores } from './core.js';
import { createCompactor, emptyStore } from './compactor.js';

const MODULE = 'arc_compactor';
const META_KEY = 'arcCompactor';
const INJECT_ANCHOR = `${MODULE}_anchor`;
const INJECT_HEADER = `${MODULE}_header`;

const DEFAULTS = {
    enabled: true,
    injectHeaderRules: true,
    injectAnchor: true,
    llmProfileId: '',
    contextTokens: 0,
    outputTokens: 6000,
    overlapRatio: 0.12,
    toolsEnabled: true,
    toolsAuto: false,
};

let context = null;
let settings = null;
let compactor = null;
let busy = false;
let lastChapterKey = '';
let indexCacheKey = '';

function ctx() {
    if (!context) context = getContext();
    return context;
}

function settingsStore() {
    if (!extension_settings[MODULE]) extension_settings[MODULE] = { ...DEFAULTS };
    for (const [key, value] of Object.entries(DEFAULTS)) {
        if (extension_settings[MODULE][key] === undefined) extension_settings[MODULE][key] = value;
    }
    settings = extension_settings[MODULE];
    return settings;
}

function metaStore() {
    const c = ctx();
    if (!c.chatMetadata[META_KEY]) c.chatMetadata[META_KEY] = emptyStore();
    return c.chatMetadata[META_KEY];
}

function log(message, tone = 'info') {
    const box = document.getElementById('arc_compactor_log');
    if (box) {
        const line = document.createElement('div');
        line.className = `arc_log_line arc_log_${tone}`;
        line.textContent = `${new Date().toLocaleTimeString()} · ${message}`;
        box.prepend(line);
        while (box.childElementCount > 60) box.lastElementChild.remove();
    }
    const status = document.getElementById('arc_compactor_status');
    if (status) status.textContent = message;
}

function setBusy(value, label) {
    busy = value;
    document.querySelectorAll('#arc_compactor_panel button').forEach(button => {
        button.disabled = value;
    });
    const status = document.getElementById('arc_compactor_status');
    if (status && label) status.textContent = label;
}

async function runExclusive(label, task) {
    if (busy) return;
    setBusy(true, label);
    try {
        await task();
    } catch (error) {
        log(`Error: ${error?.message || error}`, 'error');
        console.error('[ArcCompactor]', error);
    } finally {
        setBusy(false, 'Listo');
    }
}

// ---------------------------------------------------------------------------
// LLM y presupuesto
// ---------------------------------------------------------------------------

function countTokens(text) {
    const c = ctx();
    if (typeof c.getTokenCountAsync === 'function') return c.getTokenCountAsync(String(text || ''));
    return Promise.resolve(Math.ceil(String(text || '').length / 4));
}

function llm(messages) {
    const c = ctx();
    const service = c.ConnectionManagerRequestService;
    if (!service?.sendRequest) return Promise.reject(new Error('Connection Manager no disponible'));
    const maxTokens = Number(settings.outputTokens) || 6000;
    return service.sendRequest(settings.llmProfileId || undefined, messages, maxTokens, { stream: false })
        .then(result => {
            const text = typeof result === 'string' ? result : (result?.content ?? result?.text ?? '');
            if (!text || !String(text).trim()) throw new Error('El modelo devolvió una respuesta vacía');
            return String(text).trim();
        });
}

async function budget() {
    let contextSize = Number(settings.contextTokens) || 0;
    if (!contextSize) {
        try {
            const profile = ctx().ConnectionManagerRequestService?.getProfile?.(settings.llmProfileId || undefined);
            contextSize = Number(profile?.context) || 0;
        } catch { /* perfil no disponible: se usa el contexto manual */ }
    }
    const output = Number(settings.outputTokens) || 6000;
    const reserve = 1500;
    return contextSize > 0 ? contextSize - output - reserve : 32000 - output;
}

function compactorInstance() {
    if (!compactor) {
        compactor = createCompactor({
            getChat: () => ctx().chat || [],
            getStore: () => metaStore(),
            saveStore: () => saveMetadataDebounced(),
            llm,
            countTokens,
            getBudget: budget,
            onLog: log,
        });
    }
    return compactor;
}

// ---------------------------------------------------------------------------
// Índice e inyección
// ---------------------------------------------------------------------------

function refresh() {
    const instance = compactorInstance();
    const chat = ctx().chat || [];
    const last = chat[chat.length - 1]?.mes || '';
    const key = `${chat.length}|${last.length}|${last.slice(-64)}`;
    if (key !== indexCacheKey) {
        indexCacheKey = key;
        instance.refresh();
    }
    renderTree();
    return instance.index;
}

function refreshInjection() {
    const active = settings.enabled;

    setExtensionPrompt(
        INJECT_HEADER,
        active && settings.injectHeaderRules ? HEADER_RULES : '',
        active && settings.injectHeaderRules ? extension_prompt_types.IN_PROMPT : extension_prompt_types.NONE,
        0,
        false,
        extension_prompt_roles.SYSTEM,
    );

    let text = '';
    if (active && settings.injectAnchor) {
        const previous = compactorInstance().previousAnchor();
        if (previous) text = buildInjection({ arcTitle: previous.arcTitle, anchor: previous.anchor });
    }
    setExtensionPrompt(
        INJECT_ANCHOR,
        text,
        text ? extension_prompt_types.IN_PROMPT : extension_prompt_types.NONE,
        0,
        false,
        extension_prompt_roles.SYSTEM,
    );
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

function miniButton(label, onClick) {
    const button = document.createElement('button');
    button.className = 'menu_button arc_mini';
    button.textContent = label;
    button.addEventListener('click', onClick);
    return button;
}

function chapterLine(arcTitle, chapter) {
    const instance = compactorInstance();
    const state = instance.chapterState(arcTitle, chapter.number);
    const row = document.createElement('div');
    row.className = 'arc_chapter_row';

    const stale = state?.summary ? instance.isStale(arcTitle, chapter.number) : false;
    const label = document.createElement('span');
    label.className = state?.summary ? 'arc_chapter_label arc_done' : 'arc_chapter_label';
    label.textContent = `Cap. ${chapter.number ?? '?'}${chapter.name ? ` — ${chapter.name}` : ''} · ${chapter.count} msgs`
        + (stale ? ' · obsoleto' : '');
    if (stale) label.classList.add('arc_stale');
    row.appendChild(label);

    row.appendChild(miniButton('Compactar', () => runExclusive(`Compactando cap. ${chapter.number}…`, async () => {
        await instance.compactChapter(arcTitle, chapter.number);
        refresh();
    })));

    if (state?.summary) {
        row.appendChild(miniButton('Ver', () => showSummary(arcTitle, chapter.number)));
    }
    return row;
}

function renderTree() {
    const host = document.getElementById('arc_compactor_tree');
    if (!host) return;
    host.innerHTML = '';
    const instance = compactorInstance();
    const arcs = instance.index.arcs;

    if (!arcs.length) {
        host.innerHTML = '<small>Sin cabeceras en este chat todavía.</small>';
        return;
    }

    for (const arc of arcs) {
        const details = document.createElement('details');
        details.className = 'arc_block';
        details.open = true;

        const done = arc.chapters.filter(chapter => instance.chapterState(arc.title, chapter.number)?.summary).length;
        const summary = document.createElement('summary');
        summary.innerHTML = `<b>${arc.title}</b> <small>· ${done}/${arc.chapters.length} capítulos resumidos</small>`;
        details.appendChild(summary);

        for (const chapter of arc.chapters) details.appendChild(chapterLine(arc.title, chapter));

        const actions = document.createElement('div');
        actions.className = 'arc_arc_actions';
        const pending = arc.chapters.filter(chapter => !instance.chapterState(arc.title, chapter.number)?.summary);
        if (pending.length) {
            actions.appendChild(miniButton(`Compactar pendientes (${pending.length})`, () => runExclusive(
                `Compactando ${pending.length} capítulo(s) pendientes…`,
                async () => {
                    for (const chapter of pending) {
                        log(`Cap. ${chapter.number}: pendiente → compactando`);
                        await instance.compactChapter(arc.title, chapter.number);
                        refresh();
                    }
                    log(`Arco "${arc.title}": ${pending.length} capítulo(s) al día`, 'ok');
                    refresh();
                    refreshInjection();
                },
            )));
        }
        actions.appendChild(miniButton('Cerrar arco', () => runExclusive(`Compactando arco "${arc.title}"…`, async () => {
            await instance.compactArc(arc.title);
            refresh();
            refreshInjection();
        })));
        actions.appendChild(miniButton('Exportar .md', () => exportArc(arc.title)));
        details.appendChild(actions);

        host.appendChild(details);
    }

    const orphans = instance.index.orphans || [];
    if (orphans.length) {
        const box = document.createElement('div');
        box.className = 'arc_orphans';
        const title = document.createElement('div');
        title.innerHTML = '<b>Tramos sin cabecera</b> <small>(historia anterior a la extensión)</small>';
        box.appendChild(title);
        for (const orphan of orphans) {
            const row = document.createElement('div');
            row.className = 'arc_chapter_row';
            const label = document.createElement('span');
            label.className = 'arc_chapter_label';
            label.textContent = `${orphan.count} msgs (posiciones ${orphan.start + 1}-${orphan.end + 1})`;
            row.appendChild(label);
            row.appendChild(miniButton('Adoptar y compactar', () => runExclusive('Compactando tramo adoptado…', async () => {
                const lastArc = instance.index.arcs[instance.index.arcs.length - 1];
                await instance.compactRange({
                    arcTitle: lastArc?.title || 'Prólogo',
                    chapterNumber: 0,
                    chapterName: 'Prólogo (adoptado)',
                    start: orphan.start,
                    end: orphan.end,
                    sourceCount: orphan.count,
                });
                refresh();
                refreshInjection();
            })));
            box.appendChild(row);
        }
        host.appendChild(box);
    }

    const warnings = document.getElementById('arc_compactor_warnings');
    if (warnings) {
        warnings.innerHTML = '';
        for (const warning of instance.index.warnings.slice(0, 6)) {
            const line = document.createElement('div');
            line.className = 'arc_warning';
            line.textContent = `· ${warning}`;
            warnings.appendChild(line);
        }
    }
}

function showSummary(arcTitle, chapterNumber) {
    const state = compactorInstance().chapterState(arcTitle, chapterNumber);
    const editor = document.getElementById('arc_compactor_editor');
    if (!state || !editor) return;
    editor.value = state.summary || '';
    editor.dataset.arc = arcTitle;
    editor.dataset.chapter = String(chapterNumber);
    editor.focus();
    log(`Editando Cap. ${chapterNumber}`);
}

function exportArc(arcTitle) {
    const instance = compactorInstance();
    const arc = instance.index.arcs.find(item => item.title === arcTitle);
    if (!arc) return;
    const chapters = arc.chapters.map(chapter => ({
        number: chapter.number,
        name: chapter.name,
        summary: instance.chapterState(arcTitle, chapter.number)?.summary || '',
    }));
    const markdown = toMarkdown({ arc: { title: arcTitle }, chapters });
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${arcTitle.replace(/[^\w\-]+/g, '_')}.md`;
    anchor.click();
    URL.revokeObjectURL(url);
    log('Exportado .md', 'ok');
}

// ---------------------------------------------------------------------------
// Herramientas
// ---------------------------------------------------------------------------

function requestClose(kind, arcTitle, chapterNumber) {
    const what = kind === 'arc'
        ? `cerrar el arco "${arcTitle}"`
        : `cerrar el capítulo ${chapterNumber} de "${arcTitle}"`;
    if (!settings.toolsAuto) {
        log(`El modelo pide ${what}. Confirma en el panel.`, 'warn');
        return Promise.resolve(`El usuario debe confirmar ${what} en el panel de Arc Compactor.`);
    }
    return runExclusive(`El modelo pide ${what}…`, async () => {
        const instance = compactorInstance();
        if (kind === 'arc') await instance.compactArc(arcTitle);
        else await instance.compactChapter(arcTitle, chapterNumber);
        refresh();
        refreshInjection();
    }).then(() => `Hecho: ${what}.`);
}

function registerTools() {
    const c = ctx();
    if (!c.registerFunctionTool) return;
    const shouldRegister = () => settingsStore().enabled && settings.toolsEnabled;

    c.registerFunctionTool({
        name: 'arc_close_chapter',
        displayName: 'Arc: cerrar capítulo',
        description: 'Cierra y compacta un capítulo que ha terminado. Requiere confirmación del usuario salvo modo automático.',
        parameters: {
            type: 'object',
            properties: {
                arc_title: { type: 'string', description: 'Título del arco actual, tal cual aparece en la cabecera.' },
                chapter_number: { type: 'number', description: 'Número del capítulo que termina.' },
            },
            required: ['arc_title', 'chapter_number'],
        },
        action: args => requestClose('chapter', String(args?.arc_title || ''), Number(args?.chapter_number)),
        formatMessage: () => 'Cerrando capítulo…',
        shouldRegister,
        stealth: false,
    });

    c.registerFunctionTool({
        name: 'arc_close_arc',
        displayName: 'Arc: cerrar arco',
        description: 'Cierra un arco completo y lo compacta en un resumen de arco. Requiere confirmación del usuario salvo modo automático.',
        parameters: {
            type: 'object',
            properties: { arc_title: { type: 'string', description: 'Título del arco que termina.' } },
            required: ['arc_title'],
        },
        action: args => requestClose('arc', String(args?.arc_title || '')),
        formatMessage: () => 'Cerrando arco…',
        shouldRegister,
        stealth: false,
    });
}

// ---------------------------------------------------------------------------
// Eventos y arranque
// ---------------------------------------------------------------------------

function chapterKey() {
    const arcs = compactorInstance().index.arcs;
    const arc = arcs[arcs.length - 1];
    const chapter = arc?.chapters?.[arc.chapters.length - 1];
    return arc && chapter ? `${arc.title} · Cap. ${chapter.number}` : '';
}

function onChatChanged() {
    indexCacheKey = '';
    refresh();
    lastChapterKey = chapterKey();
    refreshInjection();
    const editor = document.getElementById('arc_compactor_editor');
    if (editor) {
        editor.value = '';
        delete editor.dataset.arc;
    }
}

function onMessage() {
    refresh();
    const key = chapterKey();
    if (key && lastChapterKey && key !== lastChapterKey) {
        log(`Capítulo nuevo: ${key}. ¿Cerramos el anterior?`, 'warn');
    }
    if (key) lastChapterKey = key;
    refreshInjection();
}

function bindUi() {
    const bindCheckbox = (selector, key, after) => {
        const element = document.querySelector(selector);
        if (!element) return;
        element.checked = !!settings[key];
        element.addEventListener('change', function () {
            settings[key] = this.checked;
            saveSettingsDebounced();
            if (after) after();
        });
    };
    const bindNumber = (selector, key, transform = Number) => {
        const element = document.querySelector(selector);
        if (!element) return;
        element.value = settings[key];
        element.addEventListener('change', function () {
            settings[key] = transform(this.value);
            saveSettingsDebounced();
        });
    };

    bindCheckbox('#arc_compactor_enabled', 'enabled', () => { refresh(); refreshInjection(); });
    bindCheckbox('#arc_compactor_header_rules', 'injectHeaderRules', refreshInjection);
    bindCheckbox('#arc_compactor_anchor', 'injectAnchor', refreshInjection);
    bindCheckbox('#arc_compactor_tools', 'toolsEnabled');
    bindCheckbox('#arc_compactor_tools_auto', 'toolsAuto');
    bindNumber('#arc_compactor_context', 'contextTokens');
    bindNumber('#arc_compactor_output', 'outputTokens');
    bindNumber('#arc_compactor_overlap', 'overlapRatio');

    const profile = document.querySelector('#arc_compactor_profile');
    if (profile) {
        profile.value = settings.llmProfileId || '';
        profile.addEventListener('change', function () {
            settings.llmProfileId = String(this.value || '').trim();
            saveSettingsDebounced();
        });
    }

    document.querySelector('#arc_compactor_export_json')?.addEventListener('click', () => {
        const data = JSON.stringify(metaStore(), null, 2);
        const blob = new Blob([data], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `arc-compactor-${(ctx().chatMetadata?.file_name || 'chat')}.json`;
        anchor.click();
        URL.revokeObjectURL(url);
        log('Almacén exportado a JSON', 'ok');
    });

    document.querySelector('#arc_compactor_import_json')?.addEventListener('click', async () => {
        const input = document.getElementById('arc_compactor_import_file');
        input?.click();
    });

    document.querySelector('#arc_compactor_import_file')?.addEventListener('change', async function () {
        const file = this.files?.[0];
        if (!file) return;
        try {
            const incoming = parseStoreJson(await file.text());
            const mode = document.getElementById('arc_compactor_import_mode')?.value === 'replace' ? 'replace' : 'merge';
            const merged = mergeStores(metaStore(), incoming, mode);
            ctx().chatMetadata[META_KEY] = merged;
            saveMetadataDebounced();
            refresh();
            refreshInjection();
            log(`Importado (${mode}): ${Object.keys(incoming.arcs).length} arco(s)`, 'ok');
        } catch (error) {
            log(`Importación fallida: ${error?.message || error}`, 'error');
        } finally {
            this.value = '';
        }
    });

    document.querySelector('#arc_compactor_refresh')?.addEventListener('click', () => {
        refresh();
        refreshInjection();
        log('Índice reconstruido');
    });

    document.querySelector('#arc_compactor_save')?.addEventListener('click', () => {
        const editor = document.getElementById('arc_compactor_editor');
        if (!editor?.dataset.arc) return;
        const state = compactorInstance().chapterState(editor.dataset.arc, Number(editor.dataset.chapter), '', true);
        if (!state) return;
        state.summary = editor.value;
        state.updatedAt = Date.now();
        saveMetadataDebounced();
        refresh();
        log('Resumen guardado a mano', 'ok');
    });

    document.querySelector('#arc_compactor_reextract')?.addEventListener('click', () => {
        const editor = document.getElementById('arc_compactor_editor');
        if (!editor?.dataset.arc) return;
        const arcTitle = editor.dataset.arc;
        const chapterNumber = Number(editor.dataset.chapter);
        runExclusive('Rehaciendo resumen…', async () => {
            await compactorInstance().compactChapter(arcTitle, chapterNumber);
            refresh();
            showSummary(arcTitle, chapterNumber);
        });
    });

    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
    eventSource.on(event_types.MESSAGE_RECEIVED, onMessage);
    if (event_types.CHARACTER_MESSAGE_RENDERED) {
        eventSource.makeLast(event_types.CHARACTER_MESSAGE_RENDERED, onMessage);
    }
    if (event_types.MESSAGE_EDITED) eventSource.on(event_types.MESSAGE_EDITED, onMessage);
    if (event_types.MESSAGE_SWIPE) eventSource.on(event_types.MESSAGE_SWIPE, onMessage);
}

async function mountUi() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host || document.getElementById('arc_compactor_panel')) return;
    const url = new URL('./settings.html', import.meta.url);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`No pude cargar settings.html (${response.status})`);
    host.insertAdjacentHTML('beforeend', await response.text());
    bindUi();
    refresh();
    refreshInjection();
    log('Arc Compactor listo');
}

jQuery(async () => {
    settingsStore();
    try {
        await mountUi();
        registerTools();
    } catch (error) {
        console.error('[ArcCompactor] arranque fallido', error);
    }
});
