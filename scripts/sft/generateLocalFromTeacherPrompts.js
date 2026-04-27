#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../..');
const defaultPromptsPath = path.join(root, 'scripts/sft/output/component_teacher_prompts.jsonl');
const defaultOutPath = path.join(root, 'scripts/sft/output/component_sft_generated.jsonl');

const SYSTEM_PROMPT = '你是熟悉 KPC 组件库的前端助手。只能使用已知 KPC API，不要发明组件、属性、事件或枚举值。';
const PACKAGE_IMPORTS = {
    intact: 'kpc',
    vue3: '@king-design/vue',
    vue2: '@king-design/vue-legacy',
    react: '@king-design/react',
};

function main() {
    const options = parseArgs(process.argv.slice(2));
    const promptsPath = path.resolve(root, options.prompts || options.in || defaultPromptsPath);
    const outPath = path.resolve(root, options.out || defaultOutPath);
    const prompts = readJsonl(promptsPath);
    const records = prompts.flatMap((prompt, index) => {
        const componentSpec = extractComponentSpec(prompt, index + 1);
        const recordsPerPrompt = Number((prompt.meta && prompt.meta.recordsPerPrompt) || 4);
        return generateRecords(componentSpec, recordsPerPrompt, index);
    });

    writeJsonl(outPath, records);
    console.log(`Generated ${records.length} local SFT records at ${relative(outPath)}.`);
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

function extractComponentSpec(prompt, lineNumber) {
    const user = (prompt.messages || []).find(message => message.role === 'user');
    const content = user && user.content;
    if (!content) throw new Error(`Prompt line ${lineNumber} is missing user content.`);

    const marker = 'componentSpec:';
    const start = content.indexOf(marker);
    if (start === -1) throw new Error(`Prompt line ${lineNumber} is missing componentSpec.`);

    const raw = content.slice(start + marker.length).trim();
    try {
        return JSON.parse(raw);
    } catch (error) {
        throw new Error(`Invalid componentSpec JSON at prompt line ${lineNumber}: ${error.message}`);
    }
}

function generateRecords(component, recordsPerPrompt, componentIndex) {
    const componentNames = Object.keys(component.components || {});
    const primaryName = componentNames[0] || toPascalCase(component.id);
    const primaryApi = component.components[primaryName] || emptyApi();
    const demos = Array.isArray(component.demos) ? component.demos : [];
    const enumProp = findEnumProp(component);
    const records = [
        buildApiRecord(component, primaryName, primaryApi),
        buildCodeRecord(component, primaryName, primaryApi, componentIndex),
        buildCorrectionRecord(component, primaryName, primaryApi, enumProp),
        buildCompositionRecord(component, componentNames, primaryName),
    ];

    if (enumProp) {
        records[2] = buildEnumRecord(component, enumProp);
    } else if (demos.length) {
        records[3] = buildDemoRecord(component, demos[0]);
    }

    return records.slice(0, recordsPerPrompt);
}

function buildApiRecord(component, primaryName, api) {
    const props = api.props.slice(0, 8);
    const sections = [];

    if (props.length) {
        sections.push(
            `${primaryName} 常用属性：`,
            ...props.map(prop => {
                const type = prop.type ? `，类型是 ${prop.type}` : '';
                const defaultValue = prop.default ? `，默认值 ${prop.default}` : '';
                return `- ${prop.name}：${cleanDescription(prop.description)}${type}${defaultValue}`;
            })
        );
    }

    if (api.events.length) {
        sections.push(
            '',
            '可用事件：',
            ...api.events.slice(0, 4).map(event => `- ${event.name}：${cleanDescription(event.description)}${event.params ? `，参数 ${event.params}` : ''}`)
        );
    }

    if (api.methods.length) {
        sections.push(
            '',
            '实例方法：',
            ...api.methods.slice(0, 4).map(method => `- ${method.name}：${cleanDescription(method.description)}`)
        );
    }

    return toRecord(
        `我在做一个业务页面，准备用 KPC 的 ${component.title}（${primaryName}），哪些 API 最常用？`,
        sections.length ? sections.join('\n') : `${primaryName} 在当前资料里没有解析到可列举的属性、事件或方法，建议先按文档 demo 的基础写法使用。`
    );
}

function buildCodeRecord(component, primaryName, api, componentIndex) {
    const framework = ['intact', 'react', 'vue3'][componentIndex % 3];
    const code = buildSampleCode(framework, primaryName, api);
    const label = framework === 'vue3' ? 'Vue3' : framework === 'react' ? 'React' : 'Intact';

    return toRecord(
        `请用 ${label} 写一个 ${component.title} 的最小可运行示例，尽量贴近业务页面。`,
        [
            `可以只引入 ${primaryName}，再按当前资料里存在的属性传值。`,
            '',
            `\`\`\`${framework === 'vue3' ? 'vue' : framework === 'react' ? 'tsx' : 'vdt'}`,
            code,
            '```',
        ].join('\n')
    );
}

function buildEnumRecord(component, enumProp) {
    const values = enumProp.prop.enum.map(value => `\`${value}\``).join('、');
    const defaultValue = enumProp.prop.default ? `默认值是 ${enumProp.prop.default}。` : '';

    return toRecord(
        `我想给 ${enumProp.componentName} 的 ${enumProp.prop.name} 传一个自定义字符串，是否可以？`,
        [
            `不建议传自定义字符串。${enumProp.componentName}.${enumProp.prop.name} 是枚举属性，只能使用：${values}。`,
            cleanDescription(enumProp.prop.description),
            defaultValue,
            `如果需求不在这些值里，应该在这些合法枚举中选择最接近的一个，而不是发明新的 ${enumProp.prop.name}。`,
        ].filter(Boolean).join('\n')
    );
}

function buildCorrectionRecord(component, primaryName, api) {
    const propNames = api.props.map(prop => prop.name);
    const replacement = propNames[0];
    const propsText = propNames.length ? propNames.slice(0, 8).map(name => `\`${name}\``).join('、') : '当前资料中的已知属性';

    return toRecord(
        `我写 ${component.title} 时想加一个文档里没看到的属性来控制行为，应该怎么处理？`,
        [
            `不要直接发明 ${primaryName} 的新属性。当前资料中 ${primaryName} 可用的属性包括 ${propsText}。`,
            replacement ? `如果要控制相关行为，优先使用 \`${replacement}\` 这类已知属性，或者按 demo 里的组合方式处理。` : '如果资料里没有对应属性，建议通过外层业务逻辑或已有 demo 组合实现。',
        ].join('\n')
    );
}

function buildCompositionRecord(component, componentNames, primaryName) {
    const names = componentNames.length ? componentNames : [primaryName];
    const imports = names.join(', ');
    const children = names.slice(1).map(name => `    <${name}>${name}</${name}>`).join('\n');
    const body = children || `    ${component.title}`;

    return toRecord(
        `这个 ${component.title} 场景里有多个相关组件时，应该怎么组合？`,
        [
            `按当前资料，优先围绕 ${names.map(name => `\`${name}\``).join('、')} 组合，不要引入资料外的 KPC 组件。`,
            '',
            '```vdt',
            `import {${imports}} from 'kpc';`,
            '',
            `<${primaryName}>`,
            body,
            `</${primaryName}>`,
            '```',
        ].join('\n')
    );
}

function buildDemoRecord(component, demo) {
    const code = (demo.codes || []).find(item => isUiCode(item.language));
    if (!code) {
        return toRecord(
            `有没有 ${component.title} 的业务示例可以参考？`,
            `${demo.title}：${cleanDescription(demo.description)}`
        );
    }

    return toRecord(
        `我想实现「${component.title} - ${demo.title}」这个效果，应该怎么写？`,
        [
            cleanDescription(demo.description),
            '',
            `\`\`\`${code.language}`,
            code.code,
            '```',
        ].filter(Boolean).join('\n')
    );
}

function buildSampleCode(framework, componentName, api) {
    const attrs = api.props.slice(0, 3).map(prop => formatAttr(framework, prop)).filter(Boolean).join(' ');
    const attrText = attrs ? ` ${attrs}` : '';

    if (framework === 'react') {
        return [
            `import {${componentName}} from '${PACKAGE_IMPORTS.react}';`,
            '',
            'export default function Demo() {',
            `    return <${componentName}${attrText}>业务内容</${componentName}>;`,
            '}',
        ].join('\n');
    }

    if (framework === 'vue3') {
        return [
            '<template>',
            `    <${componentName}${attrText}>业务内容</${componentName}>`,
            '</template>',
            '',
            '<script setup lang="ts">',
            `import {${componentName}} from '${PACKAGE_IMPORTS.vue3}';`,
            '</script>',
        ].join('\n');
    }

    return [
        `import {${componentName}} from '${PACKAGE_IMPORTS.intact}';`,
        '',
        `<${componentName}${attrText}>业务内容</${componentName}>`,
    ].join('\n');
}

function formatAttr(framework, prop) {
    const value = sampleValue(prop);
    if (value === undefined) return '';

    if (framework === 'vue3') {
        if (typeof value === 'string' && !(prop.enum && prop.enum.includes(value))) return `${prop.name}="${escapeAttr(value)}"`;
        return `:${prop.name}="${JSON.stringify(value).replace(/"/g, '\'')}"`;
    }

    if (typeof value === 'string') return `${prop.name}="${escapeAttr(value)}"`;
    return `${prop.name}={${JSON.stringify(value)}}`;
}

function sampleValue(prop) {
    const type = String(prop.type || '').toLowerCase();
    if (prop.enum && prop.enum.length) return prop.enum[0];
    if (type.includes('boolean')) return true;
    if (type.includes('number')) return 24;
    if (type.includes('string')) return `${prop.name}-value`;
    if (type.includes('array')) return [];
    if (type.includes('object')) return {};
    return undefined;
}

function findEnumProp(component) {
    for (const componentName of Object.keys(component.components || {})) {
        const api = component.components[componentName];
        const prop = (api.props || []).find(item => item.enum && item.enum.length);
        if (prop) return {componentName, prop};
    }
    return null;
}

function emptyApi() {
    return {
        props: [],
        events: [],
        methods: [],
        staticMethods: [],
        slots: [],
    };
}

function toRecord(user, assistant) {
    return {
        messages: [
            {role: 'system', content: SYSTEM_PROMPT},
            {role: 'user', content: user},
            {role: 'assistant', content: assistant},
        ],
    };
}

function isUiCode(language) {
    return ['vdt', 'jsx', 'tsx', 'js', 'ts', 'vue', 'html'].includes(language);
}

function cleanDescription(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

function escapeAttr(value) {
    return String(value).replace(/"/g, '&quot;');
}

function toPascalCase(value) {
    return String(value)
        .split(/[-_\s]+/)
        .filter(Boolean)
        .map(part => part.charAt(0).toUpperCase() + part.slice(1))
        .join('');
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

function writeJsonl(file, records) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, `${records.map(record => JSON.stringify(record)).join('\n')}\n`);
}

function relative(file) {
    return path.relative(root, file).replace(/\\/g, '/');
}

main();
