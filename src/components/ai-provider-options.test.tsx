// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SelectControl } from '@/components/ui/select-control';
import { AiProviderOptions } from './ai-provider-options';

beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = () => false;
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('groups engines into CLI and API regardless of the order the server returns', async () => {
    render(<SelectControl aria-label="AI 引擎" value="agy">
        <AiProviderOptions providers={[
            { id: 'agy', label: 'AGY', available: true },
            { id: 'gemini_api', label: 'Gemini API', available: true },
            { id: 'codex', label: 'Codex CLI', available: true },
            { id: 'claude', label: 'Claude CLI', available: true },
            { id: 'openai_api', label: 'OpenAI API', available: false },
        ]} />
    </SelectControl>);
    await userEvent.setup().click(screen.getByRole('combobox'));
    const names = (group: string) => within(screen.getByRole('group', { name: group }))
        .getAllByRole('option').map((option) => option.textContent);
    expect(names('CLI')).toEqual(['AGY', 'Codex CLI', 'Claude CLI']);
    expect(names('API')).toEqual(['Gemini API', 'OpenAI API（未就緒）']);
});

it('omits a group with no engines', async () => {
    render(<SelectControl aria-label="AI 引擎" value="agy">
        <AiProviderOptions providers={[{ id: 'agy', label: 'AGY', available: true }]} />
    </SelectControl>);
    await userEvent.setup().click(screen.getByRole('combobox'));
    expect(screen.queryByRole('group', { name: 'API' })).toBeNull();
});
