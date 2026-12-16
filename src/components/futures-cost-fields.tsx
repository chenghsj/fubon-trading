import { useState } from 'react';
import { DEFAULT_FUTURES_COST, setFuturesCost, useFuturesCost, type FuturesCost } from '../lib/futures-cost';
import * as s from './fubon-api-panel.css';

const fields: { key: keyof FuturesCost; label: string }[] = [
    { key: 'fee_micro_per_lot', label: '微台手續費（元／口，來回）' },
    { key: 'fee_stock_per_lot', label: '股期手續費（元／口，來回）' },
    { key: 'fee_per_lot', label: '其他期貨手續費（元／口，來回）' },
    { key: 'tax_rate_pct', label: '期交稅率（%，單邊）' },
];

function CostInput({ name, label, value }: { name: keyof FuturesCost; label: string; value: number }) {
    // 輸入完（離開欄位或按 Enter）才套用，避免每個按鍵都重查券商
    const [draft, setDraft] = useState<string | null>(null);
    const commit = () => {
        if (draft !== null && draft.trim() !== '') setFuturesCost(name, Number(draft));
        else if (draft !== null) setFuturesCost(name, DEFAULT_FUTURES_COST[name]);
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
        </label>
    );
}

export function FuturesCostFields() {
    const cost = useFuturesCost();
    return (
        <div className={s.fields}>
            {fields.map(field => <CostInput key={field.key} name={field.key} label={field.label} value={cost[field.key]} />)}
        </div>
    );
}
