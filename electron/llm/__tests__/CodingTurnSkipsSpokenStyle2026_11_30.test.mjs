// Screenshot / DSA coding turns must keep the coding contract on every path:
// the spoken interview style ("talk like a real person, not a list", 2-3
// sentences) and the Live Brain writer prompt both turned them into prose
// with no code.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8');

test('V3 bridge drops spoken interview style on coding turns', () => {
    const bridge = read('../../context-intelligence/orchestration/engine-bridge.ts');
    assert.match(bridge, /spokenInterview: input\.surface === 'what-to-answer' && !codingTurn,/);
    assert.match(bridge, /personaBase\?\.\(\{ codingTask: codingTurn \}\)/);
});

test('engine passes screenshot-promoted coding turns to the bridge as coding', () => {
    const engine = read('../../IntelligenceEngine.ts');
    assert.match(engine, /codingTask: isCodingAnswerType\(answerPlan\.answerType\) \|\| \(\(\) => \{[\s\S]{0,1200}isPromotedScreenCodingTurn\(\{ alreadyCoding: false, question: answerPlan\.question, hasImages: \(imagePaths\?\.length \?\? 0\) > 0/);
});

test('legacy and Live Brain writer paths keep the coding prompt on coding turns', () => {
    const wta = read('../WhatToAnswerLLM.ts');
    assert.match(wta, /requestSnapshot\?\.spokenInterview && !requestSnapshot\.liveBrainWriter && !codingSignals\.codingTask/);
    assert.match(wta, /if \(requestSnapshot\?\.liveBrainWriter && !codingSignals\.codingTask\) \{/);
});
