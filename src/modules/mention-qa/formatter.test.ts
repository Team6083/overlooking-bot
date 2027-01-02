import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    buildDetailsBlocks,
    buildReplyBlocks,
    markdownToSlackMrkdwn,
    markBlocksDetailsExpanded,
    markBlocksEscalated,
    sanitizeModelOutput,
    splitSlackSections,
    splitSummaryAndDetails,
    stripDuplicateDetailsHint,
    toSimplifiedCn,
    toTraditionalTw,
} from './formatter';

describe('mention-qa formatter', () => {
    it('strips Slack mention and broadcast tokens from model output while keeping links and code', () => {
        const input = '提醒 <!channel> <!here> <!everyone> <!subteam^S123|@team> <@U12345> <@W999|name>，詳情見 <https://example.com|連結> 與 `<@U000>` ```\n<!channel>\n```';
        const out = sanitizeModelOutput(input);
        assert.ok(!out.includes('<!channel> ') && !out.startsWith('提醒 <!channel>'));
        assert.ok(!out.includes('<!here>'));
        assert.ok(!out.includes('<!everyone>'));
        assert.ok(!out.includes('<!subteam^'));
        assert.ok(!out.includes('<@U12345>'));
        assert.ok(!out.includes('<@W999|name>'));
        assert.ok(out.includes('<https://example.com|連結>'));
        assert.ok(out.includes('`<@U000>`'));
        assert.ok(out.includes('```\n<!channel>\n```'));
    });

    it('converts Simplified Chinese to Taiwan Traditional Chinese and fixes engineering terminology', () => {
        const input = '打印机默认设置不支持网络服务器，检查打印板与万用表，参考官方文件与参数分段。';
        const out = toTraditionalTw(input);
        assert.match(out, /列印機/);
        assert.match(out, /預設設定/);
        assert.match(out, /不支援/);
        assert.match(out, /網路伺服器/);
        assert.match(out, /列印板/);
        assert.match(out, /三用電表/);
        assert.match(out, /官方文件/);
        assert.match(out, /參數分段/);
    });

    it('preserves code blocks, inline code, URLs, and Slack tokens during conversion', () => {
        const input = '打印機 `default_flow_ratio` 與 ```\n打印机参数\n``` https://example.com/打印机 <@U12345> <#C123|打印>';
        const out = toTraditionalTw(input);
        assert.ok(out.startsWith('列印機 '));
        assert.ok(out.includes('`default_flow_ratio`'));
        assert.ok(out.includes('```\n打印机参数\n```'));
        assert.ok(out.includes('https://example.com/打印机'));
        assert.ok(out.includes('<@U12345>'));
        assert.ok(out.includes('<#C123|打印>'));
    });

    it('converts Traditional Chinese back to Simplified Chinese for search', () => {
        assert.equal(toSimplifiedCn('預設網路設定'), '预设网路设定');
    });

    it('converts Markdown headings, bold text, and links into Slack mrkdwn', () => {
        const input = '## 檢查步驟\n\n請參考 [官方文件](https://docs.example.com/a) 並確認 **流量比例** 與 __溫度__。\n`[keep](https://x)`';
        const out = markdownToSlackMrkdwn(input);
        assert.equal(
            out,
            '*檢查步驟*\n\n請參考 <https://docs.example.com/a|官方文件> 並確認 *流量比例* 與 *溫度* 。\n`[keep](https://x)`',
        );
    });

    it('strips horizontal rules and spaces Slack bold spans near CJK or full-width punctuation without breaking math or bullets', () => {
        const input = [
            '第一段',
            '---',
            '***',
            '___',
            '「**確認連線正常**」',
            '裝置*無法完成認證*，通常',
            '* 項目一',
            '2*3 + 4*5',
            '```',
            '---',
            '```',
        ].join('\n');
        const out = markdownToSlackMrkdwn(input);
        assert.equal(
            out,
            [
                '第一段',
                '',
                '「 *確認連線正常* 」',
                '裝置 *無法完成認證* ，通常',
                '* 項目一',
                '2*3 + 4*5',
                '```',
                '---',
                '```',
            ].join('\n'),
        );
    });

    it('splits explicit summary/details delimiter and falls back when long', () => {
        const explicit = splitSummaryAndDetails('重點摘要\n\n===DETAILS===\n\n完整步驟與說明');
        assert.equal(explicit.summary, '重點摘要');
        assert.equal(explicit.details, '完整步驟與說明');

        const shortText = splitSummaryAndDetails('簡短回答');
        assert.equal(shortText.summary, '簡短回答');
        assert.equal(shortText.details, '');

        const longBody = `${'第一段說明。'.repeat(30)}\n\n${'第二段細節。'.repeat(120)}`;
        const fallback = splitSummaryAndDetails(longBody, 200);
        assert.match(fallback.summary, /查看詳細資訊/);
        assert.equal(fallback.details, longBody);

        const noFallback = splitSummaryAndDetails(longBody, 200, false);
        assert.equal(noFallback.summary, longBody);
        assert.equal(noFallback.details, '');

        const stripped = stripDuplicateDetailsHint('重點摘要\n\n_（完整內容請點下方「📖 查看詳細資訊」）_\n');
        assert.equal(stripped, '重點摘要');
    });

    it('splits long Slack sections under maxLen', () => {
        const text = Array.from({ length: 10 }, (_, i) => `段落 ${i}：${'內容'.repeat(30)}`).join('\n\n');
        const chunks = splitSlackSections(text, 200);
        assert.ok(chunks.length > 1);
        for (const chunk of chunks) {
            assert.ok(chunk.length <= 200);
        }
    });

    it('builds reply blocks with details, escalate, and deep-search buttons', () => {
        const blocks = buildReplyBlocks({
            answerText: '這是重點回答',
            citations: [
                { title: '團隊 SOP', url: 'https://wiki.cmsrobotics.org/sop', sourceType: 'team_wiki' },
                { title: 'Bambu Wiki', url: 'https://wiki.bambulab.com/x1', sourceType: 'official_doc' },
            ],
            channelId: 'C123',
            threadTs: '123.456',
            targetUserIds: ['U999'],
            hasDetails: true,
        });
        const actions = blocks.find((b) => b.type === 'actions');
        assert.ok(actions && actions.type === 'actions');
        const ids = actions.elements.map((el) => ('action_id' in el ? el.action_id : ''));
        assert.deepEqual(ids, ['mention_qa_show_details', 'mention_qa_escalate', 'mention_qa_deep_search']);

        const contextText = JSON.stringify(blocks.filter((b) => b.type === 'context'));
        assert.match(contextText, /團隊資料/);
        assert.match(contextText, /官方／外部資料/);
    });

    it('omits escalate button when directly mentioning bot or escalated', () => {
        const blocks = buildReplyBlocks({
            answerText: '回答',
            citations: [],
            channelId: 'C123',
            threadTs: '123.456',
            targetUserIds: ['U999'],
            isDirectBotMention: true,
            hasDetails: false,
        });
        const actions = blocks.find((b) => b.type === 'actions');
        assert.ok(actions && actions.type === 'actions');
        assert.deepEqual(
            actions.elements.map((el) => ('action_id' in el ? el.action_id : '')),
            ['mention_qa_deep_search'],
        );
    });

    it('builds details blocks and updates action blocks when expanded or escalated', () => {
        const details = buildDetailsBlocks('步驟 1：检查喷嘴', [
            { title: 'Bambu', url: 'https://wiki.bambulab.com/nozzle', sourceType: 'official_doc' },
        ]);
        assert.match(JSON.stringify(details), /\*📖 詳細資訊\*/);
        assert.match(JSON.stringify(details), /檢查噴嘴/);

        const reply = buildReplyBlocks({
            answerText: '摘要',
            citations: [],
            channelId: 'C1',
            threadTs: '1.1',
            targetUserIds: ['U2'],
            hasDetails: true,
        });
        const expanded = markBlocksDetailsExpanded(reply, 'U3');
        assert.ok(!JSON.stringify(expanded).includes('mention_qa_show_details'));
        assert.match(JSON.stringify(expanded), /詳細資訊已展開於下方/);

        const escalated = markBlocksEscalated(expanded, ['U2'], 'U3', '要求轉交');
        assert.ok(!JSON.stringify(escalated).includes('mention_qa_escalate'));
        assert.match(JSON.stringify(escalated), /通知 <@U2>/);
        assert.ok(JSON.stringify(escalated).includes('mention_qa_deep_search'));
    });

    it('strips inline duplicate details hint without trailing newlines', () => {
        const out = stripDuplicateDetailsHint('噴嘴清通。 _（完整內容請點下方「:book: 查看詳細資訊」）_');
        assert.equal(out, '噴嘴清通。');

        const middle = stripDuplicateDetailsHint('步驟完成。 _（完整內容請點下方「📖 查看詳細資訊」）_ 需要真人請點按鈕。');
        assert.equal(middle, '步驟完成。需要真人請點按鈕。');
    });

    it('expands squashed single-line headings, bullets, and numbered steps while preserving ranges, IDs, and decimals', () => {
        const squashed =
            '*結論：三個方法都不行。* 正確方案是*冷拔*，範圍是 *300°C* - *250°C*。 *重點：* - *300°C 燒 PLA 不可行*：官方疏通溫度是 *250°C*。 - *美工刀片不可伸入*：0.4mm 孔徑極薄。 - *WD-40 絕對禁止*：會冒煙起火。';
        const formatted = markdownToSlackMrkdwn(squashed);
        assert.equal(
            formatted,
            [
                '*結論：三個方法都不行。* 正確方案是 *冷拔* ，範圍是 *300°C* - *250°C* 。',
                '',
                '*重點：*',
                '• *300°C 燒 PLA 不可行：* 官方疏通溫度是 *250°C* 。',
                '• *美工刀片不可伸入：* 0.4mm 孔徑極薄。',
                '• *WD-40 絕對禁止：* 會冒煙起火。',
            ].join('\n'),
        );

        const numbered = '*現在立刻做* 1. *關機*：拔除 0.4mm 周邊電源。 2. *通風*：保持距離。';
        assert.equal(
            markdownToSlackMrkdwn(numbered),
            [
                '*現在立刻做*',
                '1. *關機：* 拔除 0.4mm 周邊電源。',
                '2. *通風：* 保持距離。',
            ].join('\n'),
        );
    });

    it('splits conclusion and key points into separate section blocks and strips inline hints', () => {
        const blocks = buildReplyBlocks({
            answerText: '*結論：三個方法都不行。* *重點：* - *300°C*：會碳化。 - *WD-40*：會起火。 _（完整內容請點下方「:book: 查看詳細資訊」）_',
            citations: [],
            channelId: 'C1',
            threadTs: '1.1',
            hasDetails: true,
        });
        const sections = blocks.filter((b) => b.type === 'section');
        assert.equal(sections.length, 2);
        assert.equal(sections[0].type === 'section' && sections[0].text?.text, '*結論：三個方法都不行。*');
        assert.equal(
            sections[1].type === 'section' && sections[1].text?.text,
            '*重點：*\n• *300°C：* 會碳化。\n• *WD-40：* 會起火。',
        );
        assert.ok(!JSON.stringify(sections).includes('完整內容請點下方'));
    });
});
