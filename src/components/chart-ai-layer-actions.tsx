import { ChartNoAxesGantt, Trash2 } from 'lucide-react';

import { Button } from '@/components/ui/button';

import * as styles from './chart-ai-dialog.css';

/** 會畫到 K 線圖上的 AI 圖層種類；用來組出一致的按鈕文案。 */
export type AiLayerName = '價位' | '費波那契';

export interface AiLayerActionsProps {
    layer: AiLayerName;
    /** 圖上已有此 AI 圖層：主按鈕顯示「更新」，並出現清除按鈕。 */
    applied?: boolean;
    /** 不給就不顯示主按鈕（例如只需要清除入口時）。 */
    onApply?: () => void;
    /** 不給，或 applied 為 false 時不顯示清除按鈕。 */
    onClear?: () => void;
    /** 覆寫主按鈕文字，例如工具列的「AI 畫費波那契」。 */
    applyLabel?: string;
    applyTitle?: string;
    applyDisabled?: boolean;
    clearDisabled?: boolean;
    className?: string;
}

/** AI 圖層的「套用／更新」與「清除」按鈕組，報價分析各處共用同一外觀與文案。 */
export function AiLayerActions({
    layer,
    applied = false,
    onApply,
    onClear,
    applyLabel,
    applyTitle,
    applyDisabled,
    clearDisabled,
    className,
}: AiLayerActionsProps) {
    const showClear = applied && !!onClear;
    if (!onApply && !showClear) return null;
    return (
        <div className={className ? `${styles.fibCardActions} ${className}` : styles.fibCardActions}>
            {onApply && (
                <Button
                    size="compact"
                    variant="outline"
                    className={styles.fibActionBtn}
                    disabled={applyDisabled}
                    title={applyTitle}
                    onClick={onApply}
                >
                    <ChartNoAxesGantt size={12} aria-hidden />
                    {applyLabel ?? `${applied ? '更新' : '套用'} AI ${layer}`}
                </Button>
            )}
            {showClear && (
                <Button
                    size="compact"
                    variant="ghost"
                    disabled={clearDisabled}
                    title={`清除圖表上的 AI ${layer}`}
                    onClick={onClear}
                >
                    <Trash2 size={12} aria-hidden />
                    清除 AI {layer}
                </Button>
            )}
        </div>
    );
}
