import { useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import {
    resetManualFee, reviewFee, reviewTaxRate, setManualFee, setReviewTaxRate, useCostSettings, type FeeKey,
} from '../lib/costs';
import * as s from './fubon-api-panel.css';

// 只影響配對損益與 AI 交易檢討；paper 與自動交易使用對帳單核對費率或預設值。
// 以每口單邊保存，這裡沿用來回金額顯示
const feeFields: { key: FeeKey; label: string }[] = [
    { key: 'TXF', label: '臺指手續費（元／口，來回）' },
    { key: 'MXF', label: '小台手續費（元／口，來回）' },
    { key: 'TMF', label: '微台手續費（元／口，來回）' },
    { key: 'STOCK_FUT', label: '股期手續費（元／口，來回）' },
    { key: 'OTHER_FUT', label: '其他期貨手續費（元／口，來回）' },
];

function CostInput({ label, value, onCommit }: { label: string; value: number; onCommit: (draft: number | null) => void }) {
    // 輸入完（離開欄位或按 Enter）才套用，避免每個按鍵都重查券商
    const [draft, setDraft] = useState<string | null>(null);
    const [error, setError] = useState('');
    const commit = () => {
        if (draft !== null) {
            const next = draft.trim() === '' ? null : Number(draft);
            // 未改值不寫入，避免把預設值保存成手動費率
            if (next !== value) {
                // 無效值或無法保存：還原顯示原設定並說明原因
                try { onCommit(next); setError(''); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
            }
        }
        setDraft(null);
    };
    return (
        <label className={s.label}>
            {label}
            <input
                className={s.input}
                type="number"
                min={0}
                step="any"
                value={draft ?? String(value)}
                onChange={e => setDraft(e.target.value)}
                onBlur={commit}
                onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit(); }}
            />
            {error && <span role="alert">{error}</span>}
        </label>
    );
}

const COST_OPEN_KEY = 'fubon.futuresCost.open.v1';

function readCostOpen(): boolean {
    try { return localStorage.getItem(COST_OPEN_KEY) === '1'; } catch { return false; }
}

// 費率摘要：去掉浮點雜訊，不補多餘的 0
function fmtCost(value: number): string {
    return String(Number(value.toFixed(4)));
}

// 費稅設定很少改又佔版面：收成一列，顯示目前費率摘要，點一下才展開欄位。
// 展開狀態記在本機，交易檢討與帳務面板共用同一個偏好
export function CollapsibleFuturesCostFields({ className }: { className?: string }) {
    const settings = useCostSettings();
    const [open, setOpen] = useState(readCostOpen);
    const summary = [
        ...feeFields.map(({ key, label }) => `${label.slice(0, 2)} ${fmtCost(reviewFee(key, settings).perSide * 2)}`),
        `稅 ${fmtCost(reviewTaxRate(settings) * 100)}%`,
    ].join(' · ');
    return (
        <div className={s.costBox}>
            <button
                type="button"
                className={s.costToggle}
                aria-expanded={open}
                title="手續費（元／口，來回）與期交稅率，用於估算配對損益"
                onClick={() => {
                    const next = !open;
                    setOpen(next);
                    try { localStorage.setItem(COST_OPEN_KEY, next ? '1' : '0'); } catch { /* 無法保存時只影響下次開啟的預設 */ }
                }}
            >
                {open ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
                <span>手續費／期交稅</span>
                {!open && <span className={s.costSummary}>{summary}</span>}
            </button>
            {open && <FuturesCostFields className={className} />}
        </div>
    );
}

export function FuturesCostFields({ className }: { className?: string }) {
    const settings = useCostSettings();
    return (
        <div className={className ? `${s.fields} ${className}` : s.fields}>
            {feeFields.map(({ key, label }) => (
                <CostInput
                    key={key}
                    label={label}
                    value={reviewFee(key, settings).perSide * 2}
                    onCommit={next => next === null ? resetManualFee(key) : setManualFee(key, next / 2)}
                />
            ))}
            <CostInput
                label="期交稅率（%，單邊）"
                value={reviewTaxRate(settings) * 100}
                onCommit={next => setReviewTaxRate(next === null ? null : next / 100)}
            />
        </div>
    );
}
