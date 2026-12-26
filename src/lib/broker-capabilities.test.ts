import { describe, expect, it } from 'vitest';
import {
    AUTOMATION_UNAVAILABLE, brokerCapabilities, panelLimitation, panelUnavailable,
    type BrokerCapabilities, type CapabilityInfo,
} from './broker-capabilities';

type Row = [label: string, info: CapabilityInfo | undefined, expected: Partial<BrokerCapabilities>];

const FUBON = { broker: 'fubon' } as const;
const NO_AUTOMATION = { automationBlock: AUTOMATION_UNAVAILABLE, brokerExits: true };

// 前兩列（無 /info、Shioaji 模擬）列出全部欄位；其餘列只斷言與該情境相關的欄位。
const table: Row[] = [
    ['尚未取得 /info', undefined, {
        mode: undefined, automationBlock: null, brokerExits: false, nativePanels: false, brokerWrites: false,
        syntheticData: false, manualConfirmForced: true, clickNoConfirm: false, localPaperCosts: false,
        accountLedger: 'broker-api', tradingConnected: true, unsignedAccountsTradable: false,
        simulatedYdUnitUnverified: false, warrantCatalog: true, continuousAliases: true, serverMonitor: true,
        nativeMarketData: false, serverKeyStore: false,
        creditOrders: true, daytradeShortOrders: true, marketRodOrders: true, optionOrders: true, stockQtyChange: true,
    }],
    ['Shioaji 模擬', { simulation: true }, {
        mode: undefined, automationBlock: null, brokerExits: false, nativePanels: false, brokerWrites: false,
        syntheticData: false, manualConfirmForced: false, clickNoConfirm: false, localPaperCosts: false,
        accountLedger: 'broker-api', tradingConnected: true, unsignedAccountsTradable: true,
        simulatedYdUnitUnverified: true, warrantCatalog: true, continuousAliases: true, serverMonitor: true,
        nativeMarketData: false, serverKeyStore: false,
        creditOrders: true, daytradeShortOrders: true, marketRodOrders: true, optionOrders: true, stockQtyChange: true,
    }],
    ['Shioaji 正式', { simulation: false }, {
        automationBlock: null, manualConfirmForced: false, clickNoConfirm: false, accountLedger: 'broker-api',
        unsignedAccountsTradable: false, simulatedYdUnitUnverified: false,
    }],
    ['Shioaji 帶 native_panel_api 旗標仍非原生面板', { simulation: true, native_panel_api: 1 }, { nativePanels: false }],
    ['富邦 paper', { ...FUBON, mode: 'paper', simulation: true, connected: true }, {
        ...NO_AUTOMATION, mode: 'paper', nativePanels: false, brokerWrites: false, syntheticData: false,
        manualConfirmForced: false, clickNoConfirm: false, localPaperCosts: true, accountLedger: 'local-sim',
        tradingConnected: true, unsignedAccountsTradable: false, simulatedYdUnitUnverified: false,
        warrantCatalog: false, continuousAliases: false, serverMonitor: false, nativeMarketData: true, serverKeyStore: true,
        creditOrders: false, daytradeShortOrders: false, marketRodOrders: false, optionOrders: false, stockQtyChange: false,
    }],
    ['富邦 demo', { ...FUBON, mode: 'demo', connected: true }, {
        ...NO_AUTOMATION, mode: 'demo', brokerWrites: false, syntheticData: true, manualConfirmForced: false,
        clickNoConfirm: false, localPaperCosts: false, accountLedger: 'local-sim',
    }],
    ['富邦 sandbox', { ...FUBON, mode: 'sandbox', connected: true }, {
        ...NO_AUTOMATION, mode: 'sandbox', brokerWrites: true, syntheticData: false, manualConfirmForced: false,
        clickNoConfirm: false, localPaperCosts: false, accountLedger: 'native-only',
    }],
    ['富邦正式', { ...FUBON, mode: 'live', connected: true }, {
        ...NO_AUTOMATION, mode: 'live', brokerWrites: true, manualConfirmForced: true, clickNoConfirm: true,
        localPaperCosts: false, accountLedger: 'native-only',
    }],
    ['富邦模式未知', { ...FUBON, connected: true }, {
        ...NO_AUTOMATION, mode: undefined, brokerWrites: false, manualConfirmForced: true, clickNoConfirm: false,
        localPaperCosts: false, accountLedger: 'native-only',
    }],
    ['富邦未連線', { ...FUBON, mode: 'paper' }, { tradingConnected: false }],
    ['富邦 connected=false', { ...FUBON, mode: 'paper', connected: false }, { tradingConnected: false }],
    ['富邦有 native_panel_api', { ...FUBON, mode: 'paper', native_panel_api: 1 }, { nativePanels: true }],
    ['富邦 native_panel_api 版本不符', { ...FUBON, mode: 'paper', native_panel_api: 2 }, { nativePanels: false }],
    ['富邦 simulation=true 不套 Shioaji#233', { ...FUBON, mode: 'paper', simulation: true }, { simulatedYdUnitUnverified: false }],
    // 未知模式字串：mode 欄位為 undefined，但行為維持原本逐字比對的結果（不視為模式不明）
    ['富邦不認得的模式字串', { ...FUBON, mode: 'weird' }, {
        mode: undefined, manualConfirmForced: false, brokerWrites: false, accountLedger: 'native-only',
    }],
];

describe('brokerCapabilities', () => {
    it.each(table)('%s', (_label, info, expected) => {
        expect(brokerCapabilities(info)).toMatchObject(expected);
    });

    it('完整列涵蓋所有欄位', () => {
        expect(Object.keys(table[0]![2]).sort()).toEqual(Object.keys(brokerCapabilities(undefined)).sort());
    });

    it('native_condition_exit 不影響路由（缺旗標的原因由 brokerExitBlock 回報）', () => {
        expect(brokerCapabilities({ ...FUBON, mode: 'live' }).brokerExits).toBe(true);
    });
});

describe('panelUnavailable', () => {
    const OPT = { security_type: 'OPT' };
    const cases: [string, Parameters<typeof panelUnavailable>, string | undefined | RegExp][] = [
        ['Shioaji 一般面板', ['ticket', { simulation: true }, OPT], undefined],
        ['Shioaji 原生面板需要富邦', ['fuboncredit', { simulation: true }], '此功能需要富邦 API 服務'],
        ['富邦原生面板缺旗標', ['fuboncredit', { ...FUBON, mode: 'paper' }], '後端尚未更新至原生面板 API 版本'],
        ['富邦原生面板有旗標', ['fuboncredit', { ...FUBON, mode: 'paper', native_panel_api: 1 }], undefined],
        ['富邦條件單管理有旗標', ['conditional', { ...FUBON, mode: 'live', native_panel_api: 1 }], undefined],
        ['富邦條件單管理缺旗標', ['conditional', { ...FUBON, mode: 'live' }], '後端尚未更新至原生面板 API 版本'],
        ['Shioaji 條件單管理', ['conditional', { simulation: true }], undefined],
        ['富邦籌碼缺旗標', ['chips', { ...FUBON, mode: 'paper' }], /籌碼查詢需要/],
        ['富邦籌碼有旗標', ['chips', { ...FUBON, mode: 'paper', native_panel_api: 1 }], undefined],
        ['富邦 paper 損益', ['pnl', { ...FUBON, mode: 'paper' }], undefined],
        ['富邦 demo 損益', ['pnl', { ...FUBON, mode: 'demo' }], undefined],
        ['富邦 sandbox 損益', ['pnl', { ...FUBON, mode: 'sandbox' }], /歷史損益/],
        ['富邦正式損益', ['pnl', { ...FUBON, mode: 'live' }], /歷史損益/],
        ['富邦 sandbox 自動交易', ['autotrade', { ...FUBON, mode: 'sandbox' }], undefined],
        ['富邦 demo 自動交易', ['autotrade', { ...FUBON, mode: 'demo' }], '自動交易只支援 Paper／Sandbox'],
        ['富邦正式自動交易', ['autotrade', { ...FUBON, mode: 'live' }], '自動交易只支援 Paper／Sandbox'],
        ['富邦未轉接面板', ['heatmap', { ...FUBON, mode: 'paper' }], /指數成分/],
        ['富邦選擇權下單面板', ['flash', { ...FUBON, mode: 'paper' }, OPT], /選擇權交易級距/],
        ['富邦選擇權網格', ['grid', { ...FUBON, mode: 'live' }, OPT], /選擇權交易級距/],
        ['富邦期貨下單面板', ['ticket', { ...FUBON, mode: 'paper' }, { security_type: 'FUT' }], undefined],
        ['富邦選擇權非下單面板', ['tape', { ...FUBON, mode: 'paper' }, OPT], undefined],
        ['尚未取得 /info 的一般面板', ['ticket', undefined, OPT], undefined],
    ];
    it.each(cases)('%s', (_label, args, expected) => {
        const got = panelUnavailable(...args);
        if (expected instanceof RegExp) expect(got).toMatch(expected);
        else expect(got).toBe(expected);
    });
});

describe('panelLimitation', () => {
    it('Shioaji 沒有限制說明，富邦有', () => {
        expect(panelLimitation('tape', { simulation: true })).toBeUndefined();
        expect(panelLimitation('tape', { ...FUBON, mode: 'paper' })).toMatch(/逐筆/);
        expect(panelLimitation('fubonadvanced', undefined)).toMatch(/草稿檢核/);
        expect(panelLimitation('conditional', { ...FUBON, mode: 'live' })).toMatch(/富邦條件單.*Paper 不送出/);
        expect(panelLimitation('conditional', { simulation: true })).toBeUndefined();
    });
});
