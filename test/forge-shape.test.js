/**
 * Forge: the shape of what it produces.
 *
 * The prompts have asked for diagrams for a long time, in the words "expected,
 * not optional". A real generated artifact then measured 3810 words across 73
 * paragraphs with zero diagrams, zero decision cards and zero folds. Asking
 * harder was not the fix; counting was. These tests hold the counting honest,
 * and hold the two prompt blocks that produce the material in place.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { measureShape, validateShape, validateSystem, rateLimited, mapLinkTargets, cardIds, cleanCards, spliceCards, cardsPrompt } from '../lib/generate.js';
import { stylesheet, SHAPES, injectPopups, addFocusMaps } from '../lib/artifact-parts.js';
import {
  HOUSE_STYLE, DECISIONS, PREFLIGHT, VOCABULARY,
  authoringPrompt, designPrompt, codePrompt, systemPrompt,
} from '../lib/house-style.js';

const PROSE = (n, words = 60) =>
  Array.from({ length: n }, () => `<p class="body">${'word '.repeat(words).trim()}</p>`).join('');

/* ---- measurement --------------------------------------------------- */

test('measureShape counts the things whose absence makes a wall of text', () => {
  const html = PROSE(4)
    + '<figure class="dia"><div class="diawrap"><svg></svg></div></figure>'
    + '<div class="decide"><h3 class="dq">Why X?</h3></div>'
    + '<details class="guess"><summary>Q</summary><div class="gbody"><p>a</p></div></details>'
    + '<details class="fold"><summary>more</summary></details>'
    + '<table><tr><td>1</td></tr></table>'
    + '<figure class="snip"><pre><code>x</code></pre></figure>';
  const s = measureShape(html);

  assert.equal(s.diagrams, 1);
  assert.equal(s.decisions, 1);
  assert.equal(s.reveals, 1);
  assert.equal(s.folds, 1);
  assert.equal(s.tables, 1);
  assert.equal(s.snippets, 1);
  // Four: the one-word <p> inside the reveal is below the three-word floor,
  // which keeps labels and captions out of the prose count.
  assert.equal(s.paragraphs, 4);
  assert.ok(s.minutes >= 1);
});

test('the longest prose run stops at anything that interrupts reading', () => {
  assert.equal(measureShape(PROSE(7)).longestProseRun, 7);
  assert.equal(measureShape(PROSE(3) + '<h3>break</h3>' + PROSE(2)).longestProseRun, 3);
  assert.equal(
    measureShape(PROSE(2) + '<figure class="dia"><svg></svg></figure>' + PROSE(9)).longestProseRun, 9);
});

/* ---- the gate ------------------------------------------------------ */

test('a long document with no diagram and no decision is refused', () => {
  const s = measureShape(PROSE(40));
  assert.ok(s.words >= 1500);
  const v = validateShape(s);
  assert.equal(v.ok, false);
  assert.match(v.reason, /without a single diagram/);
});

test('one diagram is enough to pass, and so is one decision card', () => {
  const wall = PROSE(40);
  assert.equal(validateShape(measureShape(wall + '<figure class="dia"><svg></svg></figure>')).ok, true);
  assert.equal(validateShape(measureShape(wall + '<div class="decide"></div>')).ok, true);
});

test('a thin repository still gets its short honest stub', () => {
  // The prompts ask for a few hundred words when there is little to say, and a
  // stub needs no diagram. Gating it would push the model into padding, which
  // is the failure this whole area is trying to avoid.
  const stub = measureShape(PROSE(4));
  assert.ok(stub.words < 1500);
  assert.equal(validateShape(stub).ok, true);
});

test('headings alone do not rescue a wall of text', () => {
  // The first version of this gate also required a long unbroken run of
  // paragraphs, and the very document that prompted the work slipped through
  // it: its runs are only five long because headings break them up.
  const withHeadings = Array.from({ length: 14 },
    () => '<h3>a heading</h3>' + PROSE(5)).join('');
  const s = measureShape(withHeadings);
  assert.ok(s.longestProseRun <= 5, 'headings do break the run');
  assert.equal(validateShape(s).ok, false, 'A WALL OF TEXT WITH HEADINGS IS STILL A WALL OF TEXT');
});

/* ---- the prompts carry the material -------------------------------- */

const KINDS = [['onboarding', authoringPrompt], ['design', designPrompt], ['code', codePrompt], ['system', systemPrompt]];

test('every document kind shares the decisions, vocabulary and preflight blocks', () => {
  // The vocabulary discipline used to live inline in the onboarding prompt and
  // nowhere else, which left the design and code documents free to assume the
  // reader already knew every term. The reader asking for a design document is
  // exactly the reader who does not.
  for (const [kind, build] of KINDS) {
    const p = build({ brief: { markdown: '# demo' }, project: { name: 'demo', path: '/tmp/demo' } });
    assert.ok(p.includes('DECISIONS AND TRADE-OFFS'), `${kind} lost the decisions block`);
    assert.ok(p.includes('DOES NOT ALREADY KNOW THE VOCABULARY'), `${kind} lost the vocabulary block`);
    assert.ok(p.includes('BEFORE YOU EMIT: COUNT'), `${kind} lost the preflight check`);
    assert.ok(!/\$\{[A-Z]/.test(p), `${kind} has an unresolved template placeholder`);
  }
});

test('the decisions block keeps motive and trade-off apart', () => {
  // This distinction is the whole mechanism. A motive needs evidence; a claim
  // about what two technologies are does not, and conflating them is what was
  // suppressing the comparisons the reader wanted.
  assert.match(DECISIONS, /A MOTIVE is a claim about what a person was thinking/);
  assert.match(DECISIONS, /A TRADE-OFF is a claim about what the technologies are/);
  assert.match(DECISIONS, /required/);
});

test('the design prompt permits analysis, not just evidence', () => {
  // Without this the "never invent a reason" rule reads as "never compare
  // anything", and the document goes back to being an inventory.
  const p = designPrompt({ brief: { markdown: '#x' }, project: { name: 'd', path: '/tmp/d' } });
  assert.ok(p.includes('4. **Analysis**'), 'THE ANALYSIS CATEGORY IS GONE: TRADE-OFFS WILL VANISH WITH IT');
  assert.match(p, /rule about MOTIVES/);
});

test('the vocabulary block still glosses terms and bans the dismissive words', () => {
  assert.match(VOCABULARY, /Assume intelligence; do not assume vocabulary/);
  assert.match(VOCABULARY, /Never write "simply"/);
});

test('the preflight check asks for counts, not for care', () => {
  assert.match(PREFLIGHT, /How many/);
  assert.match(PREFLIGHT, /at least two/);
});

/* ---- the classes the prompts name actually exist -------------------- */

test('every component the house style teaches is defined in the stylesheet', () => {
  const css = stylesheet();
  for (const cls of ['.decide', '.dalts', '.drow', 'table.vs', 'details.guess', '.gbody',
                     'figure.dia', 'figure.snip', 'details.fold', 'ul.terms']) {
    assert.ok(css.includes(cls), `the prompt names ${cls} but the stylesheet does not define it`);
    assert.ok(HOUSE_STYLE.includes(cls.replace(/^\./, '')), `${cls} is not taught in the house style`);
  }
});

test('the stylesheet stays a valid template literal', () => {
  // Both new components were first written with backticks in their CSS
  // comments, which silently ended the template literal they live inside.
  const css = stylesheet();
  assert.ok(!css.includes('`'), 'a backtick in the stylesheet ends the template literal it lives in');
  assert.ok(!css.includes('${'), 'an unescaped interpolation in the stylesheet');
  assert.ok(css.length > 15000);
});

test('the reveal and the decision card survive print and dark mode', () => {
  const css = stylesheet();
  // A <details> that stays shut on paper hides content from anyone printing it.
  assert.match(css, /details\.guess \.gbody\{display:block!important\}/);
  // No component rule may carry a literal colour: it would be invisible on one
  // of the two grounds. The :root blocks and @media print are the exceptions,
  // because those ARE the palettes, paper included.
  const components = css.slice(css.indexOf('*{box-sizing'), css.indexOf('@media print'));
  const literals = components.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  assert.deepEqual(literals, [], 'a hard-coded colour in a component rule is invisible in one theme');
});

/* ---- the system design document ------------------------------------ */

const node = (shape, slug, label, sub = 'server.js') =>
  `<a href="#c-${slug}"><g data-shape="${shape}" transform="translate(0 0)"><rect class="dbox"/>`
  + `<text class="dlabel" x="14" y="28">${label}</text><text class="dsub" x="14" y="46">${sub}</text></g></a>`;
const WHY = '<ol class="why"><li><b>Needs.</b></li><li><b>Options.</b></li><li><b>Wins.</b></li><li><b>Flips.</b></li></ol>';
const PLAIN = '<dl class="facts"><dt>In plain words</dt><dd>Like a note on the fridge.</dd></dl>';
const card = (slug) => `<section class="comp" id="c-${slug}"><h3>${slug}</h3>${PLAIN}${WHY}</section>`;
const edge = (slug, label) => `<a href="#l-${slug}"><line class="dhit" x1="0" y1="0" x2="9" y2="0"/>`
  + `<line class="dline" x1="0" y1="0" x2="9" y2="0"/><text class="dedge">${label}</text></a>`;
const conn = (slug) => `<section class="conn" id="l-${slug}"><h3>${slug}</h3>${PLAIN}${WHY}</section>`;
const MAP_FIG = '<figure class="dia" data-system="map" id="system-map"><div class="diawrap"><svg>'
  + node('service', 'router', 'Request router') + node('memory', 'cache', 'Short-term cache', 'getScan(), 30 s')
  + node('store', 'disk', 'Durable store', '~/.app/')
  + edge('ui-router', 'HTTP: JSON') + edge('router-cache', 'call') + edge('cache-disk', 'read on miss')
  + '<g data-legend><g data-kind="service" transform="translate(0 0) scale(.25)"><rect class="dbox"/></g></g>'
  + '</svg></div></figure>' + card('router') + card('cache') + card('disk')
  + conn('ui-router') + conn('router-cache') + conn('cache-disk');
const TRACE_FIG = '<figure class="dia" data-system="trace"><div class="diawrap"><svg></svg></div></figure>';
const ALT_FIG = '<figure class="dia" data-system="alternative"><div class="diawrap"><svg></svg></div></figure>';
const CARD = '<div class="decide"><h3 class="dq">Why X?</h3></div>';

test('measureShape counts the system map, the trace and the alternatives', () => {
  const s = measureShape(MAP_FIG + TRACE_FIG + ALT_FIG + ALT_FIG + '<div class="tw"><table class="vs"></table></div>');
  assert.equal(s.systemMaps, 1);
  assert.equal(s.traces, 1);
  assert.equal(s.alternatives, 2);
  assert.equal(s.comparisons, 1);
  assert.equal(s.diagrams, 4, 'the named figures are still diagrams');
});

test('a system design document without its map is not one', () => {
  // The map is what every later section refers back to. Short or long, a page
  // without one is a different document.
  const short = measureShape(PROSE(3));
  const v = validateSystem(short);
  assert.equal(v.ok, false);
  assert.match(v.problems[0], /no system map/);
  assert.equal(validateSystem(measureShape(MAP_FIG + PROSE(3))).ok, true, 'a short page needs only the map');
  assert.ok(validateSystem(measureShape(MAP_FIG + MAP_FIG + PROSE(3))).problems.some((p) => /exactly one/.test(p)));
});

test('the system map draws kinds, not identical boxes, and says which is which', () => {
  const plain = '<figure class="dia" data-system="map"><svg><rect class="dbox"/></svg></figure>';
  assert.match(validateSystem(measureShape(plain)).problems[0], /draws every component the same way/);
  const noLegend = MAP_FIG.replace(/<g data-legend>[\s\S]*?<\/g><\/g>/, '');
  assert.match(validateSystem(measureShape(noLegend)).problems[0], /no legend/);
  const s = measureShape(MAP_FIG);
  assert.equal(s.mapShapeKinds, 3);
  assert.equal(s.mapComponents, 3, 'the legend copies carry no data-shape and are not components');
});

test('every component on the map can be clicked, and lands on a card', () => {
  const s = measureShape(MAP_FIG);
  assert.equal(s.mapLinked, 3);
  assert.equal(s.componentCards, 3);
  const dead = MAP_FIG.replace(card('cache'), '');
  const v = validateSystem(measureShape(dead));
  assert.ok(v.problems.some((p) => /1 of the 3 components .* cannot be clicked \(1 link to a card that does not exist\)/.test(p)));
  const unlinked = MAP_FIG.replace('<a href="#c-router">', '').replace('</g></a>', '</g>');
  assert.ok(validateSystem(measureShape(unlinked)).problems.some((p) => /cannot be clicked/.test(p)));
});

test('map labels name roles, not files', () => {
  // The reader is learning the general building blocks; a map labelled with
  // file names teaches nothing they can carry to another system.
  const named = MAP_FIG.replace('>Request router<', '>server.js<').replace('>Short-term cache<', '>getScan()<');
  const v = validateSystem(measureShape(named));
  assert.ok(v.problems.some((p) => /are file or function names/.test(p)));
  assert.equal(measureShape(MAP_FIG).mapFileLabels, 0, 'file names in the sub-label are expected, not counted');
});

test('a long system design document must trace a request and weigh choices', () => {
  const long = PROSE(30);   // 1800 words
  const bare = validateSystem(measureShape(MAP_FIG + long));
  assert.equal(bare.ok, false);
  assert.ok(bare.problems.some((p) => /end to end/.test(p)), 'no trace was not caught');
  assert.ok(bare.problems.some((p) => /fewer than two/.test(p)), 'no weighed choices was not caught');
  const FOCUS = '<section id="primer" data-system-primer><h2>Before you start</h2></section>'
    + '<section data-map-focus="c-cache"><h2>Caching</h2></section><section data-map-focus="l-ui-router"><h2>HTTP</h2></section>';
  assert.equal(validateSystem(measureShape(MAP_FIG + TRACE_FIG + CARD + CARD + FOCUS + long)).ok, true);
  // The hypothetical alternative is asked for, never gated: a system whose
  // choices were all forced has no honest alternative to draw.
  assert.equal(validateSystem(measureShape(MAP_FIG + TRACE_FIG + CARD + '<table class="vs"></table>' + FOCUS + long)).ok, true);
});

test('the system prompt keeps its accuracy rules and its required diagrams', () => {
  const p = systemPrompt({ brief: { markdown: '#x' }, project: { name: 's', path: '/tmp/s' } });
  for (const marker of ['data-system="map"', 'data-system="trace"', 'data-system="alternative"']) {
    assert.ok(p.includes(marker), `the prompt no longer asks for ${marker}`);
  }
  assert.match(p, /Every box on the system map exists in this repository/);
  assert.match(p, /Motive needs evidence; analysis does not/);
  assert.match(p, /Counterfactuals are labelled as counterfactuals/);
  assert.match(p, /No invented measurements/);
  assert.match(p, /what each alternative would actually\s+mean for this system/);
  assert.match(p, /what breaks first/i);
  // Interview prep: roles first, specifics second, and every box clickable.
  assert.match(p, /label is its general role/);
  assert.match(p, /every component is clickable/);
  assert.match(p, /section class="comp"/);
  assert.match(p, /In an interview/);
  assert.match(p, /vocabulary table/);
  assert.match(p, /every arrow is clickable too/);
  assert.match(p, /section class="conn"/);
  assert.match(p, /How the parts talk to each other/);
  assert.match(p, /WHY THIS TOOL: TEACH THE REASONING/);
  assert.match(p, /data-map-focus/);
});

test('the house style teaches every component shape with its template', () => {
  for (const s of SHAPES) {
    assert.ok(HOUSE_STYLE.includes(`data-shape="${s.id}"`), `${s.id} is not taught`);
    assert.ok(!/#[0-9a-f]{3,6}\b/i.test(s.svg), `${s.id} carries a literal colour`);
  }
  const css = stylesheet();
  assert.match(css, /figure\.dia \.dglyph\{/);
  assert.match(css, /section\.comp:target\{/);
});

test('the boundary zones the system map draws are styled for both themes', () => {
  const css = stylesheet();
  assert.match(css, /figure\.dia \.dzone\{/);
  assert.match(css, /figure\.dia \.dzone\.t\{/);
  assert.ok(HOUSE_STYLE.includes('dzone'), 'the zones are not taught in the house style');
});

test('a rate-limit warning is not a rate limit', () => {
  // "allowed_warning" arrives mid-turn when usage is high; the turn still
  // finishes. Treating it as a limit discarded a finished document.
  assert.equal(rateLimited('allowed'), false);
  assert.equal(rateLimited('allowed_warning'), false);
  assert.equal(rateLimited(undefined), false);
  assert.equal(rateLimited('rejected'), true);
});

test('the arrows open connection cards, and a missing card is caught', () => {
  const s = measureShape(MAP_FIG);
  assert.equal(s.mapConnections, 3);
  assert.equal(s.connectionCards, 3);
  assert.equal(validateSystem(s).ok, true);
  const dead = measureShape(MAP_FIG.replace(conn('cache-disk'), ''));
  assert.equal(dead.mapDeadConnections, 1);
  assert.ok(validateSystem(dead).problems.some((p) => /arrow\(s\) on its system map open a connection card and 1 link to a card that does not exist/.test(p)));
  const bare = measureShape(MAP_FIG.replace(/<a href="#l-[^"]+">|<\/a>(?=<a href="#l-|<g data-legend)/g, ''));
  assert.ok(validateSystem(bare).problems.some((p) => /open a connection card/.test(p)));
});

test('cards open as popups: the script is added once, only where there are cards', () => {
  const page = '<!DOCTYPE html><html><head></head><body><main>' + MAP_FIG + '</main></body></html>';
  const once = injectPopups(page);
  assert.equal((once.match(/<script data-gc-popups>/g) || []).length, 1);
  assert.ok(once.indexOf('<script data-gc-popups>') < once.indexOf('</body>'));
  assert.equal(injectPopups(once), once, 'injecting twice changes nothing');
  const plain = '<!DOCTYPE html><html><body><p>no cards</p></body></html>';
  assert.equal(injectPopups(plain), plain);
  assert.ok(!/src\s*=/.test(once.slice(once.indexOf('<script data-gc-popups>'))), 'the script is inline, never remote');
});

test('every card walks through why this tool, in four steps', () => {
  const s = measureShape(MAP_FIG);
  assert.equal(s.cards, 6);
  assert.equal(s.reasonedCards, 6);
  const bare = MAP_FIG.split(WHY).join('');
  const v = validateSystem(measureShape(bare));
  assert.ok(v.problems.some((p) => /only 0 of its 6 cards explain why this tool/.test(p)));
});

test('a long document points back into the same map, and Forge draws it there', () => {
  const long = PROSE(30);
  const v = validateSystem(measureShape(MAP_FIG + TRACE_FIG + CARD + CARD + long));
  assert.ok(v.problems.some((p) => /never point back into the map/.test(p)));

  const page = MAP_FIG + '<section data-map-focus="c-cache l-router-cache"><h2>Caching</h2><p>text</p></section>';
  const out = addFocusMaps(page);
  const focus = out.slice(out.indexOf('data-system="focus"'));
  assert.ok(focus, 'no focus map was added');
  assert.ok(out.indexOf('data-system="focus"') > out.indexOf('<h2>Caching</h2>'), 'the map goes under the heading');
  assert.match(focus, /<a data-focus href="#c-cache">/);
  assert.match(focus, /<a data-focus href="#l-router-cache">/);
  assert.match(focus, /<a href="#c-router">/, 'other parts stay, unhighlighted');
  assert.match(focus, /Where this sits on the map: cache/);
  assert.equal(addFocusMaps(out), out, 'adding twice changes nothing');
  assert.equal(measureShape(out).systemMaps, 1, 'the copy is not a second system map');
});

test('the cards are asked for after the document, by the ids the map links to', () => {
  // One turn could not hold a document plus a card for every box and arrow:
  // a real run read for twenty minutes and ran out of time writing.
  const targets = mapLinkTargets(MAP_FIG);
  assert.deepEqual(targets.map((t) => t.id), ['c-router', 'c-cache', 'c-disk', 'l-ui-router', 'l-router-cache', 'l-cache-disk']);
  assert.equal(targets[1].label, 'Short-term cache');
  assert.equal(targets[3].label, 'HTTP: JSON');
  assert.equal(targets[3].kind, 'conn');
  assert.ok(cardIds(MAP_FIG).has('c-router'));

  const prompt = cardsPrompt('comp', targets.slice(0, 2));
  assert.match(prompt, /- c-cache: Short-term cache/);
  assert.match(prompt, /ol class="why"/);

  const answer = 'Sure!\n<section class="comp" id="c-cache"><h3>a</h3></section>'
    + '<section class="comp" id="c-elsewhere"><h3>not asked</h3></section>'
    + '<section class="comp" id="c-router"><script>x()</script></section>'
    + '<section class="conn" id="c-router"><h3>wrong kind</h3></section>';
  const kept = cleanCards(answer, targets.slice(0, 2), 'comp');
  assert.equal(kept.length, 1, 'only asked-for, safe cards of the right kind are kept');
  assert.match(kept[0], /id="c-cache"/);

  const page = '<main><section id="cards" data-gc-cards><h2>Every component</h2></section><footer></footer></main>';
  const out = spliceCards(page, kept);
  assert.ok(out.indexOf('id="c-cache"') > out.indexOf('Every component'));
  assert.ok(out.indexOf('id="c-cache"') < out.indexOf('<footer'), 'inside the card section');
});

test('a system document teaches a beginner: a primer, and plain words on every card', () => {
  const s = measureShape(MAP_FIG);
  assert.equal(s.plainCards, 6);
  const bare = MAP_FIG.split(PLAIN).join('');
  assert.ok(validateSystem(measureShape(bare)).problems.some((p) => /only 0 of its 6 cards open with an "In plain words" row/.test(p)));

  const long = PROSE(30);
  const focus = '<section data-map-focus="c-cache"><h2>a</h2></section><section data-map-focus="c-disk"><h2>b</h2></section>';
  const v = validateSystem(measureShape(MAP_FIG + TRACE_FIG + CARD + CARD + focus + long));
  assert.ok(v.problems.some((p) => /no primer for a reader new to system design/.test(p)));

  const p = systemPrompt({ project: { name: 'demo' } });
  assert.match(p, /TEACHING SOMEONE WITH NO EXPERIENCE/);
  assert.match(p, /data-system-primer/);
  assert.match(p, /<dt>In plain words<\/dt>/);
  assert.match(cardsPrompt('comp', [{ id: 'c-x', label: 'X' }]), /In plain words/);
});
