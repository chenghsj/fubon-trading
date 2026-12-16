import { useEffect, useRef, useState, type FormEvent } from 'react';
import { KeyRound, Trash2 } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { apiGet } from '@/lib/api';
import { notifyAiProvidersChanged } from '@/lib/chart-ai';
import { FubonApiError, fubonPost } from '@/lib/fubon-api-detail';
import { confirmAiKeyUpdate } from '@/lib/passkeys';
import { useServerInfo } from '@/lib/server-info-store';
import { brokerCapabilities } from '@/lib/broker-capabilities';
import * as hud from './hud-header.css';
import * as styles from './settings-dialog.css';

export interface GeminiKeyStatus {
    available: boolean;
    keychain_configured: boolean;
    env_configured: boolean;
    configured: boolean;
    source: 'keychain' | 'env' | 'none';
    storage: string | null;
    instance_id: string;
}

const PROVIDERS = {
    gemini: { name: 'Gemini', env: 'GEMINI_API_KEY', placeholder: '輸入 Google Gemini API Key' },
    openai: { name: 'OpenAI', env: 'OPENAI_API_KEY', placeholder: '輸入 OpenAI API Key' },
    anthropic: { name: 'Claude', env: 'ANTHROPIC_API_KEY', placeholder: '輸入 Claude (Anthropic) API Key' },
};

export type AiKeyProvider = keyof typeof PROVIDERS;

type Phase = 'ready' | 'verifying' | 'saving' | 'deleting' | 'unknown';

function formatStatusLabel(status: GeminiKeyStatus, env: string): string {
    if (!status.available) return '此系統不支援 macOS Keychain';
    if (status.keychain_configured) return '已安全儲存於 macOS Keychain';
    if (status.env_configured) return `目前使用環境變數 ${env}`;
    return '尚未設定';
}

/** Passkey-protected macOS Keychain input for one provider's API key inside 設定 → Agent. */
export function GeminiKeySettings({ provider = 'gemini' }: { provider?: AiKeyProvider }) {
    const { name, env, placeholder } = PROVIDERS[provider];
    const endpoint = `/api/v1/settings/ai/${provider}-key`;
    const serverInfo = useServerInfo();
    const formRef = useRef<HTMLFormElement>(null);
    const submittingRef = useRef(false);
    const [status, setStatus] = useState<GeminiKeyStatus | null>(null);
    const [loadError, setLoadError] = useState('');
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [phase, setPhase] = useState<Phase>('ready');

    const serverKeyStore = brokerCapabilities(serverInfo).serverKeyStore;

    useEffect(() => {
        if (!serverKeyStore) return;
        let disposed = false;
        setLoadError('');
        void apiGet<GeminiKeyStatus>(endpoint).then(
            (value) => {
                if (!disposed) setStatus(value);
            },
            () => {
                if (!disposed) {
                    setLoadError(`無法讀取 ${name} Keychain 狀態。請確認已解鎖介面及 macOS 鑰匙圈。`);
                }
            },
        );
        return () => {
            disposed = true;
        };
    }, [serverKeyStore, endpoint, name]);

    useEffect(() => {
        const clear = () => formRef.current?.reset();
        window.addEventListener('pagehide', clear);
        return () => {
            clear();
            window.removeEventListener('pagehide', clear);
        };
    }, []);

    if (!serverKeyStore) return null;

    const busy = phase === 'verifying' || phase === 'saving' || phase === 'deleting';

    async function handleSave(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (submittingRef.current || !status?.available || phase === 'unknown') return;

        const data = new FormData(event.currentTarget);
        let apiKey = String(data.get('api_key') ?? '').trim();
        data.delete('api_key');
        event.currentTarget.reset(); // Clear secret input immediately before Passkey UI.

        if (!apiKey) {
            setError(`請先輸入 ${name} API Key。`);
            setNotice('');
            return;
        }

        submittingRef.current = true;
        setError('');
        setNotice('');
        setPhase('verifying');
        let sent = false;
        try {
            const assertion = await confirmAiKeyUpdate(provider);
            setPhase('saving');
            sent = true;
            const nextStatus = await fubonPost<GeminiKeyStatus & { saved?: boolean }>(
                endpoint,
                { api_key: apiKey, ...assertion, instance_id: status.instance_id },
                15_000,
            );
            apiKey = '';
            setStatus(nextStatus);
            setPhase('ready');
            notifyAiProvidersChanged();
            setNotice('已安全儲存至 macOS Keychain，AI 分析引擎已立即生效，不需重啟服務。');
        } catch (cause) {
            apiKey = '';
            const rejected =
                cause instanceof FubonApiError &&
                cause.status !== undefined &&
                cause.status >= 400 &&
                cause.status < 500;
            const unknown = sent && !rejected;
            setError(
                unknown
                    ? '無法確認儲存結果，請重新開啟設定確認狀態，不要直接重送。'
                    : cause instanceof Error
                      ? cause.message
                      : '驗證未完成，請重新輸入後再試。',
            );
            setPhase(unknown ? 'unknown' : 'ready');
        } finally {
            apiKey = '';
            submittingRef.current = false;
        }
    }

    async function handleDelete() {
        if (submittingRef.current || !status?.available || !status.keychain_configured || phase === 'unknown') return;
        formRef.current?.reset();
        submittingRef.current = true;
        setError('');
        setNotice('');
        setPhase('verifying');
        let sent = false;
        try {
            const assertion = await confirmAiKeyUpdate(provider);
            setPhase('deleting');
            sent = true;
            const nextStatus = await fubonPost<GeminiKeyStatus & { deleted?: boolean }>(
                `${endpoint}/delete`,
                { ...assertion, instance_id: status.instance_id },
                15_000,
            );
            setStatus(nextStatus);
            setPhase('ready');
            notifyAiProvidersChanged();
            setNotice(
                nextStatus.env_configured
                    ? `已從 macOS Keychain 移除（目前改為使用環境變數 ${env}）。`
                    : `已從 macOS Keychain 移除 ${name} API Key。`,
            );
        } catch (cause) {
            const rejected =
                cause instanceof FubonApiError &&
                cause.status !== undefined &&
                cause.status >= 400 &&
                cause.status < 500;
            const unknown = sent && !rejected;
            setError(
                unknown
                    ? '無法確認移除結果，請重新開啟設定確認狀態。'
                    : cause instanceof Error
                      ? cause.message
                      : '驗證未完成，AI 金鑰未變更。',
            );
            setPhase(unknown ? 'unknown' : 'ready');
        } finally {
            submittingRef.current = false;
        }
    }

    return (
        <section className={styles.aiCliCard} aria-label={`AI 分析引擎 · ${name} API`}>
            <div className={styles.aiKeyStatusRow}>
                <span className={styles.aiCliName}>{name} API</span>
                {status && <span className={hud.emptyHint}>{formatStatusLabel(status, env)}</span>}
            </div>

            {loadError && (
                <Alert variant="destructive">
                    <AlertDescription>{loadError}</AlertDescription>
                </Alert>
            )}

            {status && !status.available && (
                <Alert>
                    <AlertDescription>
                        此作業系統不支援 macOS Keychain 安全儲存；請於本機環境變數或 .env 設定 {env}。
                    </AlertDescription>
                </Alert>
            )}

            {status && (
                <form
                    ref={formRef}
                    className={styles.aiKeySection}
                    onSubmit={(event) => {
                        void handleSave(event);
                    }}
                    autoComplete="off"
                >
                    <Field data-disabled={!status.available || busy || phase === 'unknown'}>
                        <FieldLabel className="sr-only" htmlFor={`ai-${provider}-api-key`}>{name} API Key</FieldLabel>
                        <Input
                            id={`ai-${provider}-api-key`}
                            name="api_key"
                            type="password"
                            autoComplete="new-password"
                            spellCheck={false}
                            autoCapitalize="none"
                            maxLength={4096}
                            className={styles.aiKeyInput}
                            placeholder={status.keychain_configured ? '輸入新金鑰以覆蓋已儲存項目' : placeholder}
                            disabled={!status.available || busy || phase === 'unknown'}
                        />
                    </Field>

                    {busy && (
                        <p className={hud.emptyHint} role="status">
                            {phase === 'verifying'
                                ? '等待 Passkey 驗證…'
                                : phase === 'saving'
                                  ? '正在安全存入 macOS Keychain…'
                                  : '正在從 macOS Keychain 移除…'}
                        </p>
                    )}

                    {notice && (
                        <p className={styles.aiKeySuccess} role="status">
                            {notice}
                        </p>
                    )}

                    {error && (
                        <p className={styles.errorText} role="alert">
                            {error}
                        </p>
                    )}

                    <div className={styles.aiKeyActions}>
                        <Button
                            size="compact"
                            type="submit"
                            disabled={!status.available || busy || phase === 'unknown'}
                        >
                            <KeyRound size={12} />
                            {status.keychain_configured ? '驗證並更新 Keychain' : 'Passkey 驗證並存入 Keychain'}
                        </Button>
                        {status.keychain_configured && (
                            <Button
                                size="compact"
                                type="button"
                                variant="outline"
                                disabled={!status.available || busy || phase === 'unknown'}
                                onClick={() => {
                                    void handleDelete();
                                }}
                            >
                                <Trash2 size={12} />
                                移除 Keychain 金鑰
                            </Button>
                        )}
                    </div>
                </form>
            )}
        </section>
    );
}
