/**
 * 设置页其余六屏的视觉统一（0.97.0，2026-12-31）。
 *
 * ★ 背景：用户先指出「电子书书架」设置页不像设置页，又要求「其它设置页按这套标准统一下」。
 *   这里守的不是「好不好看」，而是几件会静默退化的事：
 *     · `.npr-set-btn` / `.npr-set-row` / `.npr-set-stack` / `.npr-set-flash` /
 *       `.npr-set-more` / `.npr-set-empty` 这组共用类**曾只出现在注释里**（没有真正的
 *       规则），组件却已经在用 —— 一旦删掉注释，按钮会退回 PANEL_CSS 的裸样式；
 *     · 朗读页保留原布局（34 高 / 圆角 8 / 墨色实心主按钮）—— 用户明确说这页的结构与布局
 *       是合适的，不能跟着别的屏改成 32 高 / 强调色；`width: auto` 仍必须保留（PANEL_CSS
 *       有 `width: 100%` 兜底）；
 *     · 订阅管理的抬头动作、快捷提示词的「新增」若掉回卡头下方左侧，就失去主次；
 *     · 关于页的链接从两列网格改成按内容定宽，否则单个链接只剩半张卡。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const clientDir = join(pluginRoot, 'src', 'client');
const read = (name) => readFileSync(join(clientDir, name), 'utf8');
const css = read('refinements.css');
const ruleOf = (source, selector) => new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`, 's').exec(source)?.[1] ?? '';

const settings = read('SettingsPage.jsx');
const captions = read('CaptionSettings.jsx');
const speech = read('SpeechSettings.jsx');
const prompts = read('PromptManager.jsx');
const opml = read('OpmlImport.jsx');
const reader = read('ReaderPage.jsx');

describe('0.97.0 · 设置页共用控件（各屏不再各写一套按钮 / 输入行）', () => {
  it('通用按钮 32 高 / 圆角 10 / 只有 is-primary 才是实心强调色', () => {
    const rule = ruleOf(css, '.npr-set-btn');
    assert.match(rule, /height: 32px/);
    assert.match(rule, /border-radius: var\(--npr-set-radius-ctl\)/);
    assert.match(rule, /width: auto/);
    const primary = ruleOf(css, '.npr-set-btn.is-primary');
    assert.match(primary, /background: var\(--npr-accent\)/);
    assert.match(primary, /color: var\(--npr-bg\)/);
    // 反向对照：只出现在注释里的规则不算「真规则」（组件里曾引用过这种不存在的类）
    const commentOnly = '/* .npr-set-btn { height: 32px; } */';
    assert.match(ruleOf(commentOnly, '.npr-set-btn'), /height: 32px/, 'ruleOf 本身要能匹配，否则下面断言会假阴性');
    assert.doesNotMatch(commentOnly.replace(/\/\*[\s\S]*?\*\//g, ''), /\.npr-set-btn\s*\{/);
  });

  it('输入行 / 竖排字段 / 反馈条 / 折叠说明 / 空态都有真规则', () => {
    assert.match(ruleOf(css, '.npr-set-row, .npr-service-row'), /display: flex/);
    assert.match(ruleOf(css, '.npr-set-row .npr-set-field'), /flex: 1 1 200px/);
    assert.match(ruleOf(css, '.npr-set-stack'), /display: grid/);
    assert.match(ruleOf(css, '.npr-set-flash'), /border: 1px solid/);
    assert.match(ruleOf(css, '.npr-set-flash.is-bad'), /--dsw-alias-state-error-primary/);
    assert.match(ruleOf(css, '.npr-set-more > summary'), /list-style: none/);
    assert.match(ruleOf(css, '.npr-set-empty'), /border: 1px dashed/);
  });

  it('旧的 service 灰盒与 prompt-add 已清理干净（不能只删样式、留组件引用）', () => {
    for (const [name, source] of [['ReaderPage.jsx', reader], ['refinements.css', css]]) {
      assert.doesNotMatch(source, /\.npr-service\s*\{/, `${name} 里还有旧 .npr-service 灰盒规则`);
      assert.doesNotMatch(source, /\.npr-service-lead\s*\{/, `${name} 里还有旧 .npr-service-lead 规则`);
      assert.doesNotMatch(source, /\.npr-service-note\s*\{/, `${name} 里还有旧 .npr-service-note 规则`);
    }
    assert.doesNotMatch(prompts, /npr-prompt-add/);
    assert.doesNotMatch(css, /\.npr-prompt-add\s*\{/);
    // 反向对照：锚点还在，说明上面查的确实是旧规则所在的那两个文件
    assert.match(settings, /npr-service-row/);
    assert.match(reader, /const PANEL_CSS/);
  });
});

describe('0.97.0 · 各设置屏统一到同一套控件', () => {
  it('订阅管理：抬头三颗动作按钮同高，添加订阅是唯一主操作；转 RSS 服务不再包灰盒', () => {
    const actions = /<div className="npr-settings-source-actions">([\s\S]*?)<\/div>/.exec(settings)?.[1] ?? '';
    assert.equal((actions.match(/className="npr-set-btn/g) ?? []).length, 3, '抬头三颗动作都要走 .npr-set-btn');
    assert.match(actions, /className="npr-set-btn is-primary"[\s\S]{0,300}?添加订阅/);
    assert.equal((actions.match(/is-primary/g) ?? []).length, 1, '「添加订阅」是这一卡唯一主操作');
    assert.match(actions, /导入 OPML/);
    assert.match(actions, /导出/);
    assert.match(settings, /<div className="npr-set-row npr-service-row">/);
    assert.match(settings, /<div className="npr-set-row npr-service-row">[\s\S]*className="npr-set-field"/);
    assert.match(settings, /npr-set-flash npr-service-probe/);
    assert.match(settings, /<details className="npr-set-more">/);
    assert.doesNotMatch(settings, /className="npr-service"/);
    assert.match(ruleOf(css, '.npr-settings-source-head'), /flex-direction: row/);
    assert.match(ruleOf(css, '.npr-settings-source-actions'), /justify-content: flex-end/);
  });

  it('字幕与识别：Key 保存是 .npr-set-btn（填了才实心），接口与模型名竖排成两个字段', () => {
    assert.match(captions, /className="npr-set-row"/);
    assert.match(captions, /className={`npr-set-btn\$\{[^}]*is-primary/);
    const keyRow = /className="npr-set-row"[\s\S]*?<\/div>/.exec(captions)?.[0] ?? '';
    assert.match(keyRow, /npr-set-field/);
    assert.match(keyRow, /npr-set-btn/);
    const stack = /className="npr-set-stack"[\s\S]*?<\/div>/.exec(captions)?.[0] ?? '';
    assert.equal((stack.match(/className="npr-set-field"/g) ?? []).length, 2, '接口地址与模型名必须是两个独立字段');
    // 反向对照：旧写法把按钮塞在同一个 .npr-set-field 的 span 里面
    assert.doesNotMatch(captions, /<span className="npr-set-field">(?:(?!<\/span>)[\s\S])*?<button/);
    assert.match('<span className="npr-set-field"><button/></span>', /<span className="npr-set-field">(?:(?!<\/span>)[\s\S])*?<button/, '反向对照正则本身要能命中旧写法');
  });

  it('朗读：恢复原布局（34 高 / 圆角 8 / 墨色实心），不跟着其它页改成强调色', () => {
    const save = ruleOf(css, '.npr-speech .npr-speech-save');
    assert.match(save, /width: auto/);
    assert.match(save, /height: 34px/);
    assert.match(save, /border-radius: 8px/);
    assert.match(save, /background: var\(--npr-fg\)/);
    // 反向：上一版统一时改成 32 高 / 强调色，正是用户否决的形态
    assert.doesNotMatch(save, /height: 32px/);
    assert.doesNotMatch(save, /background: var\(--npr-accent\)/);
    const test = ruleOf(css, '.npr-speech .npr-speech-test');
    assert.match(test, /width: auto/);
    assert.match(test, /height: 34px/);
    assert.match(test, /border-radius: 8px/);
    assert.doesNotMatch(test, /height: 32px/);
    // SpeechSettings 仍在用这些类，删样式不能悄悄绕过
    assert.match(speech, /className="npr-speech-save"/);
    assert.match(speech, /className="npr-speech-test"/);
  });

  it('快捷提示词：抬头动作贴右、新增与空态用设置页通用类', () => {
    assert.match(prompts, /className="npr-settings-card-head npr-settings-source-head"/);
    assert.match(prompts, /className="npr-set-btn"/);
    assert.match(prompts, /className="npr-set-empty"/);
    assert.match(ruleOf(css, '.npr-prompt-row'), /min-height: 56px/);
  });

  it('OPML 导入：按钮全部走 .npr-set-btn，地址与按钮同一行，导入所选在选中后才实心', () => {
    assert.doesNotMatch(opml, /className="npr-btn"/);
    assert.ok((opml.match(/className="npr-set-btn"/g) ?? []).length >= 4);
    assert.match(opml, /className="npr-set-row">\s*<span className="npr-set-field">[\s\S]*?aria-label="OPML 地址"/);
    assert.match(opml, /className={`npr-set-btn\$\{selected\.length \? ' is-primary' : ''\}`}/);
    assert.match(opml, /className="npr-set-flash"/);
  });

  it('关于页：链接卡按内容定宽，不再被两列网格切成半张卡', () => {
    const links = ruleOf(css, '.npr-settings-links');
    assert.match(links, /display: flex/);
    assert.doesNotMatch(links, /repeat\(2/);
    assert.match(ruleOf(css, '.npr-settings-links a'), /flex: 0 1 320px/);
  });

  it('识别环境清单改用设置页凹面令牌（有边、有底色，不再是裸灰块）', () => {
    const facts = ruleOf(css, '.npr-cap-facts');
    assert.match(facts, /background: var\(--npr-set-sunken\)/);
    assert.match(facts, /border: 1px solid var\(--npr-set-line-soft\)/);
    assert.match(facts, /border-radius: var\(--npr-set-radius\)/);
  });

  it('设置页源码里所有 className 引用的 npr- 类都能在样式中找到规则（防注释自证）', () => {
    // 只看这几个负责的组件：它们曾引用过一组只写在注释里的 `.npr-set-*`
    const strip = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '');
    const panelStart = reader.indexOf('const PANEL_CSS');
    const panelEnd = reader.indexOf('const VERSION_LABELS');
    assert.ok(panelStart > 0 && panelEnd > panelStart, 'ReaderPage.jsx 的 PANEL_CSS 锚点坏了');
    const allCss = strip(css) + strip(reader.slice(panelStart, panelEnd));
    // 与 scripts/check-classes.mjs 同一份语义钩子清单：只标区块边界，本来就没有样式
    const hooks = new Set(['npr-settings-sources-card', 'npr-width-options', 'npr-diary-layout', 'npr-diary-nav', 'npr-ct-stack']);
    for (const [name, source] of [['SettingsPage.jsx', settings], ['CaptionSettings.jsx', captions], ['PromptManager.jsx', prompts], ['OpmlImport.jsx', opml], ['SpeechSettings.jsx', speech]]) {
      const classes = new Set();
      for (const m of source.matchAll(/className=(?:"([^"]+)"|\{`([^`]+)`\})/g)) {
        const raw = (m[1] ?? m[2] ?? '').replace(/\$\{[^}]*\}/g, ' ');
        for (const token of raw.matchAll(/\bnpr-[a-zA-Z0-9_-]+/g)) classes.add(token[0]);
      }
      for (const cls of classes) {
        if (hooks.has(cls)) continue;
        assert.ok(allCss.includes(`.${cls}`), `${name} 引用了 .${cls}，但 CSS（去注释后）里没有它的规则`);
      }
    }
    // 防假阴性自检：这组类必须真的在这几个文件里出现过
    assert.ok([settings, captions, prompts, opml].some((s) => s.includes('npr-set-btn')), '自检失效：没扫到 npr-set-btn');
  });
});
