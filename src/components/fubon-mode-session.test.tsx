// @vitest-environment jsdom
import { createElement, type ComponentProps } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Settings = {
    mode: 'demo' | 'paper' | 'sandbox' | 'live'; live_enabled: boolean;
    session?: 'auto' | 'regular' | 'afterhours'; instance_id: string; available: boolean;
    saved: boolean; sandbox_configured: boolean;
};
const fixture = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), restart: vi.fn(), settings: {} as Settings }));
vi.mock('../lib/api', () => ({ apiGet: fixture.get }));
vi.mock('../lib/fubon-api-detail', () => ({
    fubonPost: fixture.post,
    FubonApiError: class FubonApiError extends Error {
        constructor(message: string, readonly status?: number) { super(message); }
    },
}));
vi.mock('../lib/fubon-restart', () => ({ waitForFubonRestart: fixture.restart }));
// The real form/dialog runs in jsdom; native select isolates its value contract from Radix layout.
vi.mock('./ui/select-control', () => ({
    SelectControl: ({ onValueChange, wrapperClassName: _wrapper, ...props }: Omit<ComponentProps<'select'>, 'onChange'> & {
        onValueChange?: (value: string) => void; wrapperClassName?: string;
    }) => createElement('select', { ...props, onChange: event => onValueChange?.(event.currentTarget.value) }),
    SelectOption: (props: ComponentProps<'option'>) => createElement('option', props),
}));

import { FubonModeSettings } from './fubon-mode-settings';
import { FubonApiError } from '../lib/fubon-api-detail';

beforeEach(() => {
    fixture.get.mockReset(); fixture.post.mockReset(); fixture.restart.mockReset();
    fixture.settings = { mode: 'paper', live_enabled: false, session: 'regular', instance_id: 'offline-instance', available: true, saved: false, sandbox_configured: true };
    fixture.get.mockImplementation(async () => fixture.settings);
    fixture.post.mockResolvedValue({ restarting: false });
    fixture.restart.mockResolvedValue(undefined);
});
afterEach(cleanup);

async function open() {
    render(<FubonModeSettings />);
    fireEvent.click(screen.getByRole('button', { name: '交易模式設定' }));
    await screen.findByLabelText('交易模式');
}
const apply = (live = false) => screen.getByRole('button', { name: live ? '確認並啟用正式下單' : '套用並重新連線' }) as HTMLButtonElement;

describe('mode settings without a session choice', () => {
    it.each(['auto', 'regular', 'afterhours'] as const)('offers no day/night choice when the server reports %s', async (session) => {
        fixture.settings.session = session;
        await open();
        expect(screen.queryByLabelText('期權行情與委託盤別')).toBeNull();
        expect(screen.queryByText(/日盤|夜盤/)).toBeNull();
        expect(apply().disabled).toBe(true);
    });

    it('changes mode without sending a session', async () => {
        await open();
        fireEvent.change(screen.getByLabelText('交易模式'), { target: { value: 'demo' } });
        fireEvent.click(apply());
        await waitFor(() => expect(fixture.post).toHaveBeenCalledWith('/api/v1/settings/mode', {
            mode: 'demo', live_enabled: false, instance_id: 'offline-instance', acknowledgement: '確認切換交易環境',
        }, 30_000));
    });

    it('requires fresh live permission and exact acknowledgement', async () => {
        await open();
        fireEvent.change(screen.getByLabelText('交易模式'), { target: { value: 'live' } });
        const consent = screen.getByRole('switch', { name: '允許正式下單' });
        expect(consent.getAttribute('aria-checked')).toBe('false');
        expect(apply(true).disabled).toBe(true);
        fireEvent.click(consent);
        expect(apply(true).disabled).toBe(true);
        fireEvent.change(screen.getByLabelText('輸入「確認啟用正式下單」'), { target: { value: '確認切換交易環境' } });
        expect(apply(true).disabled).toBe(true);
        fireEvent.change(screen.getByLabelText('輸入「確認啟用正式下單」'), { target: { value: '確認啟用正式下單' } });
        expect(apply(true).disabled).toBe(false);
    });

    it('disables the form during a restart and waits on the old instance ID', async () => {
        fixture.post.mockResolvedValueOnce({ restarting: true });
        await open();
        fireEvent.change(screen.getByLabelText('交易模式'), { target: { value: 'demo' } });
        fireEvent.click(apply());
        await waitFor(() => expect(fixture.restart).toHaveBeenCalledWith('offline-instance'));
        expect((screen.getByLabelText('交易模式') as HTMLSelectElement).disabled).toBe(true);
        expect((screen.getByRole('button', { name: '正在重新連線…' }) as HTMLButtonElement).disabled).toBe(true);
    });

    it('shows an idle rejection and keeps the selection editable', async () => {
        fixture.post.mockRejectedValueOnce(new FubonApiError('請先停止策略並處理未確認委託', 400));
        await open();
        fireEvent.change(screen.getByLabelText('交易模式'), { target: { value: 'demo' } });
        fireEvent.click(apply());
        await screen.findByText('請先停止策略並處理未確認委託');
        expect(apply().disabled).toBe(false);
        expect(fixture.restart).not.toHaveBeenCalled();
    });
});
