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
    getRequestHeaders,
} from '../../../../script.js';
import { extension_settings, getContext, saveMetadataDebounced } from '../../../extensions.js';
import {
    HEADER_RULES, buildInjection, toMarkdown, parseStoreJson, mergeStores, isChapterClosed,
    normalizeBaseUrl, parseModelsResponse, indexSignature, stripThinking,
} from './core.js';
import { createCompactor, emptyStore } from './compactor.js';

const MODULE = 'arc_compactor';
const META_KEY = 'arcCompactor';
const INJECT_ANCHOR = `${MODULE}_anchor`;
const INJECT_HEADER = `${MODULE}_header`;

const DEFAULTS = {
    enabled: true,
    injectHeaderRules: true,
    injectAnchor: true,
    llmSource: 'profile',
    llmProfileId: '',
    llmModel: '',
    endpointUrl: '',
    endpointKey: '',
    endpointModel: '',
    contextTokens: 0,
    outputTokens: 6000,
    reasoning: 'none',   // none | low | medium | high | xhigh: razonamiento DEL RESUMIDOR
    overlapRatio: 0.12,
    toolsEnabled: true,
    toolsAuto: false,
};

let settings = null;
let compactor = null;
let busy = false;
let lastChapterKey = '';
let indexCacheKey = '';

/**
 * Contexto de SillyTavern, SIN cachear. Al abrir un chat, ST REASIGNA `chat` y
 * `chat_metadata` (`chat_metadata = chatHeader?.chat_metadata ?? {}`), así que
 * guardar el contexto de la primera llamada deja el almacén apuntando a un objeto
 * huérfano: los resúmenes se escribían ahí y el guardado persistía metadatos vacíos.
 */
function ctx() {
    return getContext();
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

/** Tokens extra para el pensamiento: se suman a max_tokens o el resumen se corta. */
const REASONING_MARGIN = { none: 0, low: 2000, medium: 4000, high: 8000, xhigh: 16000 };

/** Parámetros de razonamiento para el proveedor; null si está apagado. */
function reasoningPayload() {
    const level = String(settings?.reasoning || 'none').toLowerCase();
    if (level === 'none' || !REASONING_MARGIN[level]) return null;
    return { reasoning_effort: level };
}

function reasoningMargin() {
    return REASONING_MARGIN[String(settings?.reasoning || 'none').toLowerCase()] || 0;
}

function pickText(result) {
    const raw = typeof result === 'string' ? result : (result?.content ?? result?.text ?? '');
    if (!raw || !String(raw).trim()) throw new Error('El modelo devolvió una respuesta vacía');
    const text = stripThinking(String(raw));
    if (!text) throw new Error('El modelo solo devolvió razonamiento, sin resumen');
    return text;
}

/** Compactación contra un endpoint propio (OpenAI compatible), sin preset del chat. */
async function callEndpoint(messages) {
    const base = normalizeBaseUrl(settings.endpointUrl);
    if (!base) throw new Error('Falta la URL del endpoint');
    if (!settings.endpointModel) throw new Error('Falta el modelo del endpoint');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.endpointKey) headers.Authorization = `Bearer ${settings.endpointKey}`;

    const enviar = async (reasoning) => {
        const body = {
            model: settings.endpointModel,
            messages,
            max_tokens: (Number(settings.outputTokens) || 6000) + (reasoning ? reasoningMargin() : 0),
            temperature: 0.3,
            stream: false,
        };
        if (reasoning) Object.assign(body, reasoning);
        return fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(600000),
        });
    };

    const reasoning = reasoningPayload();
    let response = await enviar(reasoning);
    if (!response.ok && reasoning && response.status === 400) {
        // Proveedores que no aceptan reasoning_effort: se reintenta sin él en vez de fallar.
        const detalle = (await response.clone().text()).slice(0, 200);
        if (/reasoning|effort|thinking/i.test(detalle)) {
            log('El proveedor rechaza reasoning_effort: se repite sin razonamiento', 'warn');
            response = await enviar(null);
        }
    }
    if (!response.ok) {
        const detail = (await response.text()).slice(0, 200);
        throw new Error(`Endpoint ${response.status}: ${detail}`);
    }
    const data = await response.json();
    return pickText(data?.choices?.[0]?.message ?? data);
}

function llm(messages) {
    if (settings.llmSource === 'endpoint') return callEndpoint(messages);

    const c = ctx();
    const service = c.ConnectionManagerRequestService;
    if (!service?.sendRequest) return Promise.reject(new Error('Connection Manager no disponible'));
    // Valor vacío = "perfil activo del chat". Hay que resolverlo: sendRequest(undefined)
    // revienta con "Profile not found (ID: undefined)".
    const profileId = settings.llmProfileId || activeProfileId();
    if (!profileId) {
        return Promise.reject(new Error('No hay perfil de conexión: elige uno en el panel o usa un endpoint propio'));
    }
    const reasoning = reasoningPayload();
    const maxTokens = (Number(settings.outputTokens) || 6000) + reasoningMargin();
    const override = {
        ...(settings.llmModel ? { model: settings.llmModel } : {}),
        ...(reasoning || {}),
    };
    // includePreset/includeInstruct en false: el preset del chat (Director de juego)
    // convertiría el resumen en narración. Aquí solo manda nuestro prompt.
    return service.sendRequest(
        profileId,
        messages,
        maxTokens,
        { stream: false, includePreset: false, includeInstruct: false },
        override,
    ).then(pickText);
}

/** Perfiles del Connection Manager disponibles. */
function listProfiles() {
    try {
        return (extension_settings.connectionManager?.profiles ?? []).map(profile => ({
            id: profile.id,
            label: `${profile.name || profile.id}${profile.model ? ` · ${profile.model}` : ''}`,
            model: profile.model || '',
        }));
    } catch {
        return [];
    }
}

function activeProfileId() {
    return extension_settings.connectionManager?.selectedProfile || '';
}

/**
 * Modelos de un perfil del Connection Manager. La petición va al backend de
 * SillyTavern, que resuelve la API key desde su almacén de secretos: la clave
 * no pasa por esta extensión.
 */
async function discoverProfileModels(profileId) {
    const profile = profileId ? ctx().ConnectionManagerRequestService?.getProfile(profileId) : null;
    if (!profile) throw new Error('No hay perfil seleccionado');
    const body = {
        chat_completion_source: profile.api,
        secret_id: profile['secret-id'],
        custom_url: profile['api-url'],
        reverse_proxy: profile['api-url'],
    };
    const response = await fetch('/api/backends/chat-completions/status', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`SillyTavern respondió ${response.status}`);
    const payload = await response.json();
    if (payload?.error) throw new Error(payload?.message || 'El proveedor no devolvió modelos');
    const models = parseModelsResponse(payload);
    if (!models.length) throw new Error('El proveedor no devolvió modelos');
    return models;
}

/** Modelos del endpoint propio, para el desplegable. */
async function discoverEndpointModels() {
    const base = normalizeBaseUrl(settings.endpointUrl);
    if (!base) throw new Error('Escribe primero la URL del endpoint');
    const headers = {};
    if (settings.endpointKey) headers.Authorization = `Bearer ${settings.endpointKey}`;
    const response = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`El endpoint respondió ${response.status}`);
    const models = parseModelsResponse(await response.json());
    if (!models.length) throw new Error('El endpoint no devolvió modelos');
    return models;
}

async function budget() {
    let contextSize = Number(settings.contextTokens) || 0;
    // En modo endpoint el presupuesto sale del campo de contexto, no del perfil.
    if (!contextSize && settings.llmSource !== 'endpoint') {
        try {
            const profileId = settings.llmProfileId || activeProfileId();
            const profile = profileId ? ctx().ConnectionManagerRequestService?.getProfile?.(profileId) : null;
            const preset = profile?.preset ? extension_settings.presets?.[profile.preset] : null;
            contextSize = Number(profile?.context) || Number(preset?.openai_max_context) || 0;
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
            // Guardado inmediato: el debounced puede perderse si se recarga o se cambia
            // de chat en la ventana de espera.
            saveStore: () => {
                const c = ctx();
                if (typeof c.saveMetadata === 'function') {
                    Promise.resolve(c.saveMetadata()).catch(error => console.error('[ArcCompactor] guardado', error));
                    return;
                }
                saveMetadataDebounced();
            },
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
    // La firma incluye ocultos y ajustes: ocultar un OOC no cambia ni la longitud
    // del chat ni el último mensaje, y antes eso dejaba el índice congelado.
    const key = indexSignature(chat, instance.overrides());
    if (key !== indexCacheKey) {
        indexCacheKey = key;
        instance.refresh();
    }
    renderTree();
    return instance.index;
}

/** ¿Qué se está inyectando ahora mismo? Devuelve el texto exacto de ambos bloques. */
function injectionPreview() {
    const parts = [];
    if (settings.enabled && settings.injectHeaderRules) {
        parts.push('=== REGLAS DE CABECERA (bloque de sistema) ===\n' + HEADER_RULES);
    }
    if (settings.enabled && settings.injectAnchor) {
        const previous = compactorInstance().previousAnchor();
        parts.push('=== ANCLAJE DEL ARCO ANTERIOR (bloque de sistema) ===\n'
            + (previous
                ? buildInjection({ arcTitle: previous.arcTitle, anchor: previous.anchor })
                : '(nada: no hay un arco anterior con resumen)'));
    }
    if (!parts.length) return '(inyección desactivada)';
    return parts.join('\n\n\n');
}

function showInjection() {
    const editor = document.getElementById('arc_compactor_editor');
    if (!editor) return;
    editor.value = injectionPreview();
    // Sin arco ni capítulo: Guardar y Rehacer no hacen nada sobre esta vista.
    editor.dataset.arc = '';
    editor.dataset.chapter = '';
    editor.scrollTop = 0;
    const text = editor.value;
    log(`Inyección: ${text.length} caracteres, ~${Math.ceil(text.length / 4)} tokens`);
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

/**
 * Modal de confirmación propio: corto, con Sí / No, y sin depender de los popups
 * de SillyTavern (que cambian entre versiones).
 */
function confirmAction(title, message) {
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'arc_modal_overlay';
        overlay.innerHTML = `
            <div class="arc_modal" role="dialog" aria-modal="true" aria-labelledby="arc_modal_title">
                <div class="arc_modal_title" id="arc_modal_title"></div>
                <div class="arc_modal_message"></div>
                <div class="arc_modal_actions">
                    <button class="menu_button arc_modal_yes">Sí</button>
                    <button class="menu_button arc_modal_no">No</button>
                </div>
            </div>`;
        overlay.querySelector('.arc_modal_title').textContent = title;
        overlay.querySelector('.arc_modal_message').textContent = message;

        const close = (value) => {
            document.removeEventListener('keydown', onKey, true);
            overlay.remove();
            resolve(value);
        };
        const onKey = (event) => {
            if (event.key === 'Escape') close(false);
            if (event.key === 'Enter') close(true);
        };

        overlay.querySelector('.arc_modal_yes').addEventListener('click', () => close(true));
        overlay.querySelector('.arc_modal_no').addEventListener('click', () => close(false));
        overlay.addEventListener('click', (event) => { if (event.target === overlay) close(false); });
        document.addEventListener('keydown', onKey, true);
        document.body.appendChild(overlay);
        overlay.querySelector('.arc_modal_no').focus();
    });
}

/** Elige el arco destino de un capítulo. Devuelve el título o null si se cancela. */
function pickArc(currentTitle) {
    return new Promise(resolve => {
        const titles = compactorInstance().index.arcs.map(arc => arc.title).filter(title => title !== currentTitle);
        if (!titles.length) {
            log('Solo hay un arco en el chat: no hay a dónde moverlo', 'warn');
            resolve(null);
            return;
        }
        const overlay = document.createElement('div');
        overlay.className = 'arc_modal_overlay';
        overlay.innerHTML = `
            <div class="arc_modal" role="dialog" aria-modal="true" aria-labelledby="arc_modal_title">
                <div class="arc_modal_title" id="arc_modal_title">Mover capítulo</div>
                <div class="arc_modal_message">¿A qué arco?</div>
                <select class="text_pole arc_modal_select"></select>
                <div class="arc_modal_actions">
                    <button class="menu_button arc_modal_yes">Mover</button>
                    <button class="menu_button arc_modal_no">Cancelar</button>
                </div>
            </div>`;
        const select = overlay.querySelector('.arc_modal_select');
        for (const title of titles) {
            const option = document.createElement('option');
            option.value = title;
            option.textContent = title;   // textContent: el título lo escribe el modelo
            select.appendChild(option);
        }

        const close = (value) => {
            document.removeEventListener('keydown', onKey, true);
            overlay.remove();
            resolve(value);
        };
        const onKey = (event) => {
            if (event.key === 'Escape') close(null);
            if (event.key === 'Enter') close(select.value || null);
        };

        overlay.querySelector('.arc_modal_yes').addEventListener('click', () => close(select.value || null));
        overlay.querySelector('.arc_modal_no').addEventListener('click', () => close(null));
        overlay.addEventListener('click', (event) => { if (event.target === overlay) close(null); });
        document.addEventListener('keydown', onKey, true);
        document.body.appendChild(overlay);
        select.focus();
    });
}

function inProgressWarning(chapterLabel, next) {
    return confirmAction(
        'Capítulo en curso',
        `${chapterLabel}${next ? ` no tiene siguiente todavía` : ' es el capítulo actual'}. `
        + 'Si lo compactas ahora, el resumen quedará incompleto y habrá que rehacerlo. ¿Seguir?',
    );
}

function miniButton(label, onClick) {
    const button = document.createElement('button');
    button.className = 'menu_button arc_mini';
    button.textContent = label;
    // El árbol se re-renderiza tras cada capítulo: sin esto los botones nuevos salen
    // activos en mitad de una tanda aunque el panel esté ocupado.
    button.disabled = busy;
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
    // El nombre se corta con puntos suspensivos; el navegador lo enseña entero al pasar el ratón.
    label.title = `Cap. ${chapter.number ?? '?'}${chapter.name ? ` — ${chapter.name}` : ''}\n${chapter.count} mensajes (${chapter.start + 1}-${chapter.end + 1})`;
    if (stale) label.classList.add('arc_stale');
    row.appendChild(label);

    const closed = isChapterClosed(instance.index, arcTitle, chapter.number);
    row.appendChild(miniButton(closed ? 'Compactar' : 'Compactar (en curso)', async () => {
        if (!closed) {
            const label = `Cap. ${chapter.number}${chapter.name ? ` — ${chapter.name}` : ''}`;
            if (!(await inProgressWarning(label, true))) return;
        }
        await runExclusive(`Compactando cap. ${chapter.number}…`, async () => {
            await instance.compactChapter(arcTitle, chapter.number);
            refresh();
        });
    }));

    if (state?.summary) {
        row.appendChild(miniButton('Ver', () => showSummary(arcTitle, chapter.number)));
    }

    row.appendChild(miniButton('Mover', async () => {
        const target = await pickArc(arcTitle);
        if (!target) return;
        instance.moveChapter(arcTitle, chapter.number, target);
        log(`Cap. ${chapter.number}: movido a "${target}"`);
        refresh();
    }));

    row.appendChild(miniButton('Ignorar', async () => {
        const ok = await confirmAction(
            'Ignorar capítulo',
            `El capítulo ${chapter.number} "${chapter.name}" dejará de contar como pendiente y no se compactará. `
            + 'No borra nada del chat.',
        );
        if (!ok) return;
        instance.ignoreChapter(arcTitle, chapter.number);
        log(`Cap. ${chapter.number}: ignorado en el índice`);
        refresh();
    }));
    return row;
}

function renderTree() {
    const host = document.getElementById('arc_compactor_tree');
    if (!host) return;
    host.innerHTML = '';
    const instance = compactorInstance();
    const arcs = instance.index.arcs;

    const coverage = instance.index.coverage;
    if (coverage) {
        // Cuadre de mensajes: si un capítulo no cubre lo que debería, se ve aquí y se avisa.
        const line = document.createElement('div');
        const descuadre = coverage.chapters + coverage.orphans + coverage.ignored !== coverage.total;
        line.className = 'arc_coverage' + (coverage.orphans || coverage.ignored || descuadre ? ' arc_coverage_warn' : '');
        line.textContent = `${coverage.chapters} de ${coverage.total} mensajes en capítulos`
            + (coverage.orphans ? ` · ${coverage.orphans} sin cabecera` : '')
            + (coverage.ignored ? ` · ${coverage.ignored} ignorados` : '')
            + (descuadre ? ' · ⚠ descuadre' : '');
        line.title = 'Cada mensaje del chat debe caer en un capítulo, quedar sin cabecera o estar ignorado a mano.';
        host.appendChild(line);
        if (descuadre) log(`Índice descuadrado: ${coverage.chapters + coverage.orphans + coverage.ignored} de ${coverage.total}`, 'warn');
    }

    const fixes = instance.overrides();
    if (fixes.ignored.length || fixes.moves.length) {
        const count = fixes.ignored.length + fixes.moves.length;
        const undo = document.createElement('div');
        undo.className = 'arc_arc_actions';
        undo.appendChild(miniButton(`Deshacer ajustes del índice (${count})`, () => {
            instance.restoreIndex();
            log('Índice restaurado: sin capítulos ignorados ni movidos');
            refresh();
        }));
        host.appendChild(undo);
    }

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
        // textContent: el título viene del chat (lo escribe el modelo) y no debe
        // interpretarse como HTML.
        const titleNode = document.createElement('b');
        titleNode.textContent = arc.title;
        const counts = document.createElement('small');
        counts.textContent = ` · ${done}/${arc.chapters.length} capítulos resumidos`;
        summary.append(titleNode, counts);
        details.appendChild(summary);

        for (const chapter of arc.chapters) details.appendChild(chapterLine(arc.title, chapter));

        const actions = document.createElement('div');
        actions.className = 'arc_arc_actions';
        const pending = arc.chapters.filter(chapter =>
            !instance.chapterState(arc.title, chapter.number)?.summary
            && isChapterClosed(instance.index, arc.title, chapter.number));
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
        const isLastArc = instance.index.arcs[instance.index.arcs.length - 1]?.title === arc.title;
        actions.appendChild(miniButton('Cerrar arco', async () => {
            if (isLastArc) {
                const current = arc.chapters[arc.chapters.length - 1];
                const ok = await confirmAction(
                    'Arco en curso',
                    `"${arc.title}" todavía no ha terminado. Su último capítulo (${current?.number ?? '?'}) se resumirá tal como está. ¿Cerrar igualmente?`,
                );
                if (!ok) return;
            }
            await runExclusive(`Compactando arco "${arc.title}"…`, async () => {
            await instance.compactArc(arc.title);
            refresh();
            refreshInjection();
            });
        }));
        if (instance.arcState(arc.title)?.summary) {
            actions.appendChild(miniButton('Ver', () => showArcSummary(arc.title)));
        }
        actions.appendChild(miniButton('Exportar .md', () => exportArc(arc.title)));
        actions.appendChild(miniButton('Ignorar arco', async () => {
            const ok = await confirmAction(
                'Ignorar arco',
                `"${arc.title}" saldrá del índice: sus capítulos no contarán ni se compactarán. No borra nada del chat.`,
            );
            if (!ok) return;
            instance.ignoreArc(arc.title);
            log(`Arco "${arc.title}": ignorado en el índice`);
            refresh();
        }));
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

function showArcSummary(arcTitle) {
    const state = compactorInstance().arcState(arcTitle);
    const editor = document.getElementById('arc_compactor_editor');
    if (!editor) return;
    editor.value = state?.summary || '';
    editor.dataset.arc = arcTitle;
    editor.dataset.chapter = 'arc';
    editor.focus();
    log(state?.summary ? `Resumen del arco "${arcTitle}"` : `El arco "${arcTitle}" no tiene resumen todavía`);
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

    const source = document.querySelector('#arc_compactor_source');
    const profileSelect = document.querySelector('#arc_compactor_profile');
    const modelInput = document.querySelector('#arc_compactor_model');
    const endpointUrl = document.querySelector('#arc_compactor_endpoint_url');
    const endpointKey = document.querySelector('#arc_compactor_endpoint_key');
    const endpointModel = document.querySelector('#arc_compactor_endpoint_model');

    const renderSources = () => {
        const isEndpoint = settings.llmSource === 'endpoint';
        document.querySelector('#arc_compactor_source_profile')?.toggleAttribute('hidden', isEndpoint);
        document.querySelector('#arc_compactor_source_endpoint')?.toggleAttribute('hidden', !isEndpoint);
    };

    const renderProfiles = () => {
        if (!profileSelect) return;
        const profiles = listProfiles();
        profileSelect.innerHTML = '';
        const auto = document.createElement('option');
        auto.value = '';
        auto.textContent = 'Perfil activo del chat';
        profileSelect.appendChild(auto);
        for (const profile of profiles) {
            const option = document.createElement('option');
            option.value = profile.id;
            option.textContent = profile.label;
            profileSelect.appendChild(option);
        }
        profileSelect.value = settings.llmProfileId || '';
        if (!settings.llmModel && modelInput) {
            const current = profiles.find(item => item.id === (settings.llmProfileId || activeProfileId()));
            modelInput.value = current?.model || '';
        }
    };

    // El modelo es un desplegable: sus opciones salen de Descubrir modelos. Antes
    // de descubrir solo se ofrece el modelo que ya trae el perfil.
    const renderProfileModels = (models, selected) => {
        if (!modelInput) return;
        const list = [...new Set(models.filter(Boolean))];
        modelInput.innerHTML = '';
        if (!list.length) {
            const placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.textContent = '— pulsa Descubrir modelos —';
            modelInput.appendChild(placeholder);
            modelInput.value = '';
            return;
        }
        for (const id of list) {
            const option = document.createElement('option');
            option.value = id;
            option.textContent = id;
            modelInput.appendChild(option);
        }
        const chosen = selected && list.includes(selected) ? selected : list[0];
        modelInput.value = chosen;
        settings.llmModel = chosen;
    };
    const profileModel = listProfiles().find(item => item.id === (settings.llmProfileId || activeProfileId()))?.model;
    renderProfileModels(
        settings.profileModels?.length ? parseModelsResponse(settings.profileModels) : (profileModel ? [profileModel] : []),
        settings.llmModel || profileModel || '',
    );

    const reasoningSelect = document.querySelector('#arc_compactor_reasoning');
    if (reasoningSelect) {
        reasoningSelect.value = settings.reasoning || 'none';
        reasoningSelect.addEventListener('change', function () {
            settings.reasoning = String(this.value || 'none');
            saveSettingsDebounced();
            log(settings.reasoning === 'none'
                ? 'Razonamiento del resumidor: apagado'
                : `Razonamiento del resumidor: ${settings.reasoning} (+${reasoningMargin()} tokens de salida)`);
        });
    }

    if (source) {
        source.value = settings.llmSource || 'profile';
        source.addEventListener('change', function () {
            settings.llmSource = this.value === 'endpoint' ? 'endpoint' : 'profile';
            saveSettingsDebounced();
            renderSources();
        });
    }
    renderSources();

    if (profileSelect) {
        renderProfiles();
        profileSelect.addEventListener('change', function () {
            settings.llmProfileId = String(this.value || '');
            const current = listProfiles().find(item => item.id === settings.llmProfileId);
            settings.llmModel = current?.model || '';
            settings.profileModels = [];
            renderProfileModels(settings.llmModel ? [settings.llmModel] : [], settings.llmModel);
            saveSettingsDebounced();
            log(settings.llmModel ? `Modelo: ${settings.llmModel} (pulsa Descubrir para ver todos)` : 'Elige perfil y pulsa Descubrir modelos');
        });
    }

    if (modelInput) {
        modelInput.addEventListener('change', function () {
            settings.llmModel = String(this.value || '').trim();
            saveSettingsDebounced();
            if (settings.llmModel) log(`Modelo: ${settings.llmModel}`);
        });

        document.querySelector('#arc_compactor_discover_profile')?.addEventListener('click', () => {
            runExclusive('Descubriendo modelos del perfil…', async () => {
                const models = await discoverProfileModels(settings.llmProfileId || activeProfileId());
                settings.profileModels = models;
                saveSettingsDebounced();
                renderProfileModels(models, settings.llmModel);
                log(`${models.length} modelo(s) en el perfil`, 'ok');
            });
        });
    }

    if (endpointUrl) {
        endpointUrl.value = settings.endpointUrl || '';
        endpointUrl.addEventListener('change', function () {
            settings.endpointUrl = String(this.value || '').trim();
            saveSettingsDebounced();
        });
    }
    if (endpointKey) {
        endpointKey.value = settings.endpointKey || '';
        endpointKey.addEventListener('change', function () {
            settings.endpointKey = String(this.value || '').trim();
            saveSettingsDebounced();
        });
    }
    if (endpointModel) {
        const fillModels = (models, selected) => {
            endpointModel.innerHTML = '';
            const placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.textContent = models.length ? '— elige modelo —' : '— pulsa Descubrir —';
            endpointModel.appendChild(placeholder);
            for (const id of models) {
                const option = document.createElement('option');
                option.value = id;
                option.textContent = id;
                endpointModel.appendChild(option);
            }
            endpointModel.value = selected || '';
        };
        fillModels(parseModelsResponse(settings.endpointModels || []), settings.endpointModel);
        endpointModel.addEventListener('change', function () {
            settings.endpointModel = String(this.value || '');
            saveSettingsDebounced();
        });

        document.querySelector('#arc_compactor_discover')?.addEventListener('click', () => {
            runExclusive('Descubriendo modelos…', async () => {
                const models = await discoverEndpointModels();
                settings.endpointModels = models;
                saveSettingsDebounced();
                fillModels(models, settings.endpointModel || models[0]);
                if (!settings.endpointModel) {
                    settings.endpointModel = models[0];
                    saveSettingsDebounced();
                }
                log(`${models.length} modelo(s) en el endpoint`, 'ok');
            });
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
        const isArc = editor.dataset.chapter === 'arc';
        const state = isArc
            ? compactorInstance().arcState(editor.dataset.arc, true)
            : compactorInstance().chapterState(editor.dataset.arc, Number(editor.dataset.chapter), '', true);
        if (!state) return;
        state.summary = editor.value;
        if (isArc) state.anchor = extractAnchor(editor.value, 8000);
        state.updatedAt = Date.now();
        saveMetadataDebounced();
        refresh();
        log(isArc ? 'Resumen de arco guardado a mano' : 'Resumen guardado a mano', 'ok');
    });

    document.querySelector('#arc_compactor_show_inject')?.addEventListener('click', showInjection);

    document.querySelector('#arc_compactor_reextract')?.addEventListener('click', () => {
        const editor = document.getElementById('arc_compactor_editor');
        if (!editor?.dataset.arc) return;
        const arcTitle = editor.dataset.arc;
        const isArc = editor.dataset.chapter === 'arc';
        runExclusive('Rehaciendo resumen…', async () => {
            if (isArc) {
                await compactorInstance().compactArc(arcTitle);
                refresh();
                refreshInjection();
                showArcSummary(arcTitle);
                return;
            }
            const chapterNumber = Number(editor.dataset.chapter);
            await compactorInstance().compactChapter(arcTitle, chapterNumber);
            refresh();
            showSummary(arcTitle, chapterNumber);
        });
    });

    // La flecha del drawer: ST alterna fa-circle-chevron-down/up; si la fuente de
    // iconos no pinta, el giro propio garantiza que se vea el estado.
    document.querySelectorAll('#arc_compactor_panel .inline-drawer-toggle').forEach(header => {
        header.addEventListener('click', () => {
            const icon = header.querySelector('.inline-drawer-icon');
            if (icon) icon.classList.toggle('arc_up');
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
    const markup = await response.text();
    host.insertAdjacentHTML('beforeend', markup);
    // El toggle de ST busca la flecha dentro de >.inline-drawer-header; el
    // encabezado de settings.html ya la trae, pero nos aseguramos de que exista.
    document.querySelectorAll('#arc_compactor_panel > .inline-drawer-toggle').forEach(header => {
        if (!header.querySelector('.inline-drawer-icon')) {
            const icon = document.createElement('div');
            icon.className = 'inline-drawer-icon';
            header.appendChild(icon);
        }
        const drawerIcon = header.querySelector('.inline-drawer-icon');
        const drawerContent = header.parentElement?.querySelector('.inline-drawer-content');
        if (drawerIcon && drawerContent && drawerContent.style.display !== 'none') {
            drawerIcon.classList.add('arc_up');
        }
    });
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
