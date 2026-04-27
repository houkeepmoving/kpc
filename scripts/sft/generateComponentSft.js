#!/usr/bin/env node

const fs = require('fs');
const https = require('https');
const path = require('path');

const root = path.resolve(__dirname, '../..');
const defaultSpecPath = path.join(root, 'scripts/sft/output/component_spec.json');
const defaultDatasetPath = path.join(root, 'scripts/sft/output/component_sft_seed.jsonl');
const defaultPromptsPath = path.join(root, 'scripts/sft/output/component_teacher_prompts.jsonl');
const defaultGeneratedDatasetPath = path.join(root, 'scripts/sft/output/component_sft_generated.jsonl');
const defaultValidationReportPath = path.join(root, 'scripts/sft/output/component_sft_validation_report.json');

const SECTION_MAP = {
    '属性': 'props',
    '事件': 'events',
    '方法': 'methods',
    '静态方法': 'staticMethods',
    '扩展点': 'slots',
};

const TABLE_ITEM_NAME = {
    props: 'name',
    events: 'name',
    methods: 'name',
    staticMethods: 'name',
    slots: 'name',
};

async function main() {
    const {command, options} = parseArgs(process.argv.slice(2));

    if (command === 'prepare') {
        const out = path.resolve(root, options.out || defaultSpecPath);
        const spec = buildSpec();
        writeJson(out, spec);
        validateSpec(spec);
        printSummary('Prepared component spec', out, spec);
        return;
    }

    if (command === 'validate') {
        const specPath = path.resolve(root, options.spec || options.in || defaultSpecPath);
        const spec = readJson(specPath);
        const result = validateSpec(spec);
        console.log(`Validated ${result.components} components, ${result.demos} demos, ${result.items} API items from ${relative(specPath)}.`);
        return;
    }

    if (command === 'generate') {
        const specPath = path.resolve(root, options.spec || options.in || defaultSpecPath);
        const out = path.resolve(root, options.out || defaultDatasetPath);
        const spec = fs.existsSync(specPath) ? readJson(specPath) : buildSpec();
        validateSpec(spec);
        const records = generateSeedDataset(spec, {
            framework: options.framework || 'intact',
            maxDemosPerComponent: Number(options.maxDemosPerComponent || 6),
        });
        writeJsonl(out, records);
        console.log(`Generated ${records.length} seed SFT records at ${relative(out)}.`);
        return;
    }

    if (command === 'prompt') {
        const specPath = path.resolve(root, options.spec || options.in || defaultSpecPath);
        const out = path.resolve(root, options.out || defaultPromptsPath);
        const spec = fs.existsSync(specPath) ? readJson(specPath) : buildSpec();
        validateSpec(spec);
        const prompts = generateTeacherPrompts(spec, {
            recordsPerPrompt: Number(options.recordsPerPrompt || 12),
            maxDemosPerComponent: Number(options.maxDemosPerComponent || 4),
            maxCodeChars: Number(options.maxCodeChars || 1200),
            maxDescriptionChars: Number(options.maxDescriptionChars || 500),
            maxPromptChars: Number(options.maxPromptChars || 24000),
        });
        writeJsonl(out, prompts);
        console.log(`Generated ${prompts.length} teacher prompts at ${relative(out)}.`);
        return;
    }

    if (command === 'validate-dataset') {
        const specPath = path.resolve(root, options.spec || defaultSpecPath);
        const datasetPath = path.resolve(root, options.dataset || options.in || defaultDatasetPath);
        const out = path.resolve(root, options.out || defaultValidationReportPath);
        const spec = readJson(specPath);
        validateSpec(spec);
        const report = validateDataset(readJsonl(datasetPath), spec);
        writeJson(out, report);
        printDatasetValidation(report, out);
        if (report.summary.errorCount) process.exit(1);
        return;
    }

    if (command === 'synthesize') {
        const specPath = path.resolve(root, options.spec || defaultSpecPath);
        const promptsPath = path.resolve(root, options.prompts || options.in || defaultPromptsPath);
        const out = path.resolve(root, options.out || defaultGeneratedDatasetPath);
        const reportPath = path.resolve(root, options.report || defaultValidationReportPath);
        const spec = readJson(specPath);
        validateSpec(spec);
        const records = await synthesizeDataset(readJsonl(promptsPath), {
            model: options.model || process.env.OPENAI_MODEL || 'gpt-5.5',
            apiKey: process.env.OPENAI_API_KEY,
            baseURL: options.baseURL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
            limit: options.limit === undefined ? undefined : Number(options.limit),
            offset: Number(options.offset || 0),
            maxOutputTokens: Number(options.maxOutputTokens || process.env.OPENAI_MAX_OUTPUT_TOKENS || 12000),
            dryRun: Boolean(options.dryRun),
        });

        if (!options.dryRun) {
            writeJsonl(out, records);
            const report = validateDataset(records, spec);
            writeJson(reportPath, report);
            console.log(`Synthesized ${records.length} SFT records at ${relative(out)}.`);
            printDatasetValidation(report, reportPath);
            if (report.summary.errorCount) process.exit(1);
        }
        return;
    }

    printHelp(command);
    process.exit(command ? 1 : 0);
}

function parseArgs(args) {
    const command = args[0];
    const options = {};

    for (let i = 1; i < args.length; i++) {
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

    return {command, options};
}

function buildSpec() {
    const componentsDir = path.join(root, 'components');
    const indexFiles = listFiles(componentsDir)
        .filter(file => path.basename(file) === 'index.md')
        .sort((a, b) => a.localeCompare(b));

    const components = indexFiles.map(parseComponent).filter(Boolean);

    return {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        source: {
            componentsDir: 'components',
            componentCount: components.length,
            note: 'Generated from components/*/index.md and components/*/demos/*.md.',
        },
        packageImports: {
            intact: 'kpc',
            vue3: '@king-design/vue',
            vue2: '@king-design/vue-legacy',
            react: '@king-design/react',
        },
        components,
    };
}

function parseComponent(indexFile) {
    const componentDir = path.dirname(indexFile);
    const id = path.basename(componentDir);
    const raw = readFile(indexFile);
    const {metadata, body} = parseFrontMatter(raw);
    const component = {
        id,
        title: metadata.title || toPascalCase(id),
        category: metadata.category || '',
        order: metadata.order === undefined ? null : metadata.order,
        path: relative(indexFile),
        components: {},
        demos: parseDemos(componentDir),
    };

    parseApiTables(body, component, toPascalCase(id));

    return component;
}

function parseApiTables(markdown, component, defaultComponentName) {
    const lines = markdown.split(/\r?\n/);
    let currentSection = null;
    let currentComponentName = defaultComponentName;
    let tableBuffer = [];

    const flushTable = () => {
        if (!tableBuffer.length || !currentSection) {
            tableBuffer = [];
            return;
        }

        const table = parseTable(tableBuffer);
        tableBuffer = [];
        if (!table || !table.rows.length) return;

        const targetName = currentComponentName || defaultComponentName;
        const target = ensureApiComponent(component, targetName);
        const section = target[currentSection];
        const normalized = normalizeRows(currentSection, table);
        normalized.forEach(item => section.push(item));
    };

    lines.forEach((line, index) => {
        const heading = parseHeading(line);

        if (heading) {
            flushTable();
            if (heading.level === 1) {
                currentSection = SECTION_MAP[heading.text] || null;
                currentComponentName = defaultComponentName;
            } else if (heading.level === 2 && currentSection) {
                currentComponentName = heading.text.trim() || defaultComponentName;
            }
            return;
        }

        if (isTableLine(line)) {
            tableBuffer.push({line, lineNumber: index + 1});
            return;
        }

        flushTable();
    });

    flushTable();
}

function parseDemos(componentDir) {
    const demosDir = path.join(componentDir, 'demos');
    if (!fs.existsSync(demosDir)) return [];

    return listFiles(demosDir)
        .filter(file => file.endsWith('.md'))
        .sort((a, b) => a.localeCompare(b))
        .map(file => {
            const raw = readFile(file);
            const {metadata, body} = parseFrontMatter(raw);
            return {
                title: metadata.title || path.basename(file, '.md'),
                order: metadata.order === undefined ? null : metadata.order,
                path: relative(file),
                description: extractDescription(body),
                codes: extractCodeBlocks(body),
            };
        })
        .sort((a, b) => {
            if (a.order === null && b.order === null) return a.path.localeCompare(b.path);
            if (a.order === null) return 1;
            if (b.order === null) return -1;
            return Number(a.order) - Number(b.order) || a.path.localeCompare(b.path);
        });
}

function ensureApiComponent(component, name) {
    if (!component.components[name]) {
        component.components[name] = {
            props: [],
            events: [],
            methods: [],
            staticMethods: [],
            slots: [],
        };
    }
    return component.components[name];
}

function normalizeRows(section, table) {
    return table.rows.map(row => {
        const item = {
            sourceLine: row.lineNumber,
            [TABLE_ITEM_NAME[section]]: cleanCell(row.cells[0] || ''),
            description: cleanCell(row.cells[1] || ''),
        };

        if (section === 'props') {
            item.type = cleanType(row.cells[2] || '');
            item.default = cleanCell(row.cells[3] || '');
            item.enum = extractEnumValues(item.type);
        } else if (section === 'events') {
            item.params = cleanType(row.cells[2] || '');
        } else if (section === 'methods' || section === 'staticMethods') {
            item.params = cleanType(row.cells[2] || '');
            item.returns = cleanType(row.cells[3] || '');
        } else if (section === 'slots') {
            item.params = cleanType(row.cells[2] || '');
        }

        return item;
    }).filter(item => item.name);
}

function parseTable(buffer) {
    if (buffer.length < 2) return null;

    const rows = buffer
        .map(({line, lineNumber}) => ({
            cells: splitTableRow(line).map(cleanCell),
            lineNumber,
        }))
        .filter(row => row.cells.length > 1);

    if (rows.length < 2 || !isSeparatorRow(rows[1].cells)) return null;

    return {
        headers: rows[0].cells,
        rows: rows.slice(2),
    };
}

function splitTableRow(line) {
    const cells = [];
    let current = '';
    let escaped = false;
    let start = 0;
    let end = line.length;

    while (start < end && /\s/.test(line[start])) start++;
    while (end > start && /\s/.test(line[end - 1])) end--;
    if (line[start] === '|') start++;
    if (line[end - 1] === '|') end--;

    for (let i = start; i < end; i++) {
        const char = line[i];
        if (char === '\\' && !escaped) {
            escaped = true;
            current += char;
            continue;
        }
        if (char === '|' && !escaped) {
            cells.push(current.trim());
            current = '';
            continue;
        }
        escaped = false;
        current += char;
    }

    cells.push(current.trim());
    return cells;
}

function isSeparatorRow(cells) {
    return cells.every(cell => /^:?-{3,}:?$/.test(cell.trim()));
}

function isTableLine(line) {
    return /^\s*\|.*\|\s*$/.test(line);
}

function parseHeading(line) {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (!match) return null;

    return {
        level: match[1].length,
        text: stripMarkdown(match[2]).trim(),
    };
}

function parseFrontMatter(raw) {
    const match = /^---\s*[\r\n]+([\s\S]*?)[\r\n]+---\s*[\r\n]*/.exec(raw);
    if (!match) return {metadata: {}, body: raw};

    return {
        metadata: parseYamlSubset(match[1]),
        body: raw.slice(match[0].length),
    };
}

function parseYamlSubset(raw) {
    const metadata = {};
    raw.split(/\r?\n/).forEach(line => {
        const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
        if (!match) return;

        const key = match[1];
        let value = match[2].trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        } else if (/^-?\d+(\.\d+)?$/.test(value)) {
            value = Number(value);
        } else if (value === 'true' || value === 'false') {
            value = value === 'true';
        }
        metadata[key] = value;
    });
    return metadata;
}

function extractDescription(markdown) {
    const withoutCode = markdown.replace(/```[\s\S]*?```/g, '');
    const text = stripMarkdown(withoutCode)
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .join('\n');

    return text.slice(0, 1000);
}

function extractCodeBlocks(markdown) {
    const blocks = [];
    const reg = /```([^\n\r]*)[\r\n]+([\s\S]*?)```/g;
    let match;

    while ((match = reg.exec(markdown))) {
        const language = (match[1] || '').trim() || 'text';
        const code = match[2].replace(/\s+$/, '');
        blocks.push({language, code});
    }

    return blocks;
}

function cleanCell(value) {
    return decodeEntities(stripHtml(value || ''))
        .replace(/\\\|/g, '|')
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanType(value) {
    return cleanCell(value)
        .replace(/`/g, '')
        .trim();
}

function stripHtml(value) {
    return value
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/?code>/gi, '`')
        .replace(/<[^>]+>/g, '');
}

function stripMarkdown(value) {
    return String(value || '')
        .replace(/!\[[^\]]*]\([^)]+\)/g, '')
        .replace(/\[([^\]]+)]\([^)]+\)/g, '$1')
        .replace(/[*_~#>`]/g, '');
}

function decodeEntities(value) {
    return String(value || '')
        .replace(/&#124;?/g, '|')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&nbsp;/g, ' ');
}

function extractEnumValues(type) {
    const values = [];
    const reg = /"([^"]+)"|'([^']+)'/g;
    let match;

    while ((match = reg.exec(type))) {
        values.push((match[1] || match[2]).trim());
    }

    return values.length ? Array.from(new Set(values)) : undefined;
}

function validateSpec(spec) {
    if (!spec || !Array.isArray(spec.components)) {
        throw new Error('Invalid component spec: missing components array.');
    }

    let demos = 0;
    let items = 0;
    const errors = [];

    spec.components.forEach(component => {
        if (!component.id || !component.path) {
            errors.push(`Component is missing id/path: ${JSON.stringify(component).slice(0, 120)}`);
        }

        if (!component.components || !Object.keys(component.components).length) {
            errors.push(`${component.id} has no parsed API sections.`);
        }

        Object.keys(component.components || {}).forEach(name => {
            const api = component.components[name];
            ['props', 'events', 'methods', 'staticMethods', 'slots'].forEach(section => {
                if (!Array.isArray(api[section])) {
                    errors.push(`${component.id}.${name}.${section} is not an array.`);
                    return;
                }
                items += api[section].length;
            });
        });

        demos += Array.isArray(component.demos) ? component.demos.length : 0;
    });

    if (errors.length) {
        throw new Error(errors.slice(0, 20).join('\n'));
    }

    return {components: spec.components.length, demos, items};
}

function generateSeedDataset(spec, options) {
    const records = [];
    const framework = options.framework;
    const importName = spec.packageImports[framework] || spec.packageImports.intact;

    spec.components.forEach(component => {
        const componentNames = Object.keys(component.components);
        const primaryName = componentNames[0] || toPascalCase(component.id);
        const primaryApi = component.components[primaryName];

        if (primaryApi) {
            const props = primaryApi.props.slice(0, 12);
            records.push(toRecord(
                `KPC 的 ${primaryName} 组件支持哪些常用属性？`,
                [
                    `${primaryName} 的常用属性包括：`,
                    ...props.map(prop => {
                        const type = prop.type ? `，类型：${prop.type}` : '';
                        const defaultValue = prop.default ? `，默认值：${prop.default}` : '';
                        return `- ${prop.name}：${prop.description}${type}${defaultValue}`;
                    }),
                    '',
                    `使用时从 \`${importName}\` 引入 \`${primaryName}\`。`,
                ].join('\n')
            ));

            primaryApi.props
                .filter(prop => prop.enum && prop.enum.length)
                .slice(0, 6)
                .forEach(prop => {
                    records.push(toRecord(
                        `KPC ${primaryName} 的 ${prop.name} 可以取哪些值？`,
                        [
                            `\`${primaryName}.${prop.name}\` 可取：${prop.enum.map(value => `\`${value}\``).join('、')}。`,
                            prop.description ? `${prop.description}。` : '',
                            prop.default ? `默认值是 \`${prop.default}\`。` : '',
                        ].filter(Boolean).join('\n')
                    ));
                });
        }

        component.demos
            .filter(demo => demo.codes.some(code => isUiCode(code.language)))
            .slice(0, options.maxDemosPerComponent)
            .forEach(demo => {
                const code = demo.codes.find(item => isUiCode(item.language));
                records.push(toRecord(
                    `用 KPC 实现「${component.title} - ${demo.title}」的示例。`,
                    [
                        demo.description ? `${demo.description}\n` : '',
                        `可以参考下面的 ${code.language} 示例：`,
                        '',
                        `\`\`\`${code.language}`,
                        code.code,
                        '```',
                    ].filter(Boolean).join('\n')
                ));
            });
    });

    return records;
}

function generateTeacherPrompts(spec, options) {
    return spec.components.map(component => {
        const compactSpec = compactComponentSpec(component, options);
        return {
            meta: {
                componentId: component.id,
                title: component.title,
                sourcePath: component.path,
                recordsPerPrompt: options.recordsPerPrompt,
            },
            messages: [
                {
                    role: 'system',
                    content: [
                        '你是 KPC 组件库训练数据生成器。',
                        '你的任务是基于输入的组件 API 和 demo，生成多样化、可微调的 SFT JSONL 数据。',
                        '必须只使用输入中存在的组件、属性、事件、方法、插槽和枚举值。',
                        '不要发明 API；如果用户需求中暗含不存在的 API，assistant 应指出并给出可用替代方案。',
                    ].join('\n'),
                },
                {
                    role: 'user',
                    content: buildTeacherPrompt(compactSpec, spec.packageImports, options),
                },
            ],
        };
    });
}

function compactComponentSpec(component, options) {
    const compact = {
        id: component.id,
        title: component.title,
        path: component.path,
        components: {},
        demos: component.demos.slice(0, options.maxDemosPerComponent).map(demo => ({
            title: demo.title,
            description: truncateText(demo.description, options.maxDescriptionChars),
            codes: demo.codes
                .filter(code => isUiCode(code.language))
                .slice(0, 2)
                .map(code => ({
                    language: code.language,
                    code: truncateText(code.code, options.maxCodeChars),
                })),
        })),
    };

    Object.keys(component.components).forEach(name => {
        const api = component.components[name];
        compact.components[name] = {
            props: api.props.map(prop => ({
                name: prop.name,
                description: prop.description,
                type: prop.type,
                default: prop.default,
                enum: prop.enum,
            })),
            events: api.events.map(event => ({
                name: event.name,
                description: event.description,
                params: event.params,
            })),
            methods: api.methods.map(method => ({
                name: method.name,
                description: method.description,
                params: method.params,
                returns: method.returns,
            })),
            staticMethods: api.staticMethods.map(method => ({
                name: method.name,
                description: method.description,
                params: method.params,
                returns: method.returns,
            })),
            slots: api.slots.map(slot => ({
                name: slot.name,
                description: slot.description,
                params: slot.params,
            })),
        };
    });

    return fitPromptBudget(compact, options);
}

function buildTeacherPrompt(component, packageImports, options) {
    return [
        `请基于下面的 KPC 组件资料生成 ${options.recordsPerPrompt} 条 SFT 训练样本。`,
        '',
        '输出要求：',
        '- 只输出 JSONL，一行一个对象，不要 Markdown 包裹。',
        '- 每行对象格式必须是 {"messages":[{"role":"system","content":"..."},{"role":"user","content":"..."},{"role":"assistant","content":"..."}]}。',
        '- system 固定写：你是熟悉 KPC 组件库的前端助手。只能使用已知 KPC API，不要发明组件、属性、事件或枚举值。',
        '- user 要像真实业务需求，不要只问“有哪些属性”。',
        '- assistant 要给可运行方向的代码或明确修正建议。',
        '- 代码场景要覆盖 Intact/React/Vue3，但单条样本里不要混用框架。',
        '- 包名必须使用 packageImports 中的值。',
        '- 至少包含：API 问答、需求转代码、错误修正、多组件组合建议、枚举值约束说明。',
        '- 属性值为枚举时，只能使用 enum 中列出的值。',
        '',
        'packageImports:',
        JSON.stringify(packageImports, null, 2),
        '',
        'componentSpec:',
        JSON.stringify(component, null, 2),
    ].join('\n');
}

function fitPromptBudget(component, options) {
    let compact = component;
    let chars = JSON.stringify(compact).length;

    while (chars > options.maxPromptChars && compact.demos.length > 1) {
        compact = {
            ...compact,
            demos: compact.demos.slice(0, -1),
        };
        chars = JSON.stringify(compact).length;
    }

    if (chars > options.maxPromptChars) {
        compact = {
            ...compact,
            demos: compact.demos.map(demo => ({
                ...demo,
                description: truncateText(demo.description, Math.min(options.maxDescriptionChars, 240)),
                codes: demo.codes.map(code => ({
                    ...code,
                    code: truncateText(code.code, Math.min(options.maxCodeChars, 600)),
                })),
            })),
        };
    }

    return compact;
}

function validateDataset(records, spec) {
    const apiIndex = buildApiIndex(spec);
    const errors = [];
    const warnings = [];

    records.forEach((record, index) => {
        const location = `record ${index + 1}`;
        const messages = Array.isArray(record.messages) ? record.messages : [];
        const assistant = messages.filter(message => message.role === 'assistant').map(message => message.content).join('\n');
        const content = assistant || record.completion || record.output || '';

        if (!messages.length && !content) {
            errors.push({location, type: 'invalid_record', message: 'Missing messages or completion content.'});
            return;
        }

        validateCodeBlocks(content, apiIndex, location, errors, warnings);
    });

    return {
        summary: {
            records: records.length,
            errorCount: errors.length,
            warningCount: warnings.length,
        },
        errors,
        warnings,
    };
}

function buildApiIndex(spec) {
    const components = {};
    const imports = new Set();
    const knownImports = new Set();
    Object.values(spec.packageImports || {}).forEach(name => imports.add(name));

    spec.components.forEach(group => {
        Object.keys(group.components).forEach(name => {
            const api = group.components[name];
            const current = components[name] || {
                groupId: group.id,
                props: new Set(),
                events: new Set(),
                slots: new Set(),
                enumProps: {},
            };

            api.props.forEach(prop => {
                current.props.add(prop.name);
                if (prop.enum && prop.enum.length) {
                    if (!current.enumProps[prop.name]) current.enumProps[prop.name] = new Set();
                    prop.enum.flatMap(value => {
                        const deprecatedIndex = value.indexOf('@deprecated');
                        if (deprecatedIndex === -1) return [value];
                        return [value, value.slice(0, deprecatedIndex)];
                    }).forEach(value => current.enumProps[prop.name].add(value));
                }
            });
            api.events.forEach(event => current.events.add(event.name));
            api.slots.forEach(slot => current.slots.add(slot.name));

            knownImports.add(name);
            components[name] = current;
        });

        group.demos.forEach(demo => {
            demo.codes.forEach(code => {
                collectKpcImportNames(code.code, imports).forEach(name => knownImports.add(name));
            });
        });
    });

    return {
        imports,
        knownImports,
        componentNames: new Set(Object.keys(components)),
        components,
    };
}

function validateImports(content, apiIndex, location, errors) {
    const importReg = /import\s*\{([^}]+)}\s*from\s*['"]([^'"]+)['"]/g;
    let match;

    while ((match = importReg.exec(content))) {
        const source = match[2];
        if (!apiIndex.imports.has(source)) continue;

        splitImportNames(match[1]).forEach(name => {
            if (!apiIndex.knownImports.has(name)) {
                errors.push({
                    location,
                    type: 'unknown_component_import',
                    message: `Unknown KPC component import "${name}" from "${source}".`,
                });
            }
        });
    }
}

function validateCodeBlocks(content, apiIndex, location, errors, warnings) {
    extractCodeBlocks(content).forEach((block, blockIndex) => {
        validateImports(block.code, apiIndex, `${location}, code block ${blockIndex + 1}`, errors);

        const importedComponents = extractImportedKpcComponents(block.code, apiIndex);
        const targetComponents = importedComponents.size ? importedComponents : apiIndex.componentNames;
        const tags = extractComponentTags(block.code, targetComponents);

        tags.forEach(tag => {
            const api = apiIndex.components[tag.name];
            if (!api) {
                errors.push({
                    location: `${location}, code block ${blockIndex + 1}`,
                    type: 'unknown_component_tag',
                    message: `Unknown KPC component tag <${tag.name}>.`,
                });
                return;
            }

            tag.attrs.forEach(attr => {
                if (isAllowedAttr(attr.name)) return;

                const normalized = normalizeAttrName(attr.name);
                if (api.props.has(normalized)) {
                    validateEnumAttr(api, normalized, attr.value, `${location}, code block ${blockIndex + 1}`, errors);
                    return;
                }

                if (isEventAttr(attr.name, api.events)) return;
                if (isSlotAttr(attr.name, api.slots)) return;

                warnings.push({
                    location: `${location}, code block ${blockIndex + 1}`,
                    type: 'unknown_attr',
                    message: `Could not match attribute "${attr.name}" on <${tag.name}> to a known prop/event/slot.`,
                });
            });
        });
    });
}

function splitImportNames(raw) {
    return raw.split(',')
        .map(part => part.trim())
        .filter(Boolean)
        .map(part => part.split(/\s+as\s+/)[1] || part.split(/\s+as\s+/)[0])
        .map(part => part.trim())
        .filter(Boolean);
}

function collectKpcImportNames(code, imports) {
    const names = new Set();
    const importReg = /import\s*\{([^}]+)}\s*from\s*['"]([^'"]+)['"]/g;
    let match;

    while ((match = importReg.exec(code))) {
        if (!imports.has(match[2])) continue;
        splitImportNames(match[1]).forEach(name => names.add(name));
    }

    return names;
}

function extractImportedKpcComponents(code, apiIndex) {
    const components = new Set();
    const importReg = /import\s*\{([^}]+)}\s*from\s*['"]([^'"]+)['"]/g;
    let match;

    while ((match = importReg.exec(code))) {
        if (!apiIndex.imports.has(match[2])) continue;

        splitImportNames(match[1]).forEach(name => {
            if (apiIndex.componentNames.has(name)) components.add(name);
        });
    }

    return components;
}

function extractComponentTags(code, componentNames) {
    const tags = [];
    const tagReg = /<([A-Z][A-Za-z0-9]*)(\s[^<>]*?)?(?:\/?>)/g;
    let match;

    while ((match = tagReg.exec(code))) {
        const name = match[1];
        if (!componentNames.has(name)) continue;

        tags.push({
            name,
            attrs: extractAttrs(match[2] || ''),
        });
    }

    return tags;
}

function extractAttrs(raw) {
    const attrs = [];
    const attrReg = /(?:^|\s)([:@A-Za-z_][:@A-Za-z0-9_.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)}|\S+))?/g;
    let match;

    while ((match = attrReg.exec(raw))) {
        attrs.push({
            name: match[1],
            value: match[2] || match[3] || match[4] || '',
        });
    }

    return attrs;
}

function normalizeAttrName(name) {
    return name
        .replace(/^:/, '')
        .replace(/^v-bind:/, '')
        .replace(/-([a-z])/g, (_, char) => char.toUpperCase());
}

function isAllowedAttr(name) {
    if (name === 'key' || name === 'ref' || name === 'class' || name === 'className' || name === 'style') return true;
    if (name === 'id' || name === 'title' || name === 'children') return true;
    if (name === 'v-model' || name.startsWith('v-model:')) return true;
    if (name.startsWith('data-') || name.startsWith('aria-')) return true;
    if (name.startsWith('v-') && !name.startsWith('v-bind:') && !name.startsWith('v-model')) return true;
    return false;
}

function isEventAttr(name, events) {
    if (name === 'ev-click' || name === '@click') return true;

    const eventName = name
        .replace(/^@/, '')
        .replace(/^ev-/, '')
        .replace(/^on/, '')
        .replace(/^[A-Z]/, char => char.toLowerCase());
    return events.has(eventName);
}

function isSlotAttr(name, slots) {
    const slotName = name.replace(/^#/, '').replace(/^v-slot:/, '');
    return slots.has(slotName);
}

function validateEnumAttr(api, propName, value, location, errors) {
    const allowed = api.enumProps[propName];
    if (!allowed || !value || /[{}]/.test(value)) return;

    const normalized = value.trim();
    if (!/^[-\w@]+$/.test(normalized)) return;
    if (allowed.has(normalized)) return;

    errors.push({
        location,
        type: 'invalid_enum_value',
        message: `Invalid enum value "${normalized}" for prop "${propName}". Allowed: ${Array.from(allowed).join(', ')}.`,
    });
}

function printDatasetValidation(report, out) {
    console.log(`Validated dataset, report written to ${relative(out)}.`);
    console.log(`Records: ${report.summary.records}`);
    console.log(`Errors: ${report.summary.errorCount}`);
    console.log(`Warnings: ${report.summary.warningCount}`);
}

async function synthesizeDataset(prompts, options) {
    const selected = prompts.slice(options.offset, options.limit === undefined ? undefined : options.offset + options.limit);

    if (options.dryRun) {
        console.log(`Dry run: would synthesize ${selected.length} prompts with model ${options.model}.`);
        console.log(`Input prompts: ${prompts.length}, offset: ${options.offset}, limit: ${options.limit === undefined ? 'all' : options.limit}.`);
        return [];
    }

    if (!options.apiKey) {
        throw new Error('Missing OPENAI_API_KEY. Set it before running synthesize.');
    }

    const records = [];

    for (let index = 0; index < selected.length; index++) {
        const prompt = selected[index];
        const absoluteIndex = options.offset + index + 1;
        const label = prompt.meta ? `${prompt.meta.componentId} (${absoluteIndex}/${prompts.length})` : `${absoluteIndex}/${prompts.length}`;
        process.stderr.write(`Synthesizing ${label}...\n`);

        const text = await callOpenAIResponses(prompt.messages, options);
        const parsed = parseGeneratedJsonl(text, `prompt ${absoluteIndex}`);
        records.push(...parsed);
    }

    return records;
}

function callOpenAIResponses(messages, options) {
    const system = messages.find(message => message.role === 'system');
    const userMessages = messages.filter(message => message.role !== 'system');
    const body = {
        model: options.model,
        instructions: system ? system.content : undefined,
        input: userMessages.map(message => ({
            role: message.role,
            content: message.content,
        })),
        max_output_tokens: options.maxOutputTokens,
    };

    return postJson(`${options.baseURL.replace(/\/$/, '')}/responses`, body, options.apiKey)
        .then(extractResponseText);
}

function postJson(urlString, body, apiKey) {
    return new Promise((resolve, reject) => {
        const url = new URL(urlString);
        const data = JSON.stringify(body);
        const request = https.request({
            method: 'POST',
            hostname: url.hostname,
            path: `${url.pathname}${url.search}`,
            port: url.port || 443,
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(data),
            },
        }, response => {
            let raw = '';
            response.setEncoding('utf8');
            response.on('data', chunk => {
                raw += chunk;
            });
            response.on('end', () => {
                let json;
                try {
                    json = raw ? JSON.parse(raw) : {};
                } catch (error) {
                    reject(new Error(`OpenAI API returned non-JSON response (${response.statusCode}): ${raw.slice(0, 500)}`));
                    return;
                }

                if (response.statusCode < 200 || response.statusCode >= 300) {
                    reject(new Error(`OpenAI API error ${response.statusCode}: ${JSON.stringify(json).slice(0, 1000)}`));
                    return;
                }

                resolve(json);
            });
        });

        request.on('error', reject);
        request.write(data);
        request.end();
    });
}

function extractResponseText(response) {
    if (response.output_text) return response.output_text;

    const parts = [];
    (response.output || []).forEach(item => {
        (item.content || []).forEach(content => {
            if (content.text) parts.push(content.text);
        });
    });

    const text = parts.join('\n').trim();
    if (!text) {
        throw new Error(`OpenAI response did not contain output text: ${JSON.stringify(response).slice(0, 1000)}`);
    }

    return text;
}

function parseGeneratedJsonl(text, label) {
    const normalized = stripCodeFence(text.trim());
    return normalized
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map((line, index) => {
            try {
                return JSON.parse(line);
            } catch (error) {
                throw new Error(`Invalid generated JSONL from ${label}, line ${index + 1}\n${error.message}\n${line.slice(0, 500)}`);
            }
        });
}

function stripCodeFence(text) {
    const match = /^```(?:jsonl|json)?\s*[\r\n]+([\s\S]*?)[\r\n]+```\s*$/.exec(text);
    return match ? match[1].trim() : text;
}

function truncateText(text, maxChars) {
    const value = String(text || '');
    if (!maxChars || value.length <= maxChars) return value;
    return `${value.slice(0, maxChars).trim()}\n...<truncated>`;
}

function isUiCode(language) {
    return ['vdt', 'jsx', 'tsx', 'js', 'ts', 'vue', 'html'].includes(language);
}

function toRecord(user, assistant) {
    return {
        messages: [
            {
                role: 'system',
                content: '你是熟悉 KPC 组件库的前端助手。只能使用已知 KPC API，不要发明组件、属性、事件或枚举值。',
            },
            {role: 'user', content: user},
            {role: 'assistant', content: assistant},
        ],
    };
}

function listFiles(dir) {
    if (!fs.existsSync(dir)) return [];

    return fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) return listFiles(fullPath);
        if (entry.isFile()) return [fullPath];
        return [];
    });
}

function readFile(file) {
    return fs.readFileSync(file, 'utf8');
}

function readJson(file) {
    return JSON.parse(readFile(file));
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

function writeJson(file, data) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

function writeJsonl(file, records) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, `${records.map(record => JSON.stringify(record)).join('\n')}\n`);
}

function printSummary(message, out, spec) {
    const result = validateSpec(spec);
    console.log(`${message}: ${relative(out)}`);
    console.log(`Components: ${result.components}`);
    console.log(`Demos: ${result.demos}`);
    console.log(`API items: ${result.items}`);
}

function printHelp(command) {
    if (command) console.error(`Unknown command: ${command}`);
    console.log(`Usage:
  node scripts/sft/generateComponentSft.js prepare [--out scripts/sft/output/component_spec.json]
  node scripts/sft/generateComponentSft.js validate [--spec scripts/sft/output/component_spec.json]
  node scripts/sft/generateComponentSft.js generate [--spec scripts/sft/output/component_spec.json] [--out scripts/sft/output/component_sft_seed.jsonl]
  node scripts/sft/generateComponentSft.js prompt [--spec scripts/sft/output/component_spec.json] [--out scripts/sft/output/component_teacher_prompts.jsonl] [--maxPromptChars 24000]
  node scripts/sft/generateComponentSft.js synthesize [--prompts scripts/sft/output/component_teacher_prompts.jsonl] [--out scripts/sft/output/component_sft_generated.jsonl] [--model gpt-5.5]
  node scripts/sft/generateComponentSft.js validate-dataset [--spec scripts/sft/output/component_spec.json] [--dataset scripts/sft/output/component_sft_seed.jsonl]
`);
}

function toPascalCase(value) {
    return String(value)
        .split(/[-_\s]+/)
        .filter(Boolean)
        .map(part => part.charAt(0).toUpperCase() + part.slice(1))
        .join('');
}

function relative(file) {
    return path.relative(root, file).replace(/\\/g, '/');
}

main().catch(error => {
    console.error(error.stack || error.message);
    process.exit(1);
});
