// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ apiGet: get }));

import { FubonCertificateDates, FubonCertificateNotice } from './fubon-certificate-notice';
import { certificateNotice, type CertificateInfo } from '@/lib/certificates';

const cert = (changes: Partial<CertificateInfo> = {}): CertificateInfo => ({
    kind: 'production', readable: true, expires_at: '2027-04-14T23:59:59+08:00', days_left: 30, expired: false, ...changes,
});
const reply = (...certificates: CertificateInfo[]) => get.mockResolvedValue({ certificates, instance_id: 'a' });

beforeEach(() => { get.mockReset(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('certificateNotice', () => {
    it('starts 30 days ahead and stays after expiry', () => {
        expect(certificateNotice(cert({ days_left: 31 }))).toBeNull();
        expect(certificateNotice(cert())).toBe('正式憑證將於 2027-04-14 到期（剩 30 天）');
        expect(certificateNotice(cert({ days_left: 0 }))).toBe('正式憑證今天到期');
        expect(certificateNotice(cert({ days_left: 0, expired: true }))).toBe('正式憑證已於 2027-04-14 到期');
        expect(certificateNotice(cert({ days_left: -400, expired: true }))).toContain('已於');
    });
});

describe('banner notice', () => {
    it('tells how to renew each certificate', async () => {
        reply(cert({ days_left: 5 }), cert({ kind: 'test', days_left: -1, expired: true }));
        render(<FubonCertificateNotice instance="a" />);
        expect(await screen.findByText(/正式憑證將於/)).toBeTruthy();
        expect(screen.getByRole('link').getAttribute('href')).toBe('https://www.fbs.com.tw/TradeAPI/docs/key/');
        expect(screen.getByText('pnpm sandbox:cert')).toBeTruthy();
    });

    it('shows nothing while valid, and does not ask while the service is away', async () => {
        reply(cert({ days_left: 200 }));
        const view = render(<FubonCertificateNotice instance={undefined} />);
        expect(get).not.toHaveBeenCalled();
        view.rerender(<FubonCertificateNotice instance="a" />);
        await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
        expect(view.container.textContent).toBe('');
    });

    it('retries a failed read, then only refreshes every six hours', async () => {
        vi.useFakeTimers();
        get.mockRejectedValueOnce(new Error('down'));
        reply(cert({ days_left: 3 }));
        render(<FubonCertificateNotice instance="a" />);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(get).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(get).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
        expect(get).toHaveBeenCalledTimes(3);
    });
});

it('settings list the date and say so when it cannot be read', async () => {
    reply(cert({ days_left: 200 }), cert({ kind: 'test', readable: false, expires_at: null, days_left: null, expired: null }));
    render(<FubonCertificateDates instance="a" />);
    expect(await screen.findByText('正式憑證：2027-04-14 到期')).toBeTruthy();
    expect(screen.getByText(/Sandbox 測試憑證：無法讀取到期日/)).toBeTruthy();
});
