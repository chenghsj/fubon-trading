import { useState } from 'react';
import { feeKeyFor, MAX_FEE_PER_SIDE, setFeePerSide, useStatementFee } from '../lib/costs';
import { Button } from './ui/button';

export function ContractFeeNote({ product, value, disabled, onApply }: { product: string; value: number; disabled: boolean; onApply: (fee: number) => void }) {
    const key = feeKeyFor(product);
    const profile = useStatementFee(key);
    const [error, setError] = useState('');
    return <div>
        <p>{profile ? `${product} 個人費率：每口單邊 $${profile.perSide}，來回 $${profile.perSide * 2}，不含期交稅。來源：對帳單核對；設定保存在本機瀏覽器，委託與研究紀錄另保存當時成本。`
            : `${product} 尚未保存個人費率；目前手續費為試算假設。`}</p>
        {profile && value !== profile.perSide && <Button size="compact" variant="outline" disabled={disabled} onClick={() => onApply(profile.perSide)}>套用個人費率 ${profile.perSide}</Button>}
        <Button size="compact" variant="ghost" disabled={disabled || !Number.isFinite(value) || value < 0 || value > MAX_FEE_PER_SIDE || profile?.perSide === value} onClick={() => {
            try { setFeePerSide(key, value, 'statement'); setError(''); onApply(value); }
            catch (e) { setError(e instanceof Error ? e.message : String(e)); }
        }}>依對帳單保存費率</Button>
        {error && <p role="alert">{error}</p>}
    </div>;
}
