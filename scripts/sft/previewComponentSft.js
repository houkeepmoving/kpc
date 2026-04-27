#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../..');
const defaultDatasetPath = path.join(root, 'scripts/sft/output/component_sft_generated.jsonl');
const defaultOutPath = path.join(root, 'scripts/sft/output/component_sft_preview.html');

function main() {
    const options = parseArgs(process.argv.slice(2));
    const datasetPath = path.resolve(root, options.dataset || options.in || defaultDatasetPath);
    const outPath = path.resolve(root, options.out || defaultOutPath);
    const records = readJsonl(datasetPath);
    const viewModels = records.map((record, index) => toViewModel(record, index + 1));
    const stats = buildStats(viewModels);

    writeFile(outPath, renderHtml({
        datasetPath: relative(datasetPath),
        generatedAt: new Date().toISOString(),
        records: viewModels,
        stats,
    }));

    console.log(`Generated preview for ${records.length} SFT records at ${relative(outPath)}.`);
}

function parseArgs(args) {
    const options = {};

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (!arg.startsWith('--')) continue;

        const index = arg.indexOf('=');
        if (index > -1) {
            options[arg.slice(2, index)] = arg.slice(index + 1);
            continue;
        }

        const key = arg.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('--')) {
            options[key] = next;
            i++;
        } else {
            options[key] = true;
        }
    }

    return options;
}

function toViewModel(record, line) {
    const messages = Array.isArray(record.messages) ? record.messages : [];
    const system = getMessage(messages, 'system');
    const user = getMessage(messages, 'user');
    const assistant = getMessage(messages, 'assistant');
    const codeBlocks = extractCodeBlocks(assistant);
    const component = inferComponent(user, assistant);
    const category = inferCategory(user, assistant);
    const framework = inferFramework(user, assistant, codeBlocks);

    return {
        id: `line-${line}`,
        line,
        component,
        category,
        framework,
        system,
        user,
        assistant,
        codeBlocks,
        searchText: [component, category, framework, system, user, assistant].join('\n').toLowerCase(),
    };
}

function getMessage(messages, role) {
    const message = messages.find(item => item.role === role);
    return message ? String(message.content || '') : '';
}

function inferComponent(user, assistant) {
    const text = `${user}\n${assistant}`;
    const paren = /（([A-Z][A-Za-z0-9]+)）/.exec(text);
    if (paren) return paren[1];

    const importMatch = /import\s*\{([^}]+)}/.exec(text);
    if (importMatch) {
        return importMatch[1].split(',')[0].trim();
    }

    const tagMatch = /<([A-Z][A-Za-z0-9]+)/.exec(text);
    if (tagMatch) return tagMatch[1];

    const apiMatch = /^([A-Z][A-Za-z0-9]+)\s+常用属性/m.exec(assistant);
    if (apiMatch) return apiMatch[1];

    return 'Unknown';
}

function inferCategory(user, assistant) {
    const text = `${user}\n${assistant}`;
    if (/枚举|只能使用|自定义字符串/.test(text)) return '枚举约束';
    if (/没看到的属性|不要直接发明|不存在/.test(text)) return '错误修正';
    if (/组合|多个相关组件/.test(text)) return '组合建议';
    if (/示例|最小可运行|```/.test(text)) return '需求转代码';
    if (/API|属性|事件|方法/.test(text)) return 'API 问答';
    return '其他';
}

function inferFramework(user, assistant, codeBlocks) {
    const text = `${user}\n${assistant}`;
    if (/Vue3|@king-design\/vue|```vue/.test(text)) return 'Vue3';
    if (/React|@king-design\/react|```tsx|```jsx/.test(text)) return 'React';
    if (/Intact|from 'kpc'|from "kpc"|```vdt/.test(text)) return 'Intact';

    const languages = codeBlocks.map(block => block.language).filter(Boolean);
    if (languages.includes('vue')) return 'Vue3';
    if (languages.includes('tsx') || languages.includes('jsx')) return 'React';
    if (languages.includes('vdt')) return 'Intact';
    return '文本';
}

function extractCodeBlocks(text) {
    const blocks = [];
    const reg = /```([A-Za-z0-9_-]*)\n([\s\S]*?)```/g;
    let match;

    while ((match = reg.exec(text))) {
        blocks.push({
            language: match[1] || 'text',
            code: match[2].trim(),
        });
    }

    return blocks;
}

function buildStats(records) {
    return {
        total: records.length,
        components: countBy(records, 'component'),
        categories: countBy(records, 'category'),
        frameworks: countBy(records, 'framework'),
        codeBlockCount: records.reduce((sum, record) => sum + record.codeBlocks.length, 0),
    };
}

function countBy(records, key) {
    return records.reduce((map, record) => {
        map[record[key]] = (map[record[key]] || 0) + 1;
        return map;
    }, {});
}

function renderHtml(payload) {
    const json = JSON.stringify(payload).replace(/</g, '\\u003c');
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>KPC SFT 数据集预览</title>
<style>
:root {
    color-scheme: light;
    --bg: #f5f7fb;
    --panel: #ffffff;
    --panel-subtle: #f8fafc;
    --text: #172033;
    --muted: #68758a;
    --line: #d9e0ea;
    --accent: #126c62;
    --accent-soft: #e4f4f1;
    --danger: #b42318;
    --warn: #9a6700;
    --code: #101828;
}

* {
    box-sizing: border-box;
}

body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-size: 14px;
    line-height: 1.5;
}

button,
input,
select {
    font: inherit;
}

.shell {
    display: grid;
    grid-template-columns: 320px minmax(0, 1fr);
    min-height: 100vh;
}

.sidebar {
    position: sticky;
    top: 0;
    height: 100vh;
    padding: 18px;
    overflow: auto;
    background: #ffffff;
    border-right: 1px solid var(--line);
}

.main {
    min-width: 0;
    padding: 20px 24px 48px;
}

.title {
    margin: 0 0 4px;
    font-size: 20px;
    font-weight: 650;
}

.meta {
    color: var(--muted);
    font-size: 12px;
    word-break: break-all;
}

.stats {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    margin: 18px 0;
}

.stat {
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--panel-subtle);
}

.stat strong {
    display: block;
    font-size: 18px;
}

.controls {
    display: grid;
    gap: 10px;
}

.field {
    display: grid;
    gap: 5px;
}

.field label {
    color: var(--muted);
    font-size: 12px;
}

.field input,
.field select {
    width: 100%;
    height: 34px;
    padding: 5px 9px;
    color: var(--text);
    background: #ffffff;
    border: 1px solid var(--line);
    border-radius: 6px;
}

.inline {
    display: flex;
    align-items: center;
    gap: 8px;
}

.inline input {
    width: auto;
    height: auto;
}

.chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 16px;
}

.chip {
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--panel-subtle);
    border: 1px solid var(--line);
    color: var(--muted);
    font-size: 12px;
}

.toolbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 14px;
}

.result-count {
    color: var(--muted);
}

.button {
    height: 34px;
    padding: 0 12px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: #ffffff;
    color: var(--text);
    cursor: pointer;
}

.button:hover {
    border-color: var(--accent);
}

.records {
    display: grid;
    gap: 14px;
}

.record {
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--panel);
    overflow: hidden;
}

.record-header {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    background: var(--panel-subtle);
    border-bottom: 1px solid var(--line);
}

.record-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.line {
    font-weight: 650;
}

.badge {
    padding: 2px 7px;
    border-radius: 999px;
    color: var(--accent);
    background: var(--accent-soft);
    font-size: 12px;
}

.status {
    display: flex;
    align-items: center;
    gap: 6px;
}

.status select {
    height: 28px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: #ffffff;
}

.messages {
    display: grid;
    gap: 10px;
    padding: 14px;
}

.message {
    display: grid;
    grid-template-columns: 88px minmax(0, 1fr);
    gap: 10px;
}

.role {
    color: var(--muted);
    font-weight: 650;
    text-transform: uppercase;
}

.content {
    min-width: 0;
    white-space: pre-wrap;
    word-break: break-word;
}

pre {
    margin: 8px 0 0;
    padding: 12px;
    overflow: auto;
    color: #f8fafc;
    background: var(--code);
    border-radius: 6px;
    white-space: pre;
}

code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
}

.hidden {
    display: none;
}

@media (max-width: 900px) {
    .shell {
        grid-template-columns: 1fr;
    }

    .sidebar {
        position: static;
        height: auto;
        border-right: 0;
        border-bottom: 1px solid var(--line);
    }

    .main {
        padding: 16px;
    }

    .message {
        grid-template-columns: 1fr;
    }
}
</style>
</head>
<body>
<div id="app"></div>
<script>
const payload = ${json};
const stateKey = 'kpc-sft-preview-status:' + payload.datasetPath;
let statusMap = JSON.parse(localStorage.getItem(stateKey) || '{}');

function escapeHtml(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function optionList(values, selected, allLabel) {
    const list = ['<option value="">' + allLabel + '</option>'];
    values.forEach(value => {
        list.push('<option value="' + escapeHtml(value) + '"' + (value === selected ? ' selected' : '') + '>' + escapeHtml(value) + '</option>');
    });
    return list.join('');
}

function statusOptionList(selected) {
    return ['未标记', '通过', '需改写', '删除'].map(value => {
        return '<option value="' + escapeHtml(value) + '"' + (value === selected ? ' selected' : '') + '>' + escapeHtml(value) + '</option>';
    }).join('');
}

function sortedKeys(map) {
    return Object.keys(map).sort((a, b) => a.localeCompare(b));
}

function render() {
    const app = document.getElementById('app');
    app.innerHTML = [
        '<div class="shell">',
        renderSidebar(),
        '<main class="main">',
        '<div class="toolbar"><div class="result-count" id="resultCount"></div><button class="button" id="exportBad">导出需处理行号</button></div>',
        '<div class="records" id="records"></div>',
        '</main>',
        '</div>'
    ].join('');
    bindControls();
    renderRecords();
}

function renderSidebar() {
    const components = sortedKeys(payload.stats.components);
    const categories = sortedKeys(payload.stats.categories);
    const frameworks = sortedKeys(payload.stats.frameworks);
    const chips = categories.map(name => '<span class="chip">' + escapeHtml(name) + ' ' + payload.stats.categories[name] + '</span>').join('');

    return [
        '<aside class="sidebar">',
        '<h1 class="title">KPC SFT 预览</h1>',
        '<div class="meta">' + escapeHtml(payload.datasetPath) + '</div>',
        '<div class="meta">生成时间：' + escapeHtml(payload.generatedAt) + '</div>',
        '<div class="stats">',
        '<div class="stat"><strong>' + payload.stats.total + '</strong><span>样本</span></div>',
        '<div class="stat"><strong>' + components.length + '</strong><span>组件</span></div>',
        '<div class="stat"><strong>' + payload.stats.codeBlockCount + '</strong><span>代码块</span></div>',
        '<div class="stat"><strong>' + frameworks.length + '</strong><span>框架</span></div>',
        '</div>',
        '<div class="controls">',
        '<div class="field"><label for="q">关键词</label><input id="q" placeholder="搜组件、问题、回答、代码"></div>',
        '<div class="field"><label for="component">组件</label><select id="component">' + optionList(components, '', '全部组件') + '</select></div>',
        '<div class="field"><label for="category">类型</label><select id="category">' + optionList(categories, '', '全部类型') + '</select></div>',
        '<div class="field"><label for="framework">框架</label><select id="framework">' + optionList(frameworks, '', '全部框架') + '</select></div>',
        '<div class="field"><label for="status">筛查状态</label><select id="status">' + optionList(['未标记', '通过', '需改写', '删除'], '', '全部状态') + '</select></div>',
        '<label class="inline"><input id="onlyCode" type="checkbox">只看含代码块样本</label>',
        '</div>',
        '<div class="chips">' + chips + '</div>',
        '</aside>'
    ].join('');
}

function bindControls() {
    ['q', 'component', 'category', 'framework', 'status', 'onlyCode'].forEach(id => {
        document.getElementById(id).addEventListener('input', renderRecords);
        document.getElementById(id).addEventListener('change', renderRecords);
    });
    document.getElementById('exportBad').addEventListener('click', exportBadLines);
}

function getFilters() {
    return {
        q: document.getElementById('q').value.trim().toLowerCase(),
        component: document.getElementById('component').value,
        category: document.getElementById('category').value,
        framework: document.getElementById('framework').value,
        status: document.getElementById('status').value,
        onlyCode: document.getElementById('onlyCode').checked,
    };
}

function getStatus(record) {
    return statusMap[record.id] || '未标记';
}

function matchRecord(record, filters) {
    if (filters.q && !record.searchText.includes(filters.q)) return false;
    if (filters.component && record.component !== filters.component) return false;
    if (filters.category && record.category !== filters.category) return false;
    if (filters.framework && record.framework !== filters.framework) return false;
    if (filters.status && getStatus(record) !== filters.status) return false;
    if (filters.onlyCode && !record.codeBlocks.length) return false;
    return true;
}

function renderRecords() {
    const filters = getFilters();
    const records = payload.records.filter(record => matchRecord(record, filters));
    document.getElementById('resultCount').textContent = '当前显示 ' + records.length + ' / ' + payload.records.length + ' 条';
    document.getElementById('records').innerHTML = records.map(renderRecord).join('');
    document.querySelectorAll('[data-status-id]').forEach(select => {
        select.addEventListener('change', event => {
            statusMap[event.target.dataset.statusId] = event.target.value;
            localStorage.setItem(stateKey, JSON.stringify(statusMap));
        });
    });
}

function renderRecord(record) {
    return [
        '<article class="record" id="' + record.id + '">',
        '<header class="record-header">',
        '<div class="record-title">',
        '<span class="line">#' + record.line + '</span>',
        '<span class="badge">' + escapeHtml(record.component) + '</span>',
        '<span class="badge">' + escapeHtml(record.category) + '</span>',
        '<span class="badge">' + escapeHtml(record.framework) + '</span>',
        '</div>',
        '<div class="status"><label>状态</label><select data-status-id="' + record.id + '">' + statusOptionList(getStatus(record)) + '</select></div>',
        '</header>',
        '<div class="messages">',
        renderMessage('system', record.system),
        renderMessage('user', record.user),
        renderMessage('assistant', record.assistant),
        '</div>',
        '</article>'
    ].join('');
}

function renderMessage(role, content) {
    return [
        '<section class="message">',
        '<div class="role">' + role + '</div>',
        '<div class="content">' + renderMarkdownLite(content) + '</div>',
        '</section>'
    ].join('');
}

function renderMarkdownLite(content) {
    const parts = [];
    let lastIndex = 0;
    const reg = new RegExp('\\x60{3}([A-Za-z0-9_-]*)\\\\n([\\\\s\\\\S]*?)\\x60{3}', 'g');
    let match;

    while ((match = reg.exec(content))) {
        parts.push(escapeHtml(content.slice(lastIndex, match.index)));
        parts.push('<pre><code data-lang="' + escapeHtml(match[1] || 'text') + '">' + escapeHtml(match[2].trim()) + '</code></pre>');
        lastIndex = reg.lastIndex;
    }

    parts.push(escapeHtml(content.slice(lastIndex)));
    return parts.join('');
}

function exportBadLines() {
    const lines = payload.records
        .filter(record => ['需改写', '删除'].includes(getStatus(record)))
        .map(record => record.line);
    const text = lines.length ? lines.join(', ') : '暂无需处理样本';
    navigator.clipboard && navigator.clipboard.writeText(text);
    alert(text);
}

render();
</script>
</body>
</html>
`;
}

function readFile(file) {
    return fs.readFileSync(file, 'utf8');
}

function readJsonl(file) {
    return readFile(file)
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map((line, index) => {
            try {
                return JSON.parse(line);
            } catch (error) {
                throw new Error(`Invalid JSONL at ${relative(file)}:${index + 1}\n${error.message}`);
            }
        });
}

function writeFile(file, content) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, content);
}

function relative(file) {
    return path.relative(root, file).replace(/\\/g, '/');
}

main();
