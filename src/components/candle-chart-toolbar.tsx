// K 線圖頂端工具列的兩組按鈕：顯示切換（讀值、標記、座標、格線…）與
// 下單控制（委託線鎖定、交易模式、下單設定）。狀態都在 CandleChart，這裡只畫。
import {
    ArrowUpDown,
    ChartBarBig,
    ChartCandlestick,
    Grid2x2,
    Grid2x2X,
    Lock,
    LockOpen,
    Maximize2,
    Move,
    Rows3,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { ChartOrderState } from '../hooks/use-chart-order-settings';
import { brokerCapabilities } from '../lib/broker-capabilities';
import { brokerExitBlock } from '../lib/broker-exit';
import { TRADE_MODES, type TradeMode } from '../lib/candle-chart-shared';
import { nextChartGridStyle, setChartGridStyle, type useChartGridStyle } from '../lib/chart-grid-prefs';
import { setChartCrosshairFree } from '../lib/chart-price-prefs';
import { nextVolProfileDensity, VOL_PROFILE_DENSITY_LABEL } from '../lib/chart-vol-profile';
import { setVolProfileDensity, type useVolProfileDensity } from '../lib/chart-vol-profile-prefs';
import { canUpdateOrderPrice } from '../lib/odd-lot';
import { orderOptions } from '../lib/order-rules';
import { setRiskSettings } from '../lib/risk';
import { knownServerInfo } from '../lib/server-info-store';
import { notify } from '../lib/trade';
import type { ContractBase } from '../lib/types/contract';
import type { Trade } from '../lib/types/order';
import * as styles from './candle-chart.css';
import { ChartOrderButton } from './chart-order-popover';

export function ChartViewToggles({
    onResetView,
    showOhlc, onToggleOhlc,
    showHighLow, onToggleHighLow,
    showVolProfile, onToggleVolProfile, volProfileDensity,
    showPivot, pivotApplies, onTogglePivot,
    // 組合商品一律線性，不給對數鈕
    logScale, onToggleLogScale,
    crosshairFree,
    gridStyle,
}: {
    onResetView: () => void;
    showOhlc: boolean;
    onToggleOhlc: () => void;
    showHighLow: boolean;
    onToggleHighLow: () => void;
    showVolProfile: boolean;
    onToggleVolProfile: () => void;
    volProfileDensity: ReturnType<typeof useVolProfileDensity>;
    showPivot: boolean;
    pivotApplies: boolean;
    onTogglePivot: () => void;
    logScale: boolean;
    onToggleLogScale: (() => void) | null;
    crosshairFree: boolean;
    gridStyle: ReturnType<typeof useChartGridStyle>;
}) {
    return (
        <>
            <Button size="compact" variant="ghost"
                className={styles.iconBtn}
                onClick={onResetView}
                title='重設視圖（自動縮放）'
                aria-label='重設視圖'
            >
                <Maximize2 size={12} />
            </Button>
            <Button size="compact" variant="ghost"
                className={styles.iconBtnToggle[showOhlc ? 'on' : 'off']}
                onClick={onToggleOhlc}
                title={showOhlc ? 'K 棒讀值（開高低收）：顯示中 — 點擊隱藏' : 'K 棒讀值（開高低收）：已隱藏 — 點擊顯示'}
                aria-label='K 棒讀值'
                aria-pressed={showOhlc}
            >
                <ChartCandlestick size={12} />
            </Button>
            <Button size="compact" variant="ghost"
                className={styles.iconBtnToggle[showHighLow ? 'on' : 'off']}
                onClick={onToggleHighLow}
                title={showHighLow ? '最高／最低標記（目前畫面範圍）：顯示中 — 點擊隱藏' : '最高／最低標記（目前畫面範圍）：已隱藏 — 點擊顯示'}
                aria-label='最高最低標記'
                aria-pressed={showHighLow}
            >
                <ArrowUpDown size={12} />
            </Button>
            <Button size="compact" variant="ghost"
                className={styles.iconBtnToggle[showVolProfile ? 'on' : 'off']}
                onClick={onToggleVolProfile}
                onContextMenu={(e) => {
                    e.preventDefault();
                    setVolProfileDensity(nextVolProfileDensity(volProfileDensity));
                }}
                title={`分價量（目前畫面範圍，依 K 棒漲跌分色，列數${VOL_PROFILE_DENSITY_LABEL[volProfileDensity]}）：${showVolProfile ? '顯示中 — 點擊隱藏' : '已隱藏 — 點擊顯示'}；右鍵切換列數粗／中／細`}
                aria-label='分價量'
                aria-pressed={showVolProfile}
            >
                <ChartBarBig size={12} style={{ transform: 'scaleX(-1)' }} />
            </Button>
            <Button size="compact" variant="ghost"
                className={styles.iconBtnToggle[showPivot && pivotApplies ? 'on' : 'off']}
                onClick={onTogglePivot}
                disabled={!pivotApplies}
                title={!pivotApplies
                    ? '三關價：日 K 以上週期不適用，請切到分鐘 K'
                    : `三關價（前一交易日高低點推算上關／中關／下關）：${showPivot ? '顯示中 — 點擊隱藏' : '已隱藏 — 點擊顯示'}`}
                aria-label='三關價'
                aria-pressed={showPivot && pivotApplies}
            >
                三關
            </Button>
            {onToggleLogScale && (
                <Button size="compact" variant="ghost"
                    className={styles.iconBtnToggle[logScale ? 'on' : 'off']}
                    onClick={onToggleLogScale}
                    title={logScale
                        ? '價格座標：對數（同樣的漲跌幅同樣高）— 點擊切回線性'
                        : '價格座標：線性 — 點擊切換對數（同樣的漲跌幅同樣高，適合看長期走勢）'}
                    aria-label='對數座標'
                    aria-pressed={logScale}
                >
                    對數
                </Button>
            )}
            <Button size="compact" variant="ghost"
                className={styles.iconBtnToggle[crosshairFree ? 'on' : 'off']}
                onClick={() => setChartCrosshairFree(!crosshairFree)}
                title={crosshairFree
                    ? '十字線：自由移動（橫線停在游標所在價位）— 點擊改回吸附收盤價；所有 K 線圖共用'
                    : '十字線：吸附 K 棒收盤價 — 點擊改為自由移動（橫線停在游標所在價位）；所有 K 線圖共用'}
                aria-label='十字線自由移動'
                aria-pressed={crosshairFree}
            >
                <Move size={12} />
            </Button>
            <Button size="compact" variant="ghost"
                className={styles.iconBtnToggle[gridStyle === 'none' ? 'off' : 'on']}
                onClick={() => setChartGridStyle(nextChartGridStyle(gridStyle))}
                title={gridStyle === 'horz'
                    ? '背景格線：僅橫線 — 點擊切換淡方格'
                    : gridStyle === 'both'
                        ? '背景格線：淡方格 — 點擊關閉'
                        : '背景格線：已關閉 — 點擊顯示僅橫線'}
                aria-label='背景格線'
                aria-pressed={gridStyle !== 'none'}
            >
                {gridStyle === 'both'
                    ? <Grid2x2 size={12} />
                    : gridStyle === 'none'
                        ? <Grid2x2X size={12} />
                        : <Rows3 size={12} />}
            </Button>
        </>
    );
}

export function ChartTradeControls({
    contract, order, isCombo, workingOrders, orderLineLock, orderLockShortcut, shownMode, onTradeMode,
}: {
    contract: ContractBase;
    order: ChartOrderState;
    // 組合商品（合成合約）只能用組合單下單
    isCombo: boolean;
    workingOrders: Trade[];
    orderLineLock: boolean;
    orderLockShortcut: string;
    // 這次 render 顯示的交易模式（'observe'＝沒有武裝）
    shownMode: TradeMode;
    onTradeMode: (next: TradeMode) => void;
}) {
    const {
        orderMarket, warrant, warrantExitBlock, orderSettings, setOrderSettings, saveAsDefault,
        creditApplies, creditSides, exitBlocked, creditStatusNote, orderAccountView,
    } = order;
    return (
        <>
            <Button size="compact" variant="outline"
                type='button'
                // 放在下單區塊開頭：委託線是下單互動，與點價買／賣同一組。
                // 鎖定＝按下；未鎖定時只有圖上真的有拖得動的委託線才用強調色提醒
                className={styles.orderLockBtn[orderLineLock ? 'locked' : workingOrders.some((t) => canUpdateOrderPrice(t.order)) ? 'live' : 'idle']}
                onClick={() => setRiskSettings({ orderLineLock: !orderLineLock })}
                title={orderLineLock
                    ? `委託線已鎖定（所有圖表）：按住線只會平移圖表，點價時點在線上不下單 — 點擊或按 ${orderLockShortcut} 解鎖`
                    : `委託線可拖曳改價 — 點擊或按 ${orderLockShortcut} 鎖定，避免誤拖（所有圖表，重開後保留）`}
                aria-label='委託線鎖定'
                aria-keyshortcuts='Control+L Meta+L'
                aria-pressed={orderLineLock}
            >
                {orderLineLock ? <Lock size={12} /> : <LockOpen size={12} />}
            </Button>
            {TRADE_MODES.filter(
                // 組合商品只能用組合單下單 — 圖上僅保留警示，
                // 點價買賣與觸價停損停利（flat code 會被 server 拒）
                // 一律不給
                (m) => !isCombo || m.key === 'alert',
            ).map((m) => {
                // 這張圖的條件不能送的一邊停用並說明（不會改成現股送出）
                const blocked = m.key === 'buy' ? creditSides.buy
                    : m.key === 'sell' ? creditSides.sell
                        : m.key === 'stop' || m.key === 'take' ? exitBlocked : null;
                const exitKey = m.key === 'stop' || m.key === 'take';
                const caps = brokerCapabilities(knownServerInfo());
                const ruleBlocked = m.key === 'alert' ? caps.automationBlock
                    : !exitKey ? null
                        : caps.brokerExits ? brokerExitBlock(contract, orderMarket, orderSettings.lot, knownServerInfo())
                            : warrantExitBlock;
                const off = (!!blocked && creditApplies) || !!ruleBlocked;
                return (
                <Button size="compact" variant="outline"
                    key={m.key}
                    className={styles.modeBtn[shownMode === m.key ? 'armed' : 'normal']}
                    disabled={off || undefined}
                    data-rule-locked={ruleBlocked ? 'warrant' : undefined}
                    title={off ? `${m.label}停用：${ruleBlocked ?? blocked}` : `交易模式：${m.label}`}
                    // 再按一次退出交易模式。頂端不再有「游標」按鈕，
                    // 這是留在頂端的解除方式（另一個是點左側工具列）
                    onClick={() => { if (!off) onTradeMode(shownMode === m.key ? 'observe' : m.key); }}
                >
                    {ruleBlocked && <Lock size={10} aria-hidden />}
                    {m.label}
                </Button>
                );
            })}
            {orderMarket && !isCombo && !warrant && (
                <ChartOrderButton
                    market={orderMarket}
                    settings={orderSettings}
                    onChange={setOrderSettings}
                    onSaveDefault={() => {
                        saveAsDefault();
                        notify({ kind: 'info', title: '已設為圖表下單預設', body: `新開的${orderMarket === 'F' ? '期貨' : '股票'}圖表使用這組設定（不含帳號）；其他現有圖表維持原設定。` });
                    }}
                    account={orderAccountView}
                    disabled={creditApplies && !!(creditSides.creditBlocked || creditSides.dayTradeBlocked)}
                    credit={orderMarket === 'S' ? {
                        suspended: creditApplies ? null : '零股只能以現股買賣，不能融資、融券或當沖；切回整股時恢復這張圖的信用設定。',
                        options: orderOptions(contract, knownServerInfo()),
                        ...(creditStatusNote ? { status: creditStatusNote } : {}),
                    } : undefined}
                    contractLabel={`${contract.code}${(contract as { name?: string }).name ? ` ${(contract as { name?: string }).name}` : ''}`}
                />
            )}
        </>
    );
}
