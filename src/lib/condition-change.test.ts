import { beforeEach, expect, it, vi } from 'vitest';

const post = vi.hoisted(() => vi.fn());
vi.mock('./api', () => ({ apiGet: vi.fn(), apiPost: post }));
vi.mock('./risk', () => ({ checkOrderAllowed: () => null }));
vi.mock('./native-attempts', () => ({ rememberNativeAttempt: vi.fn(), forgetNativeAttempt: vi.fn() }));

import { onConditionChange } from './condition-change';
import { submitNativeAction } from './native-panels';

const body = (operation: string) => ({ operation, request_id: 'r', instance_id: 'i', quantity: 1, account: { account_type: 'F', broker_id: 'B', account_id: '1' }, legs: [] });
beforeEach(() => {
    post.mockReset().mockResolvedValue({});
    vi.stubGlobal('navigator', { locks: { request: (_n: string, _o: object, run: (lock: object) => unknown) => run({}) } });
});

it('creating, cancelling and an uncertain result all ask the charts to read again', async () => {
    const changed = vi.fn();
    const stop = onConditionChange(changed);
    await submitNativeAction(body('condition_exit'), 'live');
    await submitNativeAction(body('condition_cancel'), 'live');
    expect(changed).toHaveBeenCalledTimes(2);
    post.mockRejectedValue(new Error('timeout'));
    await expect(submitNativeAction(body('condition_exit'), 'live')).rejects.toThrow('timeout');
    expect(changed).toHaveBeenCalledTimes(3);
    post.mockResolvedValue({});
    await submitNativeAction(body('batch_place'), 'live');
    expect(changed).toHaveBeenCalledTimes(3);
    stop();
});
