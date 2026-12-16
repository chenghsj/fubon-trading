import { useCallback, useEffect, useRef, useState } from 'react';
import { LogIn, LogOut, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiGet } from '@/lib/api';
import { notifyAiProvidersChanged } from '@/lib/chart-ai';
import { fubonPost } from '@/lib/fubon-api-detail';
import { confirmAgentCliAction } from '@/lib/passkeys';
import * as hud from './hud-header.css';
import * as styles from './settings-dialog.css';

type CliId = 'agy' | 'codex' | 'claude';
type CliState = 'signed_in' | 'signed_out' | 'not_installed' | 'unknown';

// Cards render before the first status response; only the state line waits.
const PENDING_CLIS: { id: CliId; label: string; state: null }[] = [
    { id: 'agy', label: 'AGY (Antigravity CLI)', state: null },
    { id: 'codex', label: 'Codex CLI', state: null },
    { id: 'claude', label: 'Claude CLI', state: null },
];

interface CliStatusResponse {
    clis: { id: CliId; label: string; state: CliState }[];
    login_available: boolean;
    instance_id: string;
}

const STATE_LABELS: Record<CliState, string> = {
    signed_in: '已登入',
    signed_out: '未登入',
    not_installed: '未安裝',
    unknown: '無法確認狀態',
};

const READ_ERROR = '無法讀取 CLI 登入狀態，請確認介面已解鎖後重試。';
const POLL_INTERVAL_MS = 3_000;
const POLL_LIMIT_MS = 5 * 60_000;

/** Passkey-protected sign-in / sign-out for the local agent CLIs inside 設定 → Agent. */
export function AgentCliSettings() {
    const [status, setStatus] = useState<CliStatusResponse | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState<CliId | null>(null);
    const [confirming, setConfirming] = useState<CliId | null>(null);
    const [awaitingLogin, setAwaitingLogin] = useState<CliId | null>(null);
    const mounted = useRef(true);

    const refresh = useCallback(async () => {
        setLoading(true);
        try {
            const next = await apiGet<CliStatusResponse>('/api/v1/settings/ai/cli');
            if (mounted.current) {
                setStatus(next);
                setError((current) => (current === READ_ERROR ? '' : current));
            }
            return next;
        } catch {
            if (mounted.current) setError(READ_ERROR);
            return null;
        } finally {
            if (mounted.current) setLoading(false);
        }
    }, []);

    useEffect(() => {
        mounted.current = true;
        void refresh();
        return () => {
            mounted.current = false;
        };
    }, [refresh]);

    useEffect(() => {
        if (!awaitingLogin) return;
        const startedAt = Date.now();
        let timer: ReturnType<typeof setTimeout>;
        let disposed = false;
        const poll = async () => {
            const next = await refresh();
            if (disposed) return;
            if (next?.clis.find((cli) => cli.id === awaitingLogin)?.state === 'signed_in') {
                setAwaitingLogin(null);
                setNotice('登入完成。');
                notifyAiProvidersChanged();
            } else if (Date.now() - startedAt >= POLL_LIMIT_MS) {
                setAwaitingLogin(null);
                setNotice('尚未偵測到登入完成，完成後可按「重新整理」。');
            } else {
                timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
            }
        };
        timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
        return () => {
            disposed = true;
            clearTimeout(timer);
        };
    }, [awaitingLogin, refresh]);

    async function run(cli: CliId, action: 'login' | 'logout') {
        if (!status || busy) return;
        setBusy(cli);
        setConfirming(null);
        setError('');
        setNotice('');
        try {
            const assertion = await confirmAgentCliAction(cli, action);
            await fubonPost(
                '/api/v1/settings/ai/cli',
                { cli, action, ...assertion, instance_id: status.instance_id },
                30_000,
            );
            if (action === 'login') {
                setAwaitingLogin(cli);
                setNotice('已開啟終端機，請在終端機與瀏覽器完成登入，這裡會自動更新。');
            } else {
                setAwaitingLogin(null);
                await refresh();
                notifyAiProvidersChanged();
                setNotice('已登出。');
            }
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : '操作未完成，請重試。');
        } finally {
            setBusy(null);
        }
    }

    return (
        <section className={styles.aiKeySection} aria-label="CLI 登入">
            <p className={hud.emptyHint}>
                使用這台電腦上 CLI 自己的帳號與額度。登入、登出前須通過 Passkey 驗證；登入會開啟終端機完成授權。
            </p>

            {(status?.clis ?? PENDING_CLIS).map((cli) => (
                <div key={cli.id} className={styles.aiCliCard} role="group" aria-label={cli.label}>
                    <div className={styles.aiCliRow}>
                        <div className={styles.aiCliInfo}>
                            <span className={styles.aiCliName}>{cli.label}</span>
                            <span className={hud.emptyHint}>
                                {awaitingLogin === cli.id ? '等待登入完成…' : cli.state ? STATE_LABELS[cli.state] : loading ? '檢查中…' : STATE_LABELS.unknown}
                            </span>
                        </div>
                        {cli.state === 'signed_in' && confirming !== cli.id && (
                            <Button size="compact" type="button" variant="outline" disabled={!!busy}
                                onClick={() => setConfirming(cli.id)}>
                                <LogOut size={12} />
                                登出
                            </Button>
                        )}
                        {(cli.state === 'signed_out' || cli.state === 'unknown') && status?.login_available && (
                            <Button size="compact" type="button" disabled={!!busy}
                                onClick={() => void run(cli.id, 'login')}>
                                <LogIn size={12} />
                                登入
                            </Button>
                        )}
                    </div>
                    {confirming === cli.id && (
                        <>
                            <p className={styles.errorText}>
                                這會登出整台電腦上的 {cli.label}，終端機與其他使用它的工具也會一起登出。
                            </p>
                            <div className={styles.aiKeyActions}>
                                <Button size="compact" type="button" disabled={!!busy}
                                    onClick={() => void run(cli.id, 'logout')}>
                                    確定登出
                                </Button>
                                <Button size="compact" type="button" variant="outline" onClick={() => setConfirming(null)}>
                                    取消
                                </Button>
                            </div>
                        </>
                    )}
                </div>
            ))}

            {notice && <p className={styles.aiKeySuccess} role="status">{notice}</p>}
            {error && <p className={styles.errorText} role="alert">{error}</p>}

            <div className={styles.aiKeyActions}>
                <Button size="compact" type="button" variant="outline" disabled={loading || !!busy}
                    onClick={() => {
                        setError('');
                        void refresh();
                    }}>
                    <RefreshCw size={12} />
                    {loading ? '讀取中…' : '重新整理'}
                </Button>
            </div>
        </section>
    );
}
