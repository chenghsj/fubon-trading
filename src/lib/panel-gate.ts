// src/lib/panel-gate.ts — 面板可用性（CONTEXT.md）：一個面板在目前的券商、
// 模式與商品下能不能使用，不能時的原因。主視窗與彈出視窗用同一套判斷、
// 同一個順序，各自只決定怎麼顯示。
//
// 面板庫「能不能加入」只看券商能力（broker-capabilities 的 panelUnavailable），
// 不在這裡。
import { nativePanelType, panelUnavailable, type CapabilityInfo } from './broker-capabilities';
import type { FubonApiPanelType } from './fubon-api-panels';
import { quickOrderBlockMessage } from './quick-order-support';
import type { BlockType } from './workspace';
import type { SecurityType } from './types/contract';

export type PanelGate =
    /** 服務功能還沒讀到 */
    | { kind: 'loading' }
    /** 富邦原生 API 面板：由它自己顯示可用狀態 */
    | { kind: 'fubonApi'; panel: FubonApiPanelType }
    /** 券商／模式不支援 */
    | { kind: 'unavailable'; message: string }
    /** 指數商品沒有這種資料或不可下單 */
    | { kind: 'index'; message: string }
    /** 這個商品類型不支援（例如權證不得零股） */
    | { kind: 'quickOrder'; message: string }
    /** 組合商品請用組合單 */
    | { kind: 'combo'; message: string };

type GateContract = { security_type?: SecurityType | string | null; combo?: unknown } | null | undefined;

/** 指數商品不支援的面板 */
export function indexBlockMessage(type: BlockType): string | null {
    if (type === 'depth' || type === 'depthmap') {
        return '指數 Quote 行情不含五檔委託資料';
    }
    if (type === 'tape' || type === 'volprofile') {
        return '指數沒有即時 Tick 串流，此面板不支援盤中更新';
    }
    if (type === 'flash' || type === 'grid' || type === 'oddspread') {
        return '指數商品不可下單';
    }
    return null;
}

/** 組合商品不支援的下單面板 */
export function comboBlockMessage(type: BlockType): string | null {
    if (type === 'ticket' || type === 'grid' || type === 'flash' || type === 'oddspread') {
        return '組合商品請使用「組合單」面板下單';
    }
    return null;
}

/**
 * 面板現在能不能顯示；null＝可以。順序：讀取中 → 富邦原生 API 面板 →
 * 券商不支援 → 指數 → 商品類型 → 組合商品。
 */
export function panelGate(type: BlockType, info: CapabilityInfo | null | undefined, contract: GateContract): PanelGate | null {
    if (!info) return { kind: 'loading' };
    const native = nativePanelType(type, info);
    if (native) return { kind: 'fubonApi', panel: native };
    const unavailable = panelUnavailable(type, info, contract);
    if (unavailable) return { kind: 'unavailable', message: unavailable };
    const index = contract?.security_type === 'IND' ? indexBlockMessage(type) : null;
    if (index) return { kind: 'index', message: index };
    const quick = quickOrderBlockMessage(contract?.security_type as SecurityType | undefined, type);
    if (quick) return { kind: 'quickOrder', message: quick };
    const combo = contract?.combo ? comboBlockMessage(type) : null;
    if (combo) return { kind: 'combo', message: combo };
    return null;
}
