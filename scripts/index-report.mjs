#!/usr/bin/env node
// Informe del índice de un chat .jsonl: arcos, capítulos, huecos y solapes.
// Uso: node scripts/index-report.mjs "<chat.jsonl>"
import fs from 'node:fs';
import { buildIndex } from '../core.js';

const file = process.argv[2];
if (!file) {
    console.error('uso: node scripts/index-report.mjs "<chat.jsonl>"');
    process.exit(2);
}
const lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim());
const messages = lines.slice(1).map(l => JSON.parse(l));
const index = buildIndex(messages);

let total = 0;
for (const arc of index.arcs) {
    console.log(`ARCO "${arc.title}" [${arc.start}..${arc.end}] capítulos=${arc.chapterCount} mensajes=${arc.messageCount}`);
    let previousEnd = arc.start - 1;
    for (const chapter of arc.chapters) {
        const overlap = chapter.start <= previousEnd ? ' SOLAPE' : '';
        console.log(`   cap ${chapter.number ?? '?'} "${chapter.name}" [${chapter.start}..${chapter.end}] n=${chapter.count}${overlap}`);
        previousEnd = chapter.end;
        total += chapter.count;
    }
}
const orphans = index.orphans.reduce((sum, orphan) => sum + orphan.count, 0);
total += orphans;
const coverage = index.coverage;
console.log(`\nmensajes contados: ${total} | huérfanos: ${orphans} | no-sistema: ${coverage.total}`);
console.log(coverage.chapters + coverage.orphans === coverage.total
    ? `cobertura OK: ${coverage.chapters} en capítulos + ${coverage.orphans} sin cabecera = ${coverage.total}`
    : `DESCUADRE: ${coverage.chapters + coverage.orphans} de ${coverage.total}`);
console.log(`avisos: ${index.warnings.length}`);
for (const warning of index.warnings) console.log('  -', warning);

const overlap = index.arcs.some(arc => arc.chapters.some((c, i) => i > 0 && c.start <= arc.chapters[i - 1].end));
console.log(overlap ? '\nFALLO: hay rangos solapados' : '\nOK: rangos contiguos, sin solapes');
process.exit(overlap ? 1 : 0);
