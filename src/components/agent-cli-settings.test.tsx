// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentCliSettings } from './agent-cli-settings';

const mocks = vi.hoisted(() => ({
    apiGet: vi.fn(),
    fubonPost: vi.fn(),
    confirm: vi.fn(),
}));

vi.mock('@/lib/api', () => ({ apiGet: (...args: unknown[]) => mocks.apiGet(...args) }));
vi.mock('@/lib/fubon-api-detail', () => ({ fubonPost: (...args: unknown[]) => mocks.fubonPost(...args) }));
vi.mock('@/lib/passkeys', () => ({
    confirmAgentCliAction: (...args: unknown[]) => mocks.confirm(...args),
}));

const status = {
    login_available: true,
    instance_id: 'inst-1',
    clis: [
        { id: 'agy', label: 'AGY (Antigravity CLI)', state: 'not_installed' },
        { id: 'codex', label: 'Codex CLI', state: 'signed_out' },
        { id: 'claude', label: 'Claude CLI', state: 'signed_in' },
    ],
};

describe('AgentCliSettings', () => {
    beforeEach(() => {
        mocks.apiGet.mockReset().mockResolvedValue(status);
        mocks.fubonPost.mockReset().mockResolvedValue({ ok: true });
        mocks.confirm.mockReset().mockResolvedValue({ request_id: 'req-1', credential: { id: 'c' } });
    });
    afterEach(cleanup);

    it('shows the action that matches each sign-in state', async () => {
        render(<AgentCliSettings />);
        await screen.findByText('未安裝');
        const agy = within(screen.getByRole('group', { name: 'AGY (Antigravity CLI)' }));
        expect(agy.queryByRole('button')).toBeNull();
        expect(within(screen.getByRole('group', { name: 'Codex CLI' })).getByRole('button', { name: '登入' })).toBeDefined();
        expect(within(screen.getByRole('group', { name: 'Claude CLI' })).getByRole('button', { name: '登出' })).toBeDefined();
    });

    it('renders every card immediately and only the state line waits for the status check', async () => {
        let resolve!: (value: typeof status) => void;
        mocks.apiGet.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
        render(<AgentCliSettings />);
        expect(screen.getAllByRole('group')).toHaveLength(3);
        expect(screen.getAllByText('檢查中…')).toHaveLength(3);
        expect(screen.queryByRole('button', { name: /登入|登出/ })).toBeNull();
        resolve(status);
        expect(await screen.findByText('未登入')).toBeDefined();
        expect(screen.queryByText('檢查中…')).toBeNull();
    });

    it('clears a status-read error once a later read succeeds', async () => {
        const user = userEvent.setup();
        mocks.apiGet.mockRejectedValueOnce(new Error('offline'));
        render(<AgentCliSettings />);
        expect((await screen.findByRole('alert')).textContent).toContain('無法讀取 CLI 登入狀態');
        // Call refresh through the button; its own handler clears the error first, so fail once more.
        mocks.apiGet.mockRejectedValueOnce(new Error('offline'));
        await user.click(screen.getByRole('button', { name: '重新整理' }));
        expect(await screen.findByRole('alert')).toBeDefined();
        await user.click(screen.getByRole('button', { name: '重新整理' }));
        expect(await screen.findByText('未登入')).toBeDefined();
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('asks before logging out and does nothing on cancel', async () => {
        const user = userEvent.setup();
        render(<AgentCliSettings />);
        await user.click(await screen.findByRole('button', { name: '登出' }));
        expect(screen.getByText(/會登出整台電腦上的 Claude CLI/)).toBeDefined();
        await user.click(screen.getByRole('button', { name: '取消' }));
        expect(mocks.confirm).not.toHaveBeenCalled();
        expect(mocks.fubonPost).not.toHaveBeenCalled();

        await user.click(screen.getByRole('button', { name: '登出' }));
        await user.click(screen.getByRole('button', { name: '確定登出' }));
        await waitFor(() => expect(mocks.fubonPost).toHaveBeenCalledWith(
            '/api/v1/settings/ai/cli',
            { cli: 'claude', action: 'logout', request_id: 'req-1', credential: { id: 'c' }, instance_id: 'inst-1' },
            30_000,
        ));
        expect(mocks.confirm).toHaveBeenCalledWith('claude', 'logout');
        expect(await screen.findByText('已登出。')).toBeDefined();
    });

    it('starts a login after Passkey confirmation', async () => {
        const user = userEvent.setup();
        render(<AgentCliSettings />);
        await user.click(await screen.findByRole('button', { name: '登入' }));
        expect(await screen.findByText(/已開啟終端機/)).toBeDefined();
        expect(screen.getByText('等待登入完成…')).toBeDefined();
        expect(mocks.confirm).toHaveBeenCalledWith('codex', 'login');
    });

    it('sends nothing when Passkey confirmation is cancelled', async () => {
        const user = userEvent.setup();
        mocks.confirm.mockRejectedValueOnce(new Error('Passkey 驗證已取消'));
        render(<AgentCliSettings />);
        await user.click(await screen.findByRole('button', { name: '登入' }));
        expect((await screen.findByRole('alert')).textContent).toBe('Passkey 驗證已取消');
        expect(mocks.fubonPost).not.toHaveBeenCalled();
    });
});
