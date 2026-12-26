// 券商／模式能力：呼叫端只問「能不能做 X」，不自己比對 broker 或 mode。
// 一律從 /info（ServerInfo）推導；有旗標（native_panel_api 等）就看旗標。
// 純函式、不讀 server-info-store：研究 Worker 也會經由 costs.ts 載入本模組，
// 呼叫端自己傳入 knownServerInfo() 或 useServerInfo() 的結果。
import type { ServerInfo } from './shioaji';
import type { BlockType } from './workspace';
import { FUBON_API_PANELS, isFubonApiPanel, type FubonApiPanelType } from './fubon-api-panels';

export type TradingMode = NonNullable<ServerInfo['mode']>;
/** 只用到 /info 的這些欄位；測試可直接給部分物件。mode 放寬成 string（costs.ts 的呼叫端型別）。 */
export type CapabilityInfo = Partial<Pick<ServerInfo, 'broker' | 'native_panel_api' | 'simulation' | 'connected'>> & { mode?: string };

const MODES: readonly string[] = ['demo', 'paper', 'sandbox', 'live'] satisfies TradingMode[];
const knownMode = (mode: string | undefined): TradingMode | undefined =>
    mode !== undefined && MODES.includes(mode) ? mode as TradingMode : undefined;

/** 帳務（損益、交割、額度）的來源 */
export type AccountLedger =
    /** 走 Shioaji 帳務 API（交割、額度、預收等查詢可用） */
    | 'broker-api'
    /** 本機模擬帳簿（富邦 paper／demo）：沒有銀行交割 */
    | 'local-sim'
    /** 只有券商原生查詢頁（富邦 sandbox／正式／模式未知）：App 內沒有本機損益 */
    | 'native-only';

export interface BrokerCapabilities {
    /** 目前模式；僅供顯示文字，行為判斷請用下方能力欄位 */
    mode: TradingMode | undefined;
    /** App 視窗內的自動化（觸價單、價格提醒、括號單、整零價差執行）不能用的原因；null = 可用 */
    automationBlock: string | null;
    /** K 線停損／停利改建券商端條件單（是否已具備由 brokerExitBlock 依 native_condition_exit 判斷） */
    brokerExits: boolean;
    /** 券商原生面板 API（native_panel_api=1） */
    nativePanels: boolean;
    /** 這個模式的券商端請求真的會送出（sandbox／live）：條件單免確認直送、原生面板寫入 */
    brokerWrites: boolean;
    /** 展示模式：合成資料，沒有券商資料可查 */
    syntheticData: boolean;
    /** 不論設定，人工下單一律要確認（富邦正式、富邦模式未知、或尚未取得 /info） */
    manualConfirmForced: boolean;
    /** 允許「點價買賣免確認」生效（只限確定是富邦正式） */
    clickNoConfirm: boolean;
    /** 送單附上本機 paper 成本（富邦 paper） */
    localPaperCosts: boolean;
    /** 帳務來源 */
    accountLedger: AccountLedger;
    /** 伺服器端可送單：富邦 bridge 要求已連線，其他服務不看這項 */
    tradingConnected: boolean;
    /** 未簽署帳戶也可交易（Shioaji 模擬） */
    unsignedAccountsTradable: boolean;
    /** 模擬帳務的 yd_quantity 可能不跟隨張／股單位（Shioaji#233；版本白名單由呼叫端判斷） */
    simulatedYdUnitUnverified: boolean;
    /** 權證清單與標的篩選可用 */
    warrantCatalog: boolean;
    /** 期貨清單提供 R1／R2 連續月別名 */
    continuousAliases: boolean;
    /** 伺服器監控與券商配額明細可用 */
    serverMonitor: boolean;
    /** 分價量、籌碼改用券商原生資料 */
    nativeMarketData: boolean;
    /** AI 金鑰存在服務端 Keychain，並提供 CLI 登入設定 */
    serverKeyStore: boolean;
    // ── 下單方式（CONTEXT.md「券商能力」；由 order-rules 同時用在選項與送單前檢查）
    /** 信用委託（融資、融券、借券）：富邦 bridge 只收現股（Order.order_cond: Cash） */
    creditOrders: boolean;
    /** 現股當沖先賣：富邦 bridge 不收（Order.daytrade_short: False） */
    daytradeShortOrders: boolean;
    /** 市價／範圍市價可配 ROD：富邦 bridge 只收 IOC／FOK */
    marketRodOrders: boolean;
    /** 選擇權委託：富邦選擇權交易級距尚未完成，僅唯讀行情 */
    optionOrders: boolean;
    /** 股票改量：富邦尚未驗證，請刪單後重新委託 */
    stockQtyChange: boolean;
}

export const AUTOMATION_UNAVAILABLE = '富邦成交驅動的自動交易尚未支援；請手動管理部位，未建立自動停損停利保護';

/** 由 /info 推導能力。info 為空代表尚未取得 /info。 */
export function brokerCapabilities(info: CapabilityInfo | null | undefined): BrokerCapabilities {
    const fubon = info?.broker === 'fubon';
    const mode = info?.mode;
    const localSim = mode === 'paper' || mode === 'demo';
    return {
        mode: knownMode(mode),
        automationBlock: fubon ? AUTOMATION_UNAVAILABLE : null,
        brokerExits: fubon,
        nativePanels: fubon && info.native_panel_api === 1,
        brokerWrites: mode === 'sandbox' || mode === 'live',
        syntheticData: mode === 'demo',
        manualConfirmForced: !info || fubon && (!mode || mode === 'live'),
        clickNoConfirm: fubon && mode === 'live',
        localPaperCosts: fubon && mode === 'paper',
        accountLedger: !fubon ? 'broker-api' : localSim ? 'local-sim' : 'native-only',
        tradingConnected: !fubon || info.connected === true,
        unsignedAccountsTradable: !fubon && info?.simulation === true,
        simulatedYdUnitUnverified: !!info && !fubon && info.simulation === true,
        warrantCatalog: !fubon,
        continuousAliases: !fubon,
        serverMonitor: !fubon,
        nativeMarketData: fubon,
        serverKeyStore: fubon,
        creditOrders: !fubon,
        daytradeShortOrders: !fubon,
        marketRodOrders: !fubon,
        optionOrders: !fubon,
        stockQtyChange: !fubon,
    };
}

// These panels depend on adapters absent from this fork. Keep the same gate
// for every entry point and for restored workspaces; don't mount their feeds.
const unavailable: Partial<Record<BlockType, string>> = {
    warrants: '尚未轉接完整權證清單與標的篩選',
    combo: '尚未轉接複式單解析與原子委託',
    combolist: '尚未轉接組合商品清單與報價',
    oddspread: '尚未支援零股即時行情與兩腳自動執行',
    heatmap: '尚未轉接完整指數成分與貢獻資料',
    chainmap: '尚未轉接產業鏈所需的即時分 K 資金流',
    holdingmap: '尚未轉接持股族群所需的即時資金流',
    pulse: '尚未轉接自算指數與成分股貢獻',
    signals: '尚未轉接市場訊號訂閱',
    optchain: '選擇權清單已接入；完整 T 字的訂閱釋放、速率控制與交易級距尚未完成',
};

const limitations: Partial<Record<BlockType, string>> = {
    tape: '市場最新交易日逐筆；非個人券商成交紀錄',
    replay: '僅提供行情來源目前交易日逐筆，最多 50,000 筆',
    volprofile: '原生分價量；期貨來源未提供內外盤分類',
    depthmap: '自開啟起累積五檔，沒有歷史委託簿回補',
    company: '外部公開公司資料，非富邦 API',
    optpnl: '本機到期損益試算，非券商帳務',
    backtest: '本機日內研究與回測',
    grid: '多筆個別委託，沒有原子批次保證',
    dock: '帳務部分支援；未轉接的欄位會停用',
    assistant: '本機 K 線分析（AGY／Gemini／Codex）與唯讀交易檢討（AGY／Gemini）',
};

const OPTION_TRADING_PANELS = new Set<BlockType>(['ticket', 'flash', 'grid']);

/**
 * 由券商原生面板顯示的類型。「條件單管理」在富邦列的是券商端條件單（App 內的
 * 觸價引擎停用），其他券商才是 App 自己盯價的觸價單與括號單。
 */
export function nativePanelType(type: BlockType, info: CapabilityInfo | null | undefined): FubonApiPanelType | undefined {
    if (type === 'conditional') return info?.broker === 'fubon' ? 'fuboncondition' : undefined;
    return isFubonApiPanel(type) ? type : undefined;
}

/**
 * 面板在這個服務上不能用的原因；undefined = 可用。
 * 給 contract 時另外檢查「富邦選擇權交易級距尚未完成」：下單類面板對選擇權只能唯讀。
 */
export function panelUnavailable(
    type: BlockType, info: CapabilityInfo | null | undefined,
    contract?: { security_type?: string | null } | null,
): string | undefined {
    const native = nativePanelType(type, info);
    if (native && info?.broker !== 'fubon') return '此功能需要富邦 API 服務';
    if (native && info?.native_panel_api !== 1) return '後端尚未更新至原生面板 API 版本';
    if (info?.broker !== 'fubon') return undefined;
    if (type === 'chips' && info.native_panel_api !== 1) return '籌碼查詢需要新版富邦原生面板 API';
    if (type === 'pnl' && info.mode !== 'paper' && info.mode !== 'demo') {
        return '尚未支援完整的券商證券／期貨歷史損益；請使用券商帳務查詢';
    }
    if (type === 'autotrade' && info.mode !== 'paper' && info.mode !== 'sandbox') {
        return '自動交易只支援 Paper／Sandbox';
    }
    return unavailable[type]
        ?? (contract?.security_type === 'OPT' && OPTION_TRADING_PANELS.has(type)
            ? '富邦選擇權交易級距尚未完成；此商品目前僅供唯讀行情' : undefined);
}

export function panelLimitation(type: BlockType, info: CapabilityInfo | null | undefined): string | undefined {
    const native = nativePanelType(type, info);
    if (native === 'fuboncondition') return `${FUBON_API_PANELS.fuboncondition.description}；Paper 不送出券商委託`;
    if (native) return native === 'fubonadvanced'
        ? '原生查詢與草稿檢核；Paper 不送出券商委託'
        : '富邦原生 API 資料查詢';
    if (info?.broker !== 'fubon') return undefined;
    if (type === 'chips') return '富邦盤後籌碼：法人、董監、ETF 與集保分布；非帳戶資券配額';
    if (type === 'pnl') return '本機平均成本平倉損益，費稅依模擬設定';
    if (type === 'autotrade') return '本機 Paper／Sandbox 策略，不支援正式自動交易';
    return limitations[type];
}
