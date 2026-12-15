// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeminiKeySettings } from './gemini-key-settings';
import { onAiProvidersChanged } from '../lib/chart-ai';

const mocks = vi.hoisted(() => ({
    apiGet: vi.fn(),
    fubonPost: vi.fn(),
    confirmAiKeyUpdate: vi.fn(),
    broker: 'fubon' as string | undefined,
}));

vi.mock('@/lib/api', () => ({
    apiGet: (...args: unknown[]) => mocks.apiGet(...args),
}));

vi.mock('@/lib/fubon-api-detail', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/fubon-api-detail')>();
    return {
        ...actual,
        fubonPost: (...args: unknown[]) => mocks.fubonPost(...args),
    };
});

vi.mock('@/lib/passkeys', () => ({
    confirmAiKeyUpdate: (...args: unknown[]) => mocks.confirmAiKeyUpdate(...args),
}));

vi.mock('@/lib/server-info-store', () => ({
    useServerInfo: () => (mocks.broker ? { broker: mocks.broker } : null),
}));

const BASE_STATUS = {
    available: true,
    keychain_configured: false,
    env_configured: false,
    configured: false,
    source: 'none' as const,
    storage: 'macOS Keychain',
    instance_id: 'inst-1',
};

describe('GeminiKeySettings', () => {
    beforeEach(() => {
        mocks.broker = 'fubon';
        mocks.apiGet.mockReset().mockResolvedValue(BASE_STATUS);
        mocks.fubonPost.mockReset();
        mocks.confirmAiKeyUpdate.mockReset();
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it('renders nothing for non-fubon brokers', () => {
        mocks.broker = undefined;
        const { container } = render(<GeminiKeySettings />);
        expect(container.textContent).toBe('');
        expect(mocks.apiGet).not.toHaveBeenCalled();
    });

    it('clears the input before Passkey confirmation, saves into Keychain, notifies providers, and deletes cleanly', async () => {
        const user = userEvent.setup();
        const notifySpy = vi.fn();
        const off = onAiProvidersChanged(notifySpy);

        let observedInputValueDuringPasskey = 'unset';
        mocks.confirmAiKeyUpdate.mockImplementation(async () => {
            const input = screen.getByLabelText('Gemini API Key') as HTMLInputElement;
            observedInputValueDuringPasskey = input.value;
            return { request_id: 'req-1', credential: { id: 'cred-1' } };
        });

        mocks.fubonPost
            .mockResolvedValueOnce({
                ...BASE_STATUS,
                saved: true,
                keychain_configured: true,
                configured: true,
                source: 'keychain',
            })
            .mockResolvedValueOnce({
                ...BASE_STATUS,
                deleted: true,
                keychain_configured: false,
                configured: false,
                source: 'none',
            });

        render(<GeminiKeySettings />);
        expect(await screen.findByText('尚未設定')).toBeDefined();

        const input = screen.getByLabelText('Gemini API Key') as HTMLInputElement;
        await user.type(input, 'AIzaSyntheticUiKey999');
        await user.click(screen.getByRole('button', { name: /Passkey 驗證並存入 Keychain/ }));

        // Input must be cleared before device Passkey verification runs
        await waitFor(() => expect(observedInputValueDuringPasskey).toBe(''));
        expect(mocks.fubonPost).toHaveBeenCalledWith(
            '/api/v1/settings/ai/gemini-key',
            {
                api_key: 'AIzaSyntheticUiKey999',
                request_id: 'req-1',
                credential: { id: 'cred-1' },
                instance_id: 'inst-1',
            },
            15_000,
        );
        expect(await screen.findByText('已安全儲存於 macOS Keychain')).toBeDefined();
        expect(screen.getByText(/已安全儲存至 macOS Keychain，AI 分析引擎已立即生效/)).toBeDefined();
        expect(notifySpy).toHaveBeenCalledTimes(1);

        // Delete button appears once stored in Keychain
        await user.click(screen.getByRole('button', { name: /移除 Keychain 金鑰/ }));
        await waitFor(() =>
            expect(mocks.fubonPost).toHaveBeenLastCalledWith(
                '/api/v1/settings/ai/gemini-key/delete',
                { request_id: 'req-1', credential: { id: 'cred-1' }, instance_id: 'inst-1' },
                15_000,
            ),
        );
        expect(await screen.findByText('尚未設定')).toBeDefined();
        expect(notifySpy).toHaveBeenCalledTimes(2);
        off();
    });

    it('shows env fallback, non-macOS notice, and Passkey cancellation error cleanly', async () => {
        const user = userEvent.setup();
        mocks.apiGet.mockResolvedValueOnce({
            ...BASE_STATUS,
            env_configured: true,
            configured: true,
            source: 'env',
        });
        mocks.confirmAiKeyUpdate.mockRejectedValueOnce(new Error('Passkey 驗證已取消，AI 金鑰未變更。請重試。'));

        render(<GeminiKeySettings />);
        expect(await screen.findByText('目前使用環境變數 GEMINI_API_KEY')).toBeDefined();

        await user.type(screen.getByLabelText('Gemini API Key'), 'AIzaCanceledKey');
        await user.click(screen.getByRole('button', { name: /Passkey 驗證並存入 Keychain/ }));
        expect(await screen.findByRole('alert')).toBeDefined();
        expect(screen.getByText('Passkey 驗證已取消，AI 金鑰未變更。請重試。')).toBeDefined();
        expect(mocks.fubonPost).not.toHaveBeenCalled();

        cleanup();
        mocks.apiGet.mockResolvedValueOnce({
            ...BASE_STATUS,
            available: false,
            storage: null,
        });
        render(<GeminiKeySettings />);
        expect(await screen.findByText(/此作業系統不支援 macOS Keychain/)).toBeDefined();
        expect(screen.getByRole('button', { name: /Passkey 驗證並存入 Keychain/ }).hasAttribute('disabled')).toBe(true);
    });
});
