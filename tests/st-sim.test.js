/**
 * Simulación del comportamiento de SillyTavern que usa la extensión.
 *
 * No hay navegador: se replican las reglas reales del código de ST que hemos
 * verificado leyéndolo:
 *   - `setExtensionPrompt(name, value, IN_PROMPT, 0, false, SYSTEM)` añade un
 *     mensaje de sistema ANTES del historial (openai.js:1440-1452).
 *   - `setExtensionPrompt(..., IN_CHAT, depth, ...)` inserta dentro del historial
 *     a `depth` mensajes del final (openai.js:820-860).
 *   - Lo inyectado NO entra en `chat`, así que el retain de Hindsight no lo ve.
 *   - `registerFunctionTool` expone herramientas al modelo, con `shouldRegister`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompactor, emptyStore } from '../compactor.js';
import { buildInjection, HEADER_RULES, extractAnchor } from '../core.js';

const IN_PROMPT = 'IN_PROMPT';
const IN_CHAT = 'IN_CHAT';
const NONE = 'NONE';

function makeHost(chat) {
    const store = { settings: { outputTokens: 800, contextTokens: 6000 }, metadata: emptyStore() };
    const prompts = new Map();
    const tools = new Map();
    const llmCalls = [];

    const host = {
        chat,
        store,
        prompts,
        tools,
        llmCalls,
        setExtensionPrompt(name, value, position = NONE, depth = 0, scan = false, role = 'system') {
            prompts.set(name, { name, value: String(value || ''), position, depth, scan, role });
        },
        registerFunctionTool(tool) {
            tools.set(tool.name, tool);
        },
        /** Ensambla el prompt como lo hace ST: sistema (IN_PROMPT) + historial (+ IN_CHAT por profundidad). */
        buildPrompt() {
            const system = [];
            for (const prompt of prompts.values()) {
                if (prompt.position === IN_PROMPT && prompt.value) system.push(prompt.value);
            }
            const history = chat
                .filter(message => !message.is_system)
                .map(message => ({ role: message.is_user ? 'user' : 'assistant', content: message.mes }));
            const inChat = [...prompts.values()].filter(p => p.position === IN_CHAT && p.value);
            for (const prompt of inChat) {
                const index = Math.max(0, history.length - (prompt.depth || 0));
                history.splice(index, 0, { role: prompt.role || 'system', content: prompt.value, injected: true });
            }
            return [
                ...system.map(content => ({ role: 'system', content })),
                ...history,
            ];
        },
        /** Falso LLM: registra los mensajes y devuelve un resumen reconocible. */
        async llm(messages) {
            const userContent = messages[1]?.content || '';
            llmCalls.push({ system: messages[0].content, user: userContent });
            if (messages[0].content.includes('ESTRUCTURA OBLIGATORIA')) {
                return '## 9. Anclaje final compacto\nAnclaje sintetizado del arco.';
            }
            if (messages[0].content.includes('parciales')) {
                return `RESUMEN UNIFICADO (${llmCalls.length} llamadas)`;
            }
            return `RESUMEN PARCIAL de ${userContent.slice(0, 40)}`;
        },
    };

    host.compactor = createCompactor({
        getChat: () => host.chat,
        getStore: () => host.store.metadata,
        saveStore: () => { host.store.saves = (host.store.saves || 0) + 1; },
        llm: host.llm,
        countTokens: async text => Math.max(1, Math.ceil(String(text || '').length / 4)),
        getBudget: async () => 1200,
    });

    return host;
}

const m = (mes, extra = {}) => ({ mes, is_user: false, is_system: false, name: 'Narrador', ...extra });

function storyChat() {
    return [
        m('[Arco: El Eco | Cap. 1: Llegada]'),
        m('Mateo llega al apartamento y discute con Kirara por la llave.'),
        m('[Arco: El Eco | Cap. 2: Ruptura]'),
        m('La discusión escala; él rompe el vaso y ella se marcha.'),
        m('[Arco: El Eco | Cap. 2: Ruptura]'),
        m('Ella vuelve de madrugada y no hablan del tema.'),
        m('[Arco: Velo de Ceniza | Cap. 1: Reencuentro]'),
        m('Días después, el reencuentro abre el arco siguiente.'),
    ];
}

test('ST sim: el índice sale de las cabeceras del chat real', () => {
    const host = makeHost(storyChat());
    const index = host.compactor.refresh();
    assert.equal(index.arcs.length, 2);
    assert.equal(index.arcs[0].chapters.length, 2);
    assert.equal(index.arcs[0].chapters[1].count, 4, 'el segundo mensaje de cabecera del mismo capítulo cuenta dentro');
    assert.equal(index.arcs[1].chapters[0].count, 2);
});

test('ST sim: compactar capítulo guarda resumen en metadata y no toca el chat', () => {
    const host = makeHost(storyChat());
    host.compactor.refresh();
    const before = JSON.stringify(host.chat);
    return host.compactor.compactChapter('El Eco', 1).then(async () => {
        const state = host.compactor.chapterState('El Eco', 1);
        assert.ok(state.summary.startsWith('RESUMEN PARCIAL'));
        assert.equal(host.store.saves, 1);
        assert.equal(JSON.stringify(host.chat), before, 'el chat no se muta para resumir');
    });
});

test('ST sim: capítulo que no cabe se parte y se une en una segunda pasada', async () => {
    const chat = [m('[Arco: Largo | Cap. 1: Todo]')];
    for (let index = 0; index < 60; index += 1) {
        chat.push(m(`Escena ${index}: ` + 'palabra '.repeat(120)));
    }
    const host = makeHost(chat);
    host.compactor.refresh();
    await host.compactor.compactChapter('Largo', 1);
    const mergeCalled = host.llmCalls.some(call => call.system.includes('parciales'));
    assert.ok(host.llmCalls.length > 2, 'hubo más de una pasada');
    assert.ok(mergeCalled, 'la pasada de unión se ejecutó');
    const state = host.compactor.chapterState('Largo', 1);
    assert.ok(state.summary.includes('RESUMEN UNIFICADO'));
});

test('ST sim: arco usa los resúmenes de capítulo y genera anclaje', async () => {
    const host = makeHost(storyChat());
    host.compactor.refresh();
    await host.compactor.compactChapter('El Eco', 1);
    await host.compactor.compactChapter('El Eco', 2);
    await host.compactor.compactArc('El Eco');
    const state = host.compactor.arcState('El Eco');
    assert.ok(state.summary.includes('Anclaje final'));
    assert.ok(state.anchor.startsWith('## 9. Anclaje final'));
});

test('ST sim: la inyección va en IN_PROMPT (sistema) y no al final del historial', () => {
    const host = makeHost(storyChat());
    host.compactor.refresh();
    host.compactor.arcState('El Eco', true).anchor = 'Anclaje del arco uno';
    host.setExtensionPrompt('arc_compactor_header', HEADER_RULES, IN_PROMPT, 0, false, 'system');
    const previous = host.compactor.previousAnchor();
    assert.equal(previous.arcTitle, 'El Eco');
    host.setExtensionPrompt('arc_compactor_anchor', buildInjection(previous), IN_PROMPT, 0, false, 'system');

    const prompt = host.buildPrompt();
    const anchorIndex = prompt.findIndex(message => message.content.includes('Anclaje del arco uno'));
    const firstHistory = prompt.findIndex(message => message.role !== 'system');
    assert.ok(anchorIndex >= 0, 'el anclaje está en el prompt');
    assert.ok(anchorIndex < firstHistory, 'va antes del historial, no pegado al final');
    assert.ok(prompt[anchorIndex].content.includes('Arco cerrado: El Eco'));
});

test('ST sim: lo inyectado no existe en el chat (el retain no lo reindexa)', () => {
    const host = makeHost(storyChat());
    host.compactor.refresh();
    host.compactor.arcState('El Eco', true).anchor = 'Anclaje invisible al retain';
    host.setExtensionPrompt('arc_compactor_anchor', buildInjection({ arcTitle: 'El Eco', anchor: 'Anclaje invisible al retain' }), IN_PROMPT, 0, false, 'system');
    const inChat = host.chat.some(message => String(message.mes).includes('Anclaje invisible al retain'));
    assert.equal(inChat, false);
    assert.equal(host.buildPrompt().some(msg => msg.content.includes('Anclaje invisible al retain')), true);
});

test('ST sim: IN_CHAT con profundidad sí entra en el historial (comportamiento de ST que evitamos)', () => {
    const host = makeHost(storyChat());
    host.setExtensionPrompt('x', 'INYECTADO', IN_CHAT, 1);
    const prompt = host.buildPrompt();
    const injected = prompt.findIndex(message => message.content === 'INYECTADO');
    assert.ok(injected > 0);
    assert.equal(prompt[injected].injected, true);
    assert.ok(injected >= prompt.length - 2, 'queda pegado al final: por eso usamos IN_PROMPT');
});

test('ST sim: herramienta de cierre pide confirmación y no compacta sin permiso', async () => {
    const host = makeHost(storyChat());
    host.compactor.refresh();
    let compaction = 0;
    host.compactor.compactChapter = async () => { compaction += 1; return 'x'; };

    const requestClose = (auto) => async (kind, arcTitle, chapterNumber) => {
        if (!auto) return 'pendiente de confirmación';
        if (kind === 'arc') await host.compactor.compactArc(arcTitle);
        else await host.compactor.compactChapter(arcTitle, chapterNumber);
        return 'hecho';
    };

    assert.equal(await requestClose(false)('chapter', 'El Eco', 2), 'pendiente de confirmación');
    assert.equal(compaction, 0);
    assert.equal(await requestClose(true)('chapter', 'El Eco', 2), 'hecho');
    assert.equal(compaction, 1);
});

test('ST sim: un arco solo no inyecta nada; con dos, se inyecta el anterior', async () => {
    const single = makeHost([m('[Arco: Único | Cap. 1: A]'), m('texto')]);
    single.compactor.refresh();
    single.compactor.arcState('Único', true).anchor = 'anclaje único';
    assert.equal(single.compactor.previousAnchor(), null, 'el arco en curso no se inyecta como anterior');

    const double = makeHost(storyChat());
    double.compactor.refresh();
    double.compactor.arcState('El Eco', true).anchor = 'anclaje eco';
    const previous = double.compactor.previousAnchor();
    assert.equal(previous.arcTitle, 'El Eco');
    assert.equal(previous.summary, 'anclaje eco');
});

test('ST sim: extractAnchor acepta el resumen simulado del LLM', () => {
    const anchor = extractAnchor('## 4. Estado\nbla\n\n## 9. Anclaje final compacto para el siguiente arco\nAnclaje sintetizado del arco.');
    assert.ok(anchor.startsWith('## 9.'));
    assert.ok(anchor.includes('Anclaje sintetizado'));
});

test('ST sim: historia ya iniciada sin cabeceras se puede adoptar y compactar', async () => {
    const chat = [m('Arranque antiguo de la historia, sin cabecera.'), m('Sigue la escena antigua.')];
    const host = makeHost(chat);
    const index = host.compactor.refresh();
    assert.equal(index.arcs.length, 0);
    assert.equal(index.orphans.length, 1);
    assert.equal(index.orphans[0].count, 2);

    await host.compactor.compactRange({
        arcTitle: 'Prólogo', chapterNumber: 0, chapterName: 'Prólogo (adoptado)',
        start: 0, end: 1, sourceCount: 2,
    });
    const state = host.compactor.chapterState('Prólogo', 0);
    assert.ok(state.summary.startsWith('RESUMEN PARCIAL'));
    assert.equal(host.store.saves, 1);
});

test('ST sim: un resumen queda obsoleto si su material cambia', async () => {
    const host = makeHost(storyChat());
    host.compactor.refresh();
    await host.compactor.compactChapter('El Eco', 1);
    assert.equal(host.compactor.isStale('El Eco', 1), false);
    host.chat[1].mes += ' (editado después de resumir)';
    host.compactor.refresh();
    assert.equal(host.compactor.isStale('El Eco', 1), true);
});

test('ST sim: el anclaje inyectado es solo del arco inmediatamente anterior', () => {
    const chat = [
        m('[Arco: Uno | Cap. 1: A]'), m('texto uno'),
        m('[Arco: Dos | Cap. 1: B]'), m('texto dos'),
        m('[Arco: Tres | Cap. 1: C]'), m('texto tres'),
    ];
    const host = makeHost(chat);
    host.compactor.refresh();
    host.compactor.arcState('Uno', true).anchor = 'anclaje del uno';
    assert.equal(host.compactor.previousAnchor(), null, 'no se salta el arco intermedio sin resumen');

    host.compactor.arcState('Dos', true).anchor = 'anclaje del dos';
    assert.equal(host.compactor.previousAnchor().arcTitle, 'Dos');
});

test('ST sim: el arco inmediato va completo y los antiguos solo su anclaje', () => {
    const chat = [
        m('[Arco: Uno | Cap. 1: A]'), m('texto uno'),
        m('[Arco: Dos | Cap. 1: B]'), m('texto dos'),
        m('[Arco: Tres | Cap. 1: C]'), m('texto tres'),
        m('[Arco: Cuatro | Cap. 1: D]'), m('texto cuatro'),
    ];
    const host = makeHost(chat);
    host.compactor.refresh();
    for (const [title, body] of [['Uno', 'uno'], ['Dos', 'dos'], ['Tres', 'tres']]) {
        host.compactor.arcState(title, true).summary = `RESUMEN COMPLETO ${body.toUpperCase()}`;
        host.compactor.arcState(title).anchor = `ANCLAJE ${body.toUpperCase()}`;
    }

    const memory = host.compactor.previousAnchor();
    assert.equal(memory.arcTitle, 'Tres');
    assert.equal(memory.summary, 'RESUMEN COMPLETO TRES');
    assert.deepEqual(memory.earlier.map(item => item.title), ['Dos', 'Uno']);
    assert.deepEqual(memory.earlier.map(item => item.anchor), ['ANCLAJE DOS', 'ANCLAJE UNO']);

    const text = buildInjection(memory);
    assert.ok(text.includes('RESUMEN COMPLETO TRES'));
    assert.ok(!text.includes('RESUMEN COMPLETO DOS'), 'el arco antiguo no va completo');
    assert.ok(text.indexOf('ANCLAJE DOS') < text.indexOf('ANCLAJE UNO'), 'del más reciente al más viejo');
});

test('ST sim: si el último arco ya se cerró, su resumen entra completo', () => {
    const host = makeHost(storyChat());
    host.compactor.refresh();
    host.compactor.arcState('El Eco', true).summary = 'COMPLETO ECO';
    host.compactor.arcState('El Eco').anchor = 'ANCLAJE ECO';
    host.compactor.arcState('Velo de Ceniza', true).summary = 'COMPLETO VELO';
    host.compactor.arcState('Velo de Ceniza').anchor = 'ANCLAJE VELO';

    const memory = host.compactor.previousAnchor();
    assert.equal(memory.arcTitle, 'Velo de Ceniza');
    assert.equal(memory.summary, 'COMPLETO VELO');
    assert.deepEqual(memory.earlier.map(item => item.title), ['El Eco']);
});

test('ST sim: compactRange no exige que el rango esté en el índice', async () => {
    const host = makeHost([m('mensaje suelto uno'), m('mensaje suelto dos')]);
    host.compactor.refresh();
    const summary = await host.compactor.compactRange({
        arcTitle: 'Suelto', chapterNumber: 0, chapterName: 'x', start: 0, end: 1,
    });
    assert.ok(summary.includes('RESUMEN PARCIAL'));
    assert.equal(host.compactor.chapterState('Suelto', 0).sourceMessages, 0);
});

test('Índice manual: ignorar capítulo, ignorar arco y mover capítulo', () => {
    const host = makeHost([
        m('[Arco: Uno | Cap. 1: A]'),
        m('escena uno'),
        m('[Arco: Uno | Cap. 2: B]'),
        m('escena dos'),
        m('[Arco: Dos | Cap. 3: C]'),
        m('escena tres'),
    ]);
    host.compactor.refresh();
    assert.equal(host.compactor.index.arcs.length, 2);

    host.compactor.ignoreChapter('Uno', 1);
    assert.deepEqual(host.compactor.index.arcs[0].chapters.map(c => c.number), [2]);
    assert.equal(host.compactor.index.arcs[0].chapterCount, 1);

    host.compactor.moveChapter('Dos', 3, 'Uno');
    const uno = host.compactor.index.arcs.find(a => a.title === 'Uno');
    assert.deepEqual(uno.chapters.map(c => c.number), [2, 3]);
    assert.equal(host.compactor.index.arcs.length, 1, 'el arco vacío desaparece');

    host.compactor.ignoreArc('Uno');
    assert.equal(host.compactor.index.arcs.length, 0);

    host.compactor.restoreIndex();
    assert.equal(host.compactor.index.arcs.length, 2, 'deshacer devuelve el índice original');
});

test('Cobertura: cuadra, cuenta huérfanos e ignorados', () => {
    const host = makeHost([
        m('sin cabecera'),                    // huérfano
        m('[Arco: Uno | Cap. 1: A]'),
        m('escena'),
        m('[Arco: Uno | Cap. 2: B]'),
        m('escena dos'),
        m('sistema', { is_system: true }),    // no cuenta
    ]);
    host.compactor.refresh();
    let cov = host.compactor.index.coverage;
    assert.deepEqual(cov, { total: 5, chapters: 4, orphans: 1, ignored: 0 });

    host.compactor.ignoreChapter('Uno', 2);
    cov = host.compactor.index.coverage;
    assert.deepEqual(cov, { total: 5, chapters: 2, orphans: 1, ignored: 2 });

    host.compactor.restoreIndex();
    assert.equal(host.compactor.index.coverage.ignored, 0);
});

test('Arco: el resumen del arco anterior entra en el prompt del siguiente', () => {
    const host = makeHost([
        m('[Arco: Uno | Cap. 1: A]'),
        m('escena uno'),
        m('[Arco: Dos | Cap. 2: B]'),
        m('escena dos'),
    ]);
    host.compactor.refresh();
    host.compactor.arcState('Uno', true).summary = 'RESUMEN COMPLETO DEL ARCO UNO';

    const arcoDos = host.compactor.index.arcs.find(a => a.title === 'Dos');
    host.compactor.arcState('Dos', true).chapters[String(arcoDos.chapters[0].number)] = {
        number: arcoDos.chapters[0].number, name: 'B', summary: 'RESUMEN CAP 2', updatedAt: 0,
    };

    return host.compactor.compactArc('Dos').then(() => {
        const llamada = host.llmCalls.find(c => c.system.includes('ESTRUCTURA OBLIGATORIA'));
        assert.ok(llamada, 'se llamó al LLM para el arco');
        assert.match(llamada.user, /ARCO ANTERIOR: Uno/);
        assert.match(llamada.user, /RESUMEN COMPLETO DEL ARCO UNO/);
        assert.match(llamada.user, /NO los resumas/);
        assert.match(llamada.user, /RESUMEN CAP 2/);
    });
});

test('Arco: sin arcos anteriores no se añade bloque de contexto', () => {
    const host = makeHost([m('[Arco: Uno | Cap. 1: A]'), m('escena')]);
    host.compactor.refresh();
    host.compactor.arcState('Uno', true).chapters['1'] = {
        number: 1, name: 'A', summary: 'RESUMEN CAP 1', updatedAt: 0,
    };
    return host.compactor.compactArc('Uno').then(() => {
        const llamada = host.llmCalls.find(c => c.system.includes('ESTRUCTURA OBLIGATORIA'));
        assert.ok(!/ARCO ANTERIOR/.test(llamada.user));
    });
});
