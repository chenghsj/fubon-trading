// src/components/trade-review-followups.tsx：交易檢討結果下方的追問區。
// 每題都由後端帶著檢討當時存下的交易資料、先前的檢討與最近幾輪問答重新問一次 AI，
// 所以引擎可以隨時換；問答存在該筆檢討紀錄裡，從歷史紀錄載入時一起回來。

import { useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AlertTriangle, Loader2, Send } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { TRADE_REVIEW_MAX_FOLLOW_UPS, type TradeReviewResponse } from '../lib/trade-review';
import * as dialogStyles from './chart-ai-dialog.css';
import * as styles from './trade-review-workspace.css';

// 常見的追問，點了直接送出
export const FOLLOW_UP_SUGGESTIONS = [
    '用我今天的成交逐筆驗證行動清單，哪幾筆違反了？',
    '如果照行動清單做，今天的損益大概會差多少？',
    '今天最該避免的一筆交易是哪一筆？為什麼？',
] as const;

interface Props {
    review: TradeReviewResponse;
    asking: boolean;
    // 回答這題的引擎名稱，顯示在「回答中」那一列
    engineLabel?: string;
    error: string | null;
    onAsk: (question: string) => Promise<boolean>;
    sanitizeText: (text: string) => string;
}

export function TradeReviewFollowUps({ review, asking, engineLabel, error, onAsk, sanitizeText }: Props) {
    const [draft, setDraft] = useState('');
    // 送出後還沒回來的那一題：先顯示在問答串最後，讓人看得到正在回答
    const [pending, setPending] = useState<string | null>(null);
    const [elapsedSec, setElapsedSec] = useState(0);

    useEffect(() => {
        if (!asking) {
            setElapsedSec(0);
            setPending(null);
            return;
        }
        const started = Date.now();
        const timer = window.setInterval(() => setElapsedSec(Math.floor((Date.now() - started) / 1000)), 500);
        return () => window.clearInterval(timer);
    }, [asking]);
    const followups = review.followups ?? [];
    const canFollowUp = review.can_follow_up === true;
    const full = followups.length >= TRADE_REVIEW_MAX_FOLLOW_UPS;
    const disabled = !canFollowUp || full || asking;

    const send = async (question: string) => {
        if (disabled || !question.trim()) return;
        setPending(question.trim());
        if (await onAsk(question)) setDraft('');
    };

    return (
        <section className={styles.sectionCard} aria-label="追問 AI">
            <div className={styles.listTitle}>追問 AI</div>

            {followups.map((item) => (
                <div key={item.id} className={styles.followUpItem}>
                    <div className={styles.followUpQuestion}>問：{sanitizeText(item.question)}</div>
                    <div className={dialogStyles.markdownBody}>
                        <Markdown remarkPlugins={[remarkGfm]}>{sanitizeText(item.answer)}</Markdown>
                    </div>
                    <div className={styles.followUpMeta}>
                        {item.provider_label}
                        {item.model ? ` · ${item.model}` : ''}
                        {` · ${item.duration_seconds.toFixed(1)} 秒`}
                    </div>
                </div>
            ))}

            {asking && (
                <div className={styles.followUpItem} role="status" data-testid="trade-review-followup-pending">
                    {pending && <div className={styles.followUpQuestion}>問：{sanitizeText(pending)}</div>}
                    <div className={dialogStyles.statusLeft}>
                        <Loader2 size={14} className={`${dialogStyles.spinner} animate-spin`} aria-hidden />
                        <span>{`正在以 ${engineLabel || 'AI'} 回答（${elapsedSec}s）…`}</span>
                    </div>
                </div>
            )}

            {!canFollowUp ? (
                <div className={dialogStyles.providerHint}>
                    這筆檢討建立時沒有保存交易資料，無法追問。重新產生一份檢討後就可以追問。
                </div>
            ) : full ? (
                <div className={dialogStyles.providerHint}>
                    已達每筆檢討 {TRADE_REVIEW_MAX_FOLLOW_UPS} 次追問上限，重新產生一份檢討後可以繼續問。
                </div>
            ) : (
                <>
                    {followups.length === 0 && (
                        <div className={styles.followUpChips}>
                            {FOLLOW_UP_SUGGESTIONS.map((q) => (
                                <Button key={q} size="compact" variant="outline" disabled={asking} onClick={() => void send(q)}>
                                    {q}
                                </Button>
                            ))}
                        </div>
                    )}
                    <div className={dialogStyles.promptRow}>
                        <Input
                            aria-label="追問問題"
                            className={dialogStyles.promptInput}
                            value={draft}
                            maxLength={1000}
                            disabled={asking}
                            placeholder="針對這份檢討追問，例如：10:50 那筆空單為什麼算逆勢？"
                            onChange={(e) => setDraft(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                    e.preventDefault();
                                    void send(draft);
                                }
                            }}
                        />
                        <Button size="sm" disabled={disabled || !draft.trim()} onClick={() => void send(draft)}>
                            {asking ? (
                                <Loader2 size={14} className="animate-spin" aria-hidden />
                            ) : (
                                <Send size={14} aria-hidden />
                            )}
                            {asking ? '回答中…' : '送出'}
                        </Button>
                    </div>
                </>
            )}

            {error && (
                <div className={dialogStyles.errorBox} role="alert">
                    <div className={dialogStyles.statusLeft}>
                        <AlertTriangle size={14} aria-hidden />
                        <span>{sanitizeText(error)}</span>
                    </div>
                </div>
            )}
        </section>
    );
}
