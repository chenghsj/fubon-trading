// K 線圖的單列指標圖例（主圖堆疊與各副圖 pane 共用同一套列與控制）：
// 名稱（點擊開設定）、即時數值、顯示／隱藏、設定與更多操作。
import { ArrowDown, ArrowUp, Copy, Eye, EyeOff, MoreHorizontal, Settings2, Star, X } from 'lucide-react';
import { useRef } from 'react';
import { Button } from '@/components/ui/button';
import type { IndicatorInstancesApi } from '../hooks/use-indicator-instances';
import { DEF_BY_TYPE, instanceLabel, outputStyle, type IndicatorInstance } from '../lib/indicator-defs';
import { indicatorPeers } from '../lib/indicator-order';
import * as styles from './candle-chart.css';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './ui/dropdown-menu';

export function IndicatorLegendRow({
    inst, tfMinutes, values, indicators, scopeKey,
}: {
    inst: IndicatorInstance;
    // 目前週期（分鐘）：指標設了「只在某些時框顯示」時用來判斷是否停用
    tfMinutes: number;
    values: readonly { label: string; text: string; color: string }[];
    // 這組數值是哪個商品＋週期算出來的（跟 values 同一批更新）：換了就重新量寬度，不沿用上一檔的位數
    scopeKey: string;
    indicators: Pick<IndicatorInstancesApi,
        'instances' | 'openSettings' | 'patchInstance' | 'moveIndicator' | 'duplicateIndicator' | 'toggleFavorite' | 'removeIndicator'>;
}) {
    const { instances, openSettings, patchInstance, moveIndicator, duplicateIndicator, toggleFavorite, removeIndicator } = indicators;
    const def = DEF_BY_TYPE.get(inst.type);
    // 每個數值保留它出現過的最長字數：位數變動（999.9 → 1000.0）時圖例寬度只增不減，
    // 橫排的圖例才不會在游標移動時來回換列、把 K 線圖推上推下
    const widths = useRef<{ key: string; chars: Record<string, number> }>({ key: '', chars: {} });
    if (!def) return null;
    const peers = indicatorPeers(instances, inst.id);
    const offTf = !!inst.visibleTf && !inst.visibleTf.includes(tfMinutes);
    const dimmed = inst.hidden || offTf;
    const label = instanceLabel(inst);
    const nameColor = outputStyle(inst, def, def.outputs[0]!.key).color;
    const widthKey = `${scopeKey}|${label}`;
    if (widths.current.key !== widthKey) widths.current = { key: widthKey, chars: {} };
    // 以輸出名稱記（不是位置）：某條輸出不顯示時，後面的輸出不會接手它的寬度
    const chars = values.map((value, index) => {
        const id = `${index}:${value.label}`;
        return (widths.current.chars[id] = Math.max(widths.current.chars[id] ?? 0, value.text.length));
    });
    return <div data-indicator-readout={inst.type} data-indicator-id={inst.id}
        className={styles.legendItem[dimmed ? 'hidden' : 'normal']}>
        <Button size="compact" variant="ghost" className={styles.legendLabel} style={{ color: nameColor }}
            title={`${label}；開啟指標設定`} onClick={() => openSettings(inst.id)}>{label}</Button>
        {dimmed && <span className={styles.legendNote}>{inst.hidden ? '已隱藏' : '此時框停用'}</span>}
        {!dimmed && <span className={styles.legendVals} tabIndex={0} role="group" aria-label={`${label} 數值，可左右捲動`}>
            {values.map((value, index) => <span key={index} data-indicator-output={value.label} className={styles.legendVal}
                style={{ color: value.color, minWidth: `${chars[index]}ch` }} title={value.label}>{value.text}</span>)}
        </span>}
        <span className={styles.legendCtrls}>
            <Button size="compact-icon" variant="ghost" className={styles.legendCtrlBtn} title={inst.hidden ? '顯示' : '隱藏'}
                aria-label={`${label} ${inst.hidden ? '顯示' : '隱藏'}`} onClick={() => patchInstance(inst.id, { hidden: !inst.hidden })}>
                {inst.hidden ? <EyeOff size={13} /> : <Eye size={13} />}
            </Button>
            <Button size="compact-icon" variant="ghost" className={styles.legendCtrlBtn} title="設定" aria-label={`${label} 設定`}
                onClick={() => openSettings(inst.id)}><Settings2 size={13} /></Button>
            <DropdownMenu>
                <DropdownMenuTrigger asChild><Button size="compact-icon" variant="ghost" className={styles.legendCtrlBtn}
                    title="更多" aria-label={`${label} 更多操作`}><MoreHorizontal size={13} /></Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    <DropdownMenuGroup>
                    <DropdownMenuItem onSelect={() => moveIndicator(inst.id, -1)} disabled={peers[0]?.id === inst.id}><ArrowUp />上移（視覺順序）</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => moveIndicator(inst.id, 1)} disabled={peers.at(-1)?.id === inst.id}><ArrowDown />下移（視覺順序）</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => duplicateIndicator(inst.id)}><Copy />複製指標</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => toggleFavorite(inst.type)}><Star />加入 / 移除我的最愛</DropdownMenuItem>
                    </DropdownMenuGroup>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                    <DropdownMenuItem className={styles.legendRemove} onSelect={() => removeIndicator(inst.id)}><X />移除</DropdownMenuItem>
                    </DropdownMenuGroup>
                </DropdownMenuContent>
            </DropdownMenu>
        </span>
    </div>;
}
