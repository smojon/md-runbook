import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { blockGroupPlugin, blockLinePlugin } from '../renderer/blockGroupPlugin';
import { cuts, isGap } from '../renderer/blockMarks';
import { blockGap } from '../src/blockGap';

// No type declarations for markdown-it; only render() is used here.
type Md = Parameters<typeof blockGroupPlugin>[0] & { render(src: string): string };
const markdownIt = createRequire(__filename)('markdown-it') as new (o?: object) => Md;

function render(plugin: ((md: Md) => void) | undefined, src: string): string {
  const md = new markdownIt({ html: true });
  plugin?.(md);
  return md.render(src);
}
const preview = (src: string): string => render(blockGroupPlugin, src);
/** The groups' content, tags only. */
const groups = (src: string): string[] =>
  [...preview(src).matchAll(/<div class="mdrb-group">([\s\S]*?)<\/div>/g)].map((m) => [...m[1]!.matchAll(/<(p|pre)>/g)].map((t) => t[1]).join(' '));
const f = (info = 'bash'): string => '```' + info + '\necho\n```\n\n';
const OUT = '<!-- md-runbook:output start exit=0 -->\n```text\nx\n```\n<!-- md-runbook:output end -->\n\n';

describe('Markdown preview: ↓, block and ↑ as one group', () => {
  it('groups them, with or without the ↑ or the ↓', () => {
    assert.deepEqual(groups('↓ **A.**\n\n' + f() + '↑ **You see:** x\n\n↓ **B.**\n\n' + f()), ['p pre p', 'p pre']);
    assert.deepEqual(groups(f() + '↑ **You see:** x\n'), ['pre p']);
  });

  it('os= alternatives and saved outputs belong to it; other text does not', () => {
    assert.deepEqual(groups('↓ **A.**\n\n' + f('bash os=linux') + f('cmd os=windows') + '↑ **You see:** x\n'), ['p pre pre p']);
    assert.deepEqual(groups('↓ **A.**\n\n' + f() + OUT + '↑ **You see:** x\n\nText\n'), ['p pre pre p']);
    const history = OUT + '<details>\n<summary>1</summary>\n\n' + OUT + '</details>\n\n';
    assert.deepEqual(groups('↓ **A.**\n\n' + f() + history + '↑ **You see:** x\n'), ['p pre pre pre p']);
    assert.deepEqual(groups('↓ **A.**\n\n' + f() + f()), ['p pre']);
    assert.deepEqual(groups('↓ **A.**\n\nText\n\n' + f()), []);
    assert.deepEqual(groups('↓ **A.**\n\n' + f('text')), []);
    for (const no of ['↓ ****', '↓ **A** and **B**', '↓ A']) assert.deepEqual(groups(no + '\n\n' + f()), [], no);
    assert.deepEqual(groups('↓ **Set `**x**`**.\n\n' + f()), ['p pre']);
  });

  it('a file without these lines is drawn exactly as before', () => {
    const src = '---\na: b\n---\n\n# T\n\nText ↓\n\n↓ plain\n\n' + f() + '↑ plain\n\nText\n\n' + f() + OUT + '- a\n\n  ↓ in a list\n\n  ```bash\n  x\n  ```\n\n> ↓ quoted\n\n' + f('text') + '| a |\n|---|\n| b |\n';
    assert.equal(preview(src), render(undefined, src));
  });
});

describe('notebook: a line beside the ↓ at the end of a cell and the ↑ at its start', () => {
  it('only there', () => {
    const html = render(blockLinePlugin, '↑ **You see:** x\n\nText\n\n↓ **B.**\n');
    assert.match(html, /^<p style="[^"]*border-left[^"]*" class="mdrb-see">↑/);
    assert.match(html, /<p>Text<\/p>\n<p style="[^"]*border-left[^"]*" class="mdrb-lead">↓/);
    assert.match(html, /margin-top:40px;" class="mdrb-lead">↓/);
    assert.doesNotMatch(render(blockLinePlugin, '↓ **B.**'), /margin-top/);
    const other = '↓ **A.**\n\nText\n\n↑ x\n\n↓ plain\n';
    assert.equal(render(blockLinePlugin, other), render(undefined, other));
  });

  it('each cell drawn is reported', () => {
    let n = 0;
    render((md) => blockLinePlugin(md, () => n++), '↓ **A.**');
    assert.equal(n, 1);
  });
});

describe('notebook: how far a line moves to its block', () => {
  const of = (s: Parameters<typeof blockGap>[0]): number => blockGap(s, 'md-runbook');
  it("as VS Code's settings say", () => {
    assert.equal(of({}), 24);
    assert.equal(of({ cellToolbarLocation: { default: 'right', 'jupyter-notebook': 'left' }, insertToolbarLocation: 'hidden' }), 24);
    const off = { cellToolbarLocation: { default: 'right', 'md-runbook': 'hidden' } };
    assert.equal(of({ ...off, insertToolbarLocation: 'both' }), 18);
    assert.equal(of({ ...off, insertToolbarLocation: 'both', compactView: false }), 26);
    assert.equal(of({ ...off, insertToolbarLocation: 'notebookToolbar' }), 6);
    assert.equal(of({ ...off, insertToolbarLocation: 'hidden', insertToolbarAlignment: 'left' }), 24);
    assert.equal(of({ cellToolbarLocation: 'hidden', insertToolbarLocation: 'hidden' }), 6);
  });

  it('takes only a sane number from a message', () => {
    assert.ok(isGap({ type: 'blockGap', px: 24 }));
    for (const no of [null, 'x', {}, { type: 'blockGap' }, { type: 'blockGap', px: '24' }, { type: 'blockGap', px: -1 }, { type: 'blockGap', px: 1e9 }, { type: 'blockGap', px: NaN }]) assert.ok(!isGap(no));
  });

  it('only where nothing cuts it off', () => {
    const open = { overflowX: 'visible', overflowY: 'visible', clipPath: 'none', contain: 'none' };
    assert.ok(!cuts(open));
    for (const c of [{ overflowX: 'hidden' }, { overflowY: 'clip' }, { clipPath: 'inset(0px)' }, { contain: 'paint' }, { contain: 'strict' }]) assert.ok(cuts({ ...open, ...c }));
  });
});
